/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Records from one thread to another through shared memory, and a doorbell
 * the reader waits on until there is something to read.
 *
 * A thread that runs something long cannot stop to take a message: a message
 * is delivered only when the thread returns to its event loop. What it is
 * sent is written here instead and read between two steps of its work, and
 * when it has nothing to do it waits on the ring's doorbell rather than on the
 * event loop.
 *
 * One writer and one reader. Nothing written is lost: a record that does not
 * fit is refused, and the writer either tries again or waits for the reader
 * to make room. Records are bytes of any length up to `maxRecord`, each one
 * whole in the buffer -- one that would run past the end is put at the start,
 * behind a marker that says so -- so the reader is handed a view, not a copy,
 * and the writer may build a record where it will be read (`reserve`,
 * `commit`) rather than copy one in.
 *
 * The indices are counts of bytes ever written and ever read, not positions:
 * the difference is what the ring holds, and an empty ring cannot be mistaken
 * for a full one. They wrap at 2^32, which the arithmetic here does too.
 *
 * The doorbell can be the ring's own or one shared with other rings
 * (`bell.js`), so a thread with several inbound rings waits once for all of
 * them. It is rung after the record is published, and wakes the reader only
 * when the reader sleeps on it.
 *
 * Either side may close the ring, when it goes or knows the other went: a
 * writer waiting for room and a write after it end with `RingClosed`, and the
 * reader is rung to find it closed, after it has read what was written before.
 */

import { createDoorbell, createSpin, deadlineOf, openDoorbell, waitFor, waitForAsync,
    wake } from './bell.js';
import { bytesOf } from './bytes.js';

/**
 * Words of the control block: bytes ever written and the writer's waits
 * asleep on `ROOM`; bytes ever read and a count the reader moves when it frees
 * room; not zero once either side closed the ring; the layout and the
 * capacity, checked by every opening; not zero while a writer waiting on its
 * doorbell wants room (`wantRoom`). On one cache line: the two sides' words
 * on lines of their own streamed 20 M records of 8 bytes no faster (3.00
 * against 3.01 M a second, 8 runs each, x86).
 */
const WRITTEN = 0;
const ROOM_SLEEPS = 1;
const READ = 2;
const ROOM = 3;
const CLOSED = 4;
const LAYOUT = 5;
const CAPACITY = 6;
const ROOM_WANTED = 7;
const CONTROL_WORDS = 8;
/** A word no zeroed or foreign memory holds: "RNG" and the layout's version. */
const RING_LAYOUT = 0x524e4702;
/** The word a writer waiting for room sleeps on, for a test of the close. */
export const ROOM_WORD = ROOM;

/** Why a write, or a wait for room, ended without writing. */
export class RingClosed extends Error {
    constructor(){
        super('ring: closed');
        this.name = 'RingClosed';
    }
}

/** A record's length word that means "the rest of the buffer is unused; go to the start". */
const WRAP = 0xffffffff;

/** Every record's length word and its bytes are kept aligned to this. */
const ALIGN = 4;

/** @param {number} n */
const aligned = n=>(n + ALIGN - 1) & ~(ALIGN - 1);


/**
 * @typedef {Object} RingMemory
 * @property {SharedArrayBuffer} control
 * @property {SharedArrayBuffer} data
 * @property {import('./bell.js').DoorbellMemory} bell  the doorbell it rings
 * @property {import('./bell.js').DoorbellMemory | null} [roomBell]  the writer's, rung as room
 *     is freed, or none
 */

/**
 * The memory of a new ring, to be opened on both sides.
 *
 * @param {number} capacity  bytes, rounded up to a power of two of at least 64
 * @param {import('./bell.js').DoorbellMemory} [bell]  one shared with other rings; the
 *     ring's own by default
 * @param {import('./bell.js').DoorbellMemory | null} [roomBell]  the writer's doorbell, rung
 *     as the reader frees room while the writer wants room (`wantRoom`), so
 *     that a writer waiting on its bell for everything it is told (a link's
 *     side) waits on one word: none by default
 * @returns {RingMemory}
 */
export function createRingMemory(capacity, bell = createDoorbell(), roomBell = null){
    if (typeof capacity !== 'number' || !(capacity > 0))
    {
        throw new RangeError(`ring: a capacity of ${capacity} bytes`);
    }
    let size = 64;
    while (size < capacity)
    {
        size *= 2;
    }
    if (size > 1 << 30)
    {
        throw new RangeError('ring: a ring holds at most 1 GiB');
    }
    const control = new SharedArrayBuffer(CONTROL_WORDS * 4);
    const words = new Int32Array(control);
    words[LAYOUT] = RING_LAYOUT;
    words[CAPACITY] = size;
    return { control, data: new SharedArrayBuffer(size), bell, roomBell };
}

/**
 * One side of a ring. Either side may be opened from the same memory in any
 * thread; each method belongs to one of them, as its comment says.
 *
 * @param {RingMemory} memory
 */
export function openRing(memory){
    const control = new Int32Array(memory.control);
    const bytes = new Uint8Array(memory.data);
    const words = new DataView(memory.data);
    const capacity = bytes.length;
    // A control block of another ring, or memory that is none, would be read
    // as counts: a ring that holds nothing, or a wait for room that never ends.
    if (control.length < CONTROL_WORDS || control[LAYOUT] !== RING_LAYOUT
        || control[CAPACITY] !== capacity || capacity < 64 || (capacity & (capacity - 1)) !== 0)
    {
        throw new Error('ring: the memory is not a ring of this layout');
    }
    const mask = capacity - 1;
    const bell = openDoorbell(memory.bell);
    /**
     * The writer's doorbell, rung as room is freed while the writer wants it.
     * The reader moves the read count, then looks at the want; the writer
     * says it wants, then tries to write again: one of the two sees the
     * other's word, so room freed as the writer goes to sleep is never missed,
     * and a writer that wants none is not woken by every release.
     */
    const roomRung = memory.roomBell ? openDoorbell(memory.roomBell) : null;
    const roomTold = ()=>{
        if (roomRung !== null && Atomics.load(control, ROOM_WANTED) !== 0)
        {
            roomRung.ring();
        }
    };
    /** The longest record: one that fits however the ring is positioned. */
    const maxRecord = capacity / 2 - ALIGN;

    /** @param {number} index */
    const load = index=>Atomics.load(control, index) >>> 0;
    /** The reader holds a record `peek` returned and has not released. */
    let peeked = false;
    /** The reader is inside `drain`'s `take`. */
    let draining = false;
    /** The spin of the writer's waits for room. */
    const roomSpin = createSpin();

    /**
     * The reservation `reserve` holds until `commit` or `abandon`: the bytes
     * it may publish (-1: none held), the count of bytes written it was made
     * at, and the tail of the buffer it skips to stay whole.
     */
    let reserved = -1;
    let reservedFrom = 0;
    let reservedSkip = 0;

    const self = {
        capacity,
        maxRecord,
        bell,
        /** What the writer's waits for room learnt of their spin, for diagnostics. */
        roomSpin,
        /**
         * The whole buffer of records, for the writer to build a record in
         * where `reserve` says: `bytes[at]` up to `bytes[at + length]`.
         */
        bytes,

        /**
         * The writer's: room for one record of up to `length` bytes, at
         * `bytes[at]`, the offset it returns, or -1 and nothing held when
         * there is not room now; `RingClosed` once the ring is closed. The
         * writer fills the bytes and publishes them with `commit`, or gives
         * the room back with `abandon`; the reader sees nothing of it before.
         * One reservation at a time: a second before the first is committed
         * throws.
         *
         * @param {number} length
         * @returns {number}
         */
        reserve(length){
            if (Atomics.load(control, CLOSED) !== 0)
            {
                throw new RingClosed();
            }
            if (reserved >= 0)
            {
                throw new Error('ring: reserved again before the last reservation was committed');
            }
            if (!Number.isInteger(length) || length < 0)
            {
                throw new RangeError(`ring: a record of ${length} bytes`);
            }
            if (length > maxRecord)
            {
                throw new RangeError(
                    `ring: a record of ${length} bytes is longer than ${maxRecord}`);
            }
            const written = load(WRITTEN);
            const free = capacity - ((written - load(READ)) >>> 0);
            const at = written & mask;
            // What runs past the end is put at the start, and the tail it
            // skips is spent: a record is always whole, so it is read in place.
            const tail = capacity - at;
            const need = ALIGN + aligned(length);
            const skip = tail < need ? tail : 0;
            if (skip + need > free)
            {
                return -1;
            }
            reserved = length;
            reservedFrom = written;
            reservedSkip = skip;
            return ((at + skip) & mask) + ALIGN;
        },

        /**
         * The writer's: publishes the first `length` bytes of the room
         * `reserve` gave (all of it by default) as one record, and rings the
         * doorbell. Throws where nothing is reserved or `length` is more than
         * was; `RingClosed` where the ring was closed by the time the record was
         * out: it may not be read. A commit that returns is read by a reader that
         * drains after it saw the close.
         *
         * @param {number} [length]
         */
        commit(length = reserved){
            if (reserved < 0)
            {
                throw new Error('ring: commit with nothing reserved');
            }
            if (!Number.isInteger(length) || length < 0 || length > reserved)
            {
                throw new RangeError(`ring: a commit of ${length} bytes, ${reserved} reserved`);
            }
            reserved = -1;
            if (Atomics.load(control, CLOSED) !== 0)
            {
                throw new RingClosed();
            }
            const at = reservedFrom & mask;
            // The tail skipped is marked only now: until the count moves, the
            // reader looks at none of these bytes.
            if (reservedSkip > 0)
            {
                words.setUint32(at, WRAP, true);
            }
            words.setUint32((at + reservedSkip) & mask, length, true);
            // The record is published by the index, and the index by the store
            // being atomic: a reader that sees the new count sees the bytes.
            Atomics.store(control, WRITTEN, (reservedFrom + reservedSkip + ALIGN
                + aligned(length)) | 0);
            // And again once the count is out: open then, a reader that closes
            // looks at the count after and reads this record; closed, the reader
            // may have drained before it, and the writer is told.
            if (Atomics.load(control, CLOSED) !== 0)
            {
                throw new RingClosed();
            }
            bell.ring();
        },

        /** The writer's: gives back the room `reserve` gave, nothing published. */
        abandon(){
            reserved = -1;
        },

        /**
         * The writer's, where it may block: `reserve`, waiting up to
         * `timeoutMs` in all for the reader to make room. -1 when there was
         * still no room once its time ran out.
         *
         * @param {number} length
         * @param {number} [timeoutMs]
         * @returns {number}
         */
        reserveWaiting(length, timeoutMs){
            const deadline = deadlineOf(timeoutMs);
            for (;;)
            {
                const room = Atomics.load(control, ROOM);
                const at = self.reserve(length);
                if (at >= 0)
                {
                    return at;
                }
                const end = waitFor(control, ROOM, room, ROOM_SLEEPS, deadline, roomSpin, CLOSED);
                if (end === 'closed')
                {
                    throw new RingClosed();
                }
                if (end === 'timed-out')
                {
                    // A last look: room made while the wait slept is room.
                    return self.reserve(length);
                }
            }
        },

        /** The count the reader moves when it frees room: what `roomAsync` waits past. */
        room: ()=>Atomics.load(control, ROOM),
        /**
         * The writer's: whether it wants room, waiting on the ring's room
         * bell. Said before its last try to write, so that room freed after
         * that try rings the bell.
         *
         * @param {boolean} wanted
         */
        wantRoom: wanted=>{
            Atomics.store(control, ROOM_WANTED, wanted ? 1 : 0);
        },
        /**
         * Settles once the reader has freed room since the count was `seen`
         * (`room`), or the ring closed: for a writer with records waiting for
         * room and an event loop to keep, which reserves nothing by waiting.
         *
         * @param {number} seen @returns {Promise<string>}
         */
        roomAsync: seen=>waitForAsync(control, ROOM, seen, ROOM_SLEEPS, Infinity, CLOSED),

        /**
         * `reserveWaiting` without blocking the thread: for a writer with an
         * event loop to keep, a page's own above all.
         *
         * @param {number} length
         * @param {number} [timeoutMs]
         * @returns {Promise<number>}
         */
        async reserveWaitingAsync(length, timeoutMs){
            const deadline = deadlineOf(timeoutMs);
            for (;;)
            {
                const room = Atomics.load(control, ROOM);
                const at = self.reserve(length);
                if (at >= 0)
                {
                    return at;
                }
                const end = await waitForAsync(control, ROOM, room, ROOM_SLEEPS, deadline, CLOSED);
                if (end === 'closed')
                {
                    throw new RingClosed();
                }
                if (end === 'timed-out')
                {
                    return self.reserve(length);
                }
            }
        },

        /**
         * The writer's: puts one record in, a copy of `record` as long as it
         * is now, and rings the doorbell -- `reserve`, the copy, `commit`.
         * False, and nothing written, when there is not room for it now;
         * `RingClosed` once the ring is closed.
         *
         * @param {ArrayLike<number>} record
         * @returns {boolean}
         */
        write(record){
            const taken = bytesOf(record, 'ring');
            const at = self.reserve(taken.length);
            if (at < 0)
            {
                return false;
            }
            bytes.set(taken, at);
            self.commit();
            return true;
        },

        /**
         * The writer's, where it may block: `write`, waiting up to
         * `timeoutMs` in all for the reader to make room.
         *
         * @param {ArrayLike<number>} record
         * @param {number} [timeoutMs]
         * @returns {boolean} whether it was written
         */
        writeWaiting(record, timeoutMs){
            const taken = bytesOf(record, 'ring');
            const at = self.reserveWaiting(taken.length, timeoutMs);
            if (at < 0)
            {
                return false;
            }
            bytes.set(taken, at);
            self.commit();
            return true;
        },

        /**
         * `writeWaiting` without blocking the thread.
         *
         * @param {ArrayLike<number>} record
         * @param {number} [timeoutMs]
         * @returns {Promise<boolean>} whether it was written
         */
        async writeWaitingAsync(record, timeoutMs){
            const taken = bytesOf(record, 'ring');
            const at = await self.reserveWaitingAsync(taken.length, timeoutMs);
            if (at < 0)
            {
                return false;
            }
            bytes.set(taken, at);
            self.commit();
            return true;
        },

        /**
         * The reader's: the next record, as a view into the ring that stays
         * valid until `release` -- or null when there is none.
         *
         * @returns {Uint8Array | null}
         */
        peek(){
            let read = load(READ);
            const written = load(WRITTEN);
            if (read === written)
            {
                peeked = false;
                return null;
            }
            let at = read & mask;
            let length = words.getUint32(at, true);
            if (length === WRAP)
            {
                // The tail skipped is room, as much as a record released: a
                // writer waiting for it is told the same way.
                read = (read + (capacity - at)) >>> 0;
                Atomics.store(control, READ, read | 0);
                Atomics.add(control, ROOM, 1);
                wake(control, ROOM, ROOM_SLEEPS);
                roomTold();
                at = 0;
                length = words.getUint32(0, true);
            }
            peeked = true;
            return bytes.subarray(at + ALIGN, at + ALIGN + length);
        },

        /**
         * The reader's: gives the record `peek` returned back to the writer.
         * Throws where `peek` returned none since the last release: it would
         * free a record not read.
         */
        release(){
            if (!peeked)
            {
                throw new Error('ring: release with no record peeked');
            }
            peeked = false;
            const read = load(READ);
            const at = read & mask;
            const length = words.getUint32(at, true);
            Atomics.store(control, READ, (read + ALIGN + aligned(length)) | 0);
            Atomics.add(control, ROOM, 1);
            wake(control, ROOM, ROOM_SLEEPS);
            roomTold();
        },

        /**
         * The reader's: the records there are, each handed to `take` before
         * the next is read, `most` at the most: a ring written without a pause
         * does not keep its reader from the others it reads. Returns how many.
         * A reader that took `most` does not wait on the doorbell next while
         * `held()` is not zero: what is left was rung for before its look, and
         * nothing will ring for it again. `take` may not read this ring itself
         * (`drain`, `peek`, `release`): it holds the record being taken. A
         * drain from it throws; a release from it frees the record, and the
         * drain throws as it would release it again.
         *
         * @param {(record: Uint8Array) => void} take
         * @param {number} [most]
         */
        drain(take, most = Infinity){
            if (draining)
            {
                throw new Error('ring: drained from inside its own take');
            }
            draining = true;
            let count = 0;
            try
            {
                for (let record = count < most ? self.peek() : null; record !== null;
                    record = count < most ? self.peek() : null)
                {
                    take(record);
                    self.release();
                    count++;
                }
            }
            finally
            {
                draining = false;
            }
            return count;
        },

        /**
         * Ends the ring for both sides: a writer waiting for room, and every
         * write after, end with `RingClosed`; the reader is rung, reads what
         * was written before, and finds `closed()` true.
         */
        close(){
            Atomics.store(control, CLOSED, 1);
            // Moved, not only notified: a writer that looked at the closed
            // word just before and sleeps just after finds the word moved.
            Atomics.add(control, ROOM, 1);
            Atomics.notify(control, ROOM);
            bell.ring();
            roomRung?.ring();
        },
        /** Whether either side closed the ring. */
        closed: ()=>Atomics.load(control, CLOSED) !== 0,

        /** Bytes held, records and their framing: for diagnostics. */
        held: ()=>(load(WRITTEN) - load(READ)) >>> 0,
    };
    return self;
}

/** @typedef {ReturnType<typeof openRing>} Ring */
/** @typedef {import('./bell.js').WaitEnd} WaitEnd */
