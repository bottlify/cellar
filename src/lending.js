/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * lending - a range of the one memory lent by one thread to another, which
 * reads it later where it lies (a graphics worker copying it to the GPU), in
 * place of a copy made at once.
 *
 * Until it is read the bytes must stay as they were at the lend. The lender
 * writes the range again only after something on its side lets it, and that
 * claims the range first (`claim`). A claim on a lend the borrower has not
 * begun copies the bytes into a stash both sides see and points the lend
 * there; one it is reading waits the read out, serving what this thread
 * serves while it waits (`whileWaiting`); one it has read is done. So neither
 * side waits on the other for longer than a read, and never on a lend not yet
 * sent: a lend's room in the stash is taken at the lend, in lend order.
 *
 * Everything lies in one range of the one memory (an arena's, or a keeper's
 * reservation; `lendingBytes` says how long): a head of counts, the lends'
 * slots, and the stash - a ring of bytes (`ring.js`, placed in the range).
 * The lends are a ring too, of `slots` slots in lend order: the lender takes
 * the next slot and the stash room after the last at each lend; the borrower,
 * as a lend is done, gives back the slots and the stash rooms of the lends
 * done before every one still out (the ring's `consume`), in lend order. A lend
 * done before an earlier one is given back with it: the order is the ring's
 * own, and a lend left out long holds what was lent after it.
 *
 * A slot's state moves LENT -> READING -> DONE on the borrower's side, or
 * LENT -> STASHED -> READING_STASHED -> DONE when the lender claims first; one
 * compareExchange on each side decides which. Why a borrower that finds a lend
 * stashed reads whole bytes: the lender copies them into the stash first and
 * then moves the state by its compareExchange, a store-release at least; the
 * borrower moves it by its own, a load-acquire at least, before it reads the
 * stash. Why a lender that finds a lend done may write the range: the borrower
 * reads before it stores DONE, a store-release; the lender loads DONE, a
 * load-acquire, before it lets anything write. Why the stash room is not
 * reused under a read: it is given back only by the sweep, after the lend is
 * done, and the lender takes room only past what the ring says was given back.
 * Atomics a lend: the lender's two stores (the state, the count of lends) and
 * the stash's reserve and commit; the borrower's one compareExchange and one
 * store, and the sweep's.
 *
 * A range of a frame space (`openFrames`) is pinned at the lend - its frames
 * stay where they are, never evicted - and let go of once it is stashed or
 * done, by the lender (as it lends or claims next); a range of plain memory
 * pins nothing. The same code: the source says where an address lies and
 * whether it pins.
 *
 * A thread can end anywhere, and a browser cannot say when a worker it
 * terminated has stopped. Each side is opened with its thread's identity
 * (`identity.js`), and every call checks its fence first. Whoever owns a
 * side that is finished says it gone (`identities.gone(id)`, which runs the
 * lending's `gone(id)`), stopped or not: fenced, its sweep or its stash copy
 * waited out a bounded time, then - a borrower gone leaves every lend done,
 * so no claim waits on a read that will not end; a lender gone leaves every
 * lend not being read done. Then the slots and the
 * stash are given back as they are. A sweep the borrower died in is taken up
 * again where it is: each of its steps is one a second sweep makes the same. A
 * lend the lender died making before it counted it is none, and its stash
 * room, committed or not, is given back with the next lend's (a lend gives
 * back the stash up to its own end), or by `gone` where none is out. A pin
 * it took and had not recorded is the frames' to report (`pinsAtGone`), as
 * every pin a thread ends with.
 *
 * Nothing fails quietly: a lend refused (no slot, no stash room, no pin)
 * answers -1 and is counted, and the caller copies; a claim that waited past
 * its limit throws `LendTimedOut` and is counted, its range not to be written;
 * a begin of a lend that is not there answers -1 and is counted.
 */

import { deadlineOf, sharedOnly, waitFor, wake, whole } from './bell.js';
import { alignUp, bufferReaching } from './bytes.js';
import { openByteRing, placeRingMemory, placedRingBytes, placedRingMemory } from './ring.js';

/** A slot's states. */
export const LEND = Object.freeze({ FREE: 0, LENT: 1, READING: 2, DONE: 3, STASHED: 4,
    READING_STASHED: 5 });
const { FREE, LENT, READING, DONE, STASHED, READING_STASHED } = LEND;

/** The head's words. */
const LAYOUT = 0;
const SLOTS = 1;
/** Lends ever made, and lends ever given back: the outstanding are between. */
const HEAD = 2;
const TAIL = 3;
/** Claims asleep on a read. */
const SLEEPS = 4;
/** Not zero while a sweep gives lends back. */
const SWEEPING = 5;
/** Lends whose pins the lender looked at: past them, all are let go of. */
const PINS = 6;
const LENT_COUNT = 8;
const REFUSED = 9;
const STASHED_COUNT = 10;
const WAITED = 11;
const TIMED_OUT = 12;
const LOST_BEGINS = 13;
/** The sides' identities: who is said gone as which. */
const LENDER = 14;
const BORROWER = 15;
/** The lender's slot plus one while it copies into the stash: a claim inside, for `gone`. */
const COPYING = 16;
const HEAD_WORDS = 20;
const LENDING_LAYOUT = 0x4c454e44;

/** A slot's words: its state, the range, its place in the stash, the stash's end after it, whether pinned. */
const STATE = 0;
const ADDRESS = 1;
const LENGTH = 2;
const STASH_AT = 3;
const STASH_END = 4;
const PINNED = 5;
const SLOT_WORDS = 8;

/** What `begin` answers for a lend read where it lies. */
export const IN_PLACE = -2;

/** A claim that waited past its limit for a read to end: its range must not be written. */
export class LendTimedOut extends Error {
    /** @param {number} address @param {number} length @param {number} waitedMs */
    constructor(address, length, waitedMs){
        super(`lending: a read of ${length} bytes at ${address} not done in ${waitedMs} ms`);
        this.name = 'LendTimedOut';
    }
}

/** @param {number} slots */
const slotsBytes = slots=>alignUp((HEAD_WORDS + slots * SLOT_WORDS) * 4, 64);

/** @param {number} n @param {number} to */

/**
 * The bytes a lending of `slots` lends and `stash` bytes of stash takes: what
 * a host takes from its arena (or a keeper's reservation) for it. A stash as
 * long as the most bytes outstanding at once that should be claimable without
 * a copy at the lend: a lend that finds no room is refused and copied.
 *
 * @param {{ slots?: number, stash?: number }} [sizes]
 */
export const lendingBytes = ({ slots = 4096, stash = 1 << 24 } = {})=>
    slotsBytes(checkSlots(slots)) + placedRingBytes(stash);

/** @param {number} slots */
const checkSlots = slots=>{
    whole('lending', 'slots', slots, 1, 1 << 20);
    if ((slots & (slots - 1)) !== 0)
    {
        throw new RangeError(`lending: ${slots} slots, not a power of two`);
    }
    return slots;
};

/**
 * A lending's memory: a range of the one memory, `lendingBytes` long at byte
 * `at` (a multiple of 64), zero when made.
 *
 * @typedef {{ memory: WebAssembly.Memory, at: number, slots: number, stash: number }}
 *     LendingMemory
 */

/**
 * Makes a lending in a range the host took from the one memory.
 *
 * @param {{ memory: WebAssembly.Memory, at: number, slots?: number, stash?: number }} where
 * @returns {LendingMemory}
 */
export function createLendingMemory({ memory, at, slots = 4096, stash = 1 << 24 }){
    const buffer = sharedOnly(memory.buffer, 'lending');
    whole('lending', 'a place', at, 0, buffer.byteLength - lendingBytes({ slots, stash }));
    if (at % 64 !== 0)
    {
        throw new RangeError(`lending: a place of ${at}, not a multiple of 64`);
    }
    const words = new Int32Array(buffer, at, HEAD_WORDS);
    words[SLOTS] = slots;
    placeRingMemory(buffer, at + slotsBytes(slots), stash, 'bytes');
    Atomics.store(words, LAYOUT, LENDING_LAYOUT);
    return { memory, at, slots, stash };
}

/**
 * Where a lend's addresses lie: plain memory, an address `base` past a byte of
 * the memory, nothing pinned; or a frame space (`openFrames`), each range
 * pinned while lent.
 *
 * @typedef {{ base?: number, space?: import('./frames.js').Frames }} LendSource
 */

/**
 * What both sides are made of: the words, the stash, the slots' walk, the
 * sweep, `gone` and the figures.
 *
 * @param {LendingMemory} lending @param {LendSource} source
 * @param {import('./identity.js').Identity} identity
 */
function openSides(lending, source, identity){
    if (typeof identity?.check !== 'function')
    {
        throw new TypeError('lending: opened with no identity (identity.js\'s join)');
    }
    const check = identity.check;
    // A zombie opening a side changes nothing and leaves no repair: its fence
    // first, as every entry point that writes the lending's words.
    check();
    const { memory, at, slots } = lending;
    const words = new Int32Array(memory.buffer, at, HEAD_WORDS + slots * SLOT_WORDS);
    if (words[LAYOUT] !== LENDING_LAYOUT || words[SLOTS] !== slots)
    {
        throw new Error('lending: the memory is not a lending of this layout');
    }
    const ringAt = at + slotsBytes(slots);
    const ring = openByteRing(placedRingMemory(sharedOnly(memory.buffer, 'lending'), ringAt));
    const stashAt = ring.bytes.byteOffset;
    const mask = slots - 1;
    const space = source.space ?? null;
    const base = source.base ?? 0;
    /** The memory as it is now: a view made again once it grew. */
    let bytes = new Uint8Array(memory.buffer);
    /**
     * The memory's bytes as far as `end` at least: made again where it grew,
     * never over the buffer this thread saw before another grew it
     * (`bufferReaching`), whose copies would be cut at the old end.
     *
     * @param {number} [end]
     */
    const bytesNow = (end = 0)=>{
        if (end > bytes.length || bytes.buffer !== memory.buffer)
        {
            bytes = new Uint8Array(bufferReaching(memory, end));
        }
        return bytes;
    };
    /** Slot `n`'s first word. @param {number} n */
    const slotOf = n=>HEAD_WORDS + (n & mask) * SLOT_WORDS;
    // Where a piece of a range lies, left here by `pieceOf`: no pair made.
    let pieceLength = 0;
    /**
     * Where the bytes from `address` lie in the memory, as one piece, `end` at
     * most: its length left in `pieceLength`. Plain memory is one piece; a
     * frame space, one a run of pages that follow one another.
     *
     * @param {number} address @param {number} end
     */
    const pieceOf = (address, end)=>{
        if (space === null)
        {
            pieceLength = end - address;
            return address - base;
        }
        pieceLength = space.runEnd(address, end) - address;
        return space.where(address);
    };
    /**
     * Gives back, in lend order, the lends done before every one still out:
     * each one's slot freed, the stash up to its end consumed. One sweep at a
     * time; each step one a second sweep makes the same, so a sweep a thread
     * ended in is taken up again where it is. With `orphans`, for a lender
     * gone: with nothing out, the stash it committed and never counted in a
     * lend is consumed too.
     *
     * @param {boolean} [orphans]
     */
    const sweep = (orphans = false)=>{
        // Held by its sweeper's identity: a sweep a thread was said gone in is
        // waited out, then taken up.
        if (Atomics.compareExchange(words, SWEEPING, 0, identity.id) !== 0)
        {
            return;
        }
        try
        {
            let tail = Atomics.load(words, TAIL);
            const head = Atomics.load(words, HEAD);
            // FREE at the tail: a sweep that ended after freeing it, before
            // moving the tail past it.
            for (let state = 0; tail !== head && ((state = Atomics.load(words,
                slotOf(tail) + STATE)) === DONE || state === FREE);)
            {
                const owed = (words[slotOf(tail) + STASH_END] - ring.consumed()) >>> 0;
                if (owed > 0)
                {
                    ring.consume(owed);
                }
                Atomics.store(words, slotOf(tail) + STATE, FREE);
                tail = (tail + 1) | 0;
                Atomics.store(words, TAIL, tail);
            }
            // A lender gone with nothing out: stash it committed and never
            // counted in a lend is given back now, not with the next lend's.
            if (orphans && tail === head && ring.available() > 0)
            {
                ring.consume(ring.available());
            }
        }
        finally
        {
            Atomics.compareExchange(words, SWEEPING, identity.id, 0);
        }
    };
    /**
     * Moves every outstanding lend in one of `from` to DONE, waking a claim on
     * it. @param {number[]} from
     */
    const finish = from=>{
        const head = Atomics.load(words, HEAD);
        for (let n = Atomics.load(words, TAIL); n !== head; n = (n + 1) | 0)
        {
            const state = slotOf(n) + STATE;
            for (let was = Atomics.load(words, state); from.includes(was);
                was = Atomics.load(words, state))
            {
                if (Atomics.compareExchange(words, state, was, DONE) === was)
                {
                    wake(words, state, SLEEPS);
                    break;
                }
            }
        }
    };
    const identities = identity.identities;
    /**
     * Takes side `word` (LENDER or BORROWER) for this opening: from no one, or
     * from an identity said gone to the end. A side held by another identity
     * not freed - live, or fenced with its repairs to come - is refused: two
     * openings of one side would split it, and gone of the first would then
     * find the side another's and repair nothing.
     *
     * @param {number} word @param {string} name
     */
    const take = (word, name)=>{
        for (let was = Atomics.load(words, word); ; was = Atomics.load(words, word))
        {
            if (was !== 0 && was !== identity.id && !identities.freed(was))
            {
                throw new Error(`lending: the ${name} is held by ${was}, not said gone`);
            }
            if (Atomics.compareExchange(words, word, was, identity.id) === was)
            {
                return;
            }
        }
    };
    const sides = {
        take,
        words, ring, space, slotOf, sweep, bytesNow, pieceOf, stashAt, check,
        get pieceLength(){
            return pieceLength;
        },
        /**
         * A side is finished (`id`, its identity's), stopped or not: fenced, then
         * the borrower - every lend done, no claim left waiting on its read, its
         * sweep waited out (bounded) and taken up; or the lender - its stash copy
         * waited out (bounded), every lend not being read done. Then what is done
         * is given back. Whether `id` was a side's; again, nothing more.
         *
         * @param {number} id
         */
        gone(id){
            check();
            const borrower = Atomics.load(words, BORROWER) === id;
            const lender = Atomics.load(words, LENDER) === id;
            if (!borrower && !lender || id === identity.id)
            {
                return false;
            }
            identities.fence(id);
            if (borrower)
            {
                identities.left(()=>Atomics.load(words, SWEEPING) === id);
                Atomics.compareExchange(words, SWEEPING, id, 0);
                finish([LENT, READING, STASHED, READING_STASHED]);
            }
            else
            {
                identities.left(()=>Atomics.load(words, COPYING) !== 0);
                Atomics.store(words, COPYING, 0);
                finish([LENT, STASHED]);
            }
            sweep(lender);
            return true;
        },
        /** The lends out, and what was lent, refused, stashed, waited for and lost. */
        figures: ()=>({ outstanding: (Atomics.load(words, HEAD) - Atomics.load(words, TAIL)) >>> 0,
            lent: Atomics.load(words, LENT_COUNT) >>> 0,
            refused: Atomics.load(words, REFUSED) >>> 0,
            stashed: Atomics.load(words, STASHED_COUNT) >>> 0,
            waited: Atomics.load(words, WAITED) >>> 0,
            timedOut: Atomics.load(words, TIMED_OUT) >>> 0,
            lostBegins: Atomics.load(words, LOST_BEGINS) >>> 0,
            stashFree: ring.free() }),
    };
    identities.onGone(identity.id, id=>{
        sides.gone(id);
    });
    return sides;
}

/**
 * The lending side: one thread.
 *
 * @param {LendingMemory} lending @param {LendSource} source
 * @param {{ identity: import('./identity.js').Identity, waitLimitMs?: number }} options
 *     `identity`: this thread's, whose fence every call checks
 */
export function openLender(lending, source, { identity, waitLimitMs = 10_000 }){
    const sides = openSides(lending, source, identity);
    const { words, ring, space, slotOf, pieceOf, stashAt, bytesNow, check } = sides;
    sides.take(LENDER, 'lender');
    const slots = lending.slots;
    /** A refusal counted: the caller copies. */
    const refuse = ()=>{
        Atomics.add(words, REFUSED, 1);
        return -1;
    };
    /** Lets go of slot `s`'s pin where it holds one. @param {number} s */
    const letGo = s=>{
        if (words[s + PINNED] !== 0)
        {
            words[s + PINNED] = 0;
            space?.release(words[s + ADDRESS] >>> 0, words[s + LENGTH]);
        }
    };
    /** The pins of the lends given back before `tail`, let go of. @param {number} tail */
    const letGoBefore = tail=>{
        let n = Atomics.load(words, PINS);
        if (n === tail)
        {
            return;
        }
        for (; n !== tail; n = (n + 1) | 0)
        {
            letGo(slotOf(n));
        }
        Atomics.store(words, PINS, n);
    };
    return {
        /**
         * A slot for `[address, address + length)`, the bytes as they are now
         * to be read later; or -1, counted, where no slot or no stash room is
         * free or the frames would not pin: then the caller copies. Makes
         * nothing.
         *
         * @param {number} address @param {number} length
         */
        lend(address, length){
            check();
            whole('lending', 'an address', address, 0, 0xffffffff);
            whole('lending', 'a length', length, 1, ring.capacity);
            const tail = Atomics.load(words, TAIL);
            letGoBefore(tail);
            const head = Atomics.load(words, HEAD);
            if (((head - tail) >>> 0) >= slots)
            {
                return refuse();
            }
            // Whole in the stash: a room that would run past its end starts it again.
            const offset = ring.written() & (ring.capacity - 1);
            const pad = offset + length > ring.capacity ? ring.capacity - offset : 0;
            if (pad + length > ring.free())
            {
                return refuse();
            }
            if (space !== null && space.pin(address, length) !== 'ok')
            {
                return refuse();
            }
            if (pad > 0)
            {
                ring.reserve(pad);
                ring.commit();
            }
            const s = slotOf(head);
            words[s + STASH_AT] = ring.reserve(length);
            ring.commit();
            words[s + ADDRESS] = address;
            words[s + LENGTH] = length;
            words[s + STASH_END] = ring.written();
            words[s + PINNED] = space !== null ? 1 : 0;
            Atomics.store(words, s + STATE, LENT);
            Atomics.store(words, HEAD, (head + 1) | 0);
            Atomics.add(words, LENT_COUNT, 1);
            return head & (slots - 1);
        },
        /**
         * Before anything on this side lets `[address, address + length)` be
         * written: every lend it overlaps made safe to write over - stashed where
         * not begun, waited for where being read, nothing where done. Throws
         * `LendTimedOut`, counted, where a read did not end in time: the range
         * must not be written. O(1) with nothing out, O(lends out) at most.
         *
         * @param {number} address @param {number} length
         */
        claim(address, length){
            check();
            whole('lending', 'an address', address, 0, 0xffffffff);
            whole('lending', 'a length', length, 0, 0xffffffff);
            const head = Atomics.load(words, HEAD);
            for (let n = Atomics.load(words, TAIL); n !== head; n = (n + 1) | 0)
            {
                const s = slotOf(n);
                let state = Atomics.load(words, s + STATE);
                const from = words[s + ADDRESS] >>> 0;
                const lent = words[s + LENGTH];
                if (state === FREE || from >= address + length || from + lent <= address)
                {
                    continue;
                }
                if (state === LENT)
                {
                    // The bytes first, the state after: a borrower that finds it
                    // stashed finds them whole.
                    const into = stashAt + words[s + STASH_AT];
                    // Said while it copies: a lender said gone in here is waited out.
                    Atomics.store(words, COPYING, (n & (slots - 1)) + 1);
                    for (let done = 0; done < lent; done += sides.pieceLength)
                    {
                        const where = pieceOf(from + done, from + lent);
                        bytesNow(where + sides.pieceLength).copyWithin(into + done, where,
                            where + sides.pieceLength);
                    }
                    state = Atomics.compareExchange(words, s + STATE, LENT, STASHED);
                    Atomics.store(words, COPYING, 0);
                    if (state === LENT)
                    {
                        Atomics.add(words, STASHED_COUNT, 1);
                        letGo(s);
                        continue;
                    }
                }
                if (state === READING)
                {
                    Atomics.add(words, WAITED, 1);
                    const deadline = deadlineOf(waitLimitMs);
                    while (state === READING)
                    {
                        if (waitFor(words, s + STATE, READING, SLEEPS, deadline) === 'timed-out')
                        {
                            state = Atomics.load(words, s + STATE);
                            if (state === READING)
                            {
                                Atomics.add(words, TIMED_OUT, 1);
                                throw new LendTimedOut(from, lent, waitLimitMs);
                            }
                        }
                        state = Atomics.load(words, s + STATE);
                    }
                }
                if (state === DONE)
                {
                    letGo(s);
                }
            }
        },
        gone: sides.gone,
        figures: sides.figures,
    };
}

/**
 * The borrowing side: one thread at a time.
 *
 * @param {LendingMemory} lending @param {LendSource} source
 * @param {{ identity: import('./identity.js').Identity }} options  `identity`: this
 *     thread's, whose fence every call checks
 */
export function openBorrower(lending, source, { identity }){
    const sides = openSides(lending, source, identity);
    const { words, slotOf, sweep, pieceOf, stashAt, bytesNow, check } = sides;
    sides.take(BORROWER, 'borrower');
    const self = {
        /**
         * Lend `slot` begun: where its bytes lie - an offset of the memory, in the
         * stash, whole; or `IN_PLACE`, where it was lent (`borrow` walks it); or
         * -1, counted, where it is not lent. Makes nothing.
         *
         * @param {number} slot
         */
        begin(slot){
            check();
            const s = slotOf(whole('lending', 'a slot', slot, 0, lending.slots - 1));
            const was = Atomics.compareExchange(words, s + STATE, LENT, READING);
            if (was === LENT)
            {
                return IN_PLACE;
            }
            if (was === STASHED && Atomics.compareExchange(words, s + STATE, STASHED,
                READING_STASHED) === STASHED)
            {
                return stashAt + words[s + STASH_AT];
            }
            Atomics.add(words, LOST_BEGINS, 1);
            return -1;
        },
        /**
         * Lend `slot` read: done, a claim waiting on it woken, and what is done
         * given back in lend order.
         *
         * @param {number} slot
         */
        done(slot){
            check();
            const s = slotOf(whole('lending', 'a slot', slot, 0, lending.slots - 1));
            const state = Atomics.load(words, s + STATE);
            if (state === READING || state === READING_STASHED)
            {
                Atomics.store(words, s + STATE, DONE);
                wake(words, s + STATE, SLEEPS);
            }
            sweep();
        },
        /**
         * Lend `slot`'s bytes handed to `use` where they lie - the memory, the
         * offset and length of each piece (one, but for a frame space whose
         * pages do not follow one another), and where in the lend it begins -
         * then done. False where it is not lent. `use` keeps nothing past its
         * call; made once, it makes the borrow make nothing.
         *
         * @param {number} slot
         * @param {(bytes: Uint8Array, offset: number, length: number, at: number) => void} use
         */
        borrow(slot, use){
            const where = self.begin(slot);
            if (where === -1)
            {
                return false;
            }
            try
            {
                const s = slotOf(slot);
                const length = words[s + LENGTH];
                if (where >= 0)
                {
                    use(bytesNow(where + length), where, length, 0);
                }
                else
                {
                    const from = words[s + ADDRESS] >>> 0;
                    for (let at = 0; at < length; at += sides.pieceLength)
                    {
                        const piece = pieceOf(from + at, from + length);
                        use(bytesNow(piece + sides.pieceLength), piece, sides.pieceLength, at);
                    }
                }
            }
            finally
            {
                self.done(slot);
            }
            return true;
        },
        gone: sides.gone,
        figures: sides.figures,
    };
    return self;
}
