/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Records - or a stream of bytes (`openByteRing`) - from one thread to another
 * through shared memory, and a doorbell the reader waits on until there is
 * something to read.
 *
 * A thread that runs something long cannot stop to take a message: a message
 * is delivered only when the thread returns to its event loop. What it is
 * sent is written here instead and read between two steps of its work, and
 * when it has nothing to do it waits on the ring's doorbell rather than on the
 * event loop.
 *
 * One writer and one reader (many writers: `openWritersRing`, `words.js`, over
 * the same control words, bells and wrap). Nothing written is lost: a record that does not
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

import { createSpin, deadlineOf, markDoorbell, openDoorbell, sharedOnly, waitFor, waitForAsync,
    whole, wake } from './bell.js';
import { WrongLayout, alignUp, bufferReaching, bufferTo,
    bytesOf, isBufferOf, placeIn }
    from './bytes.js';
import { openEnd } from './identity.js';
import { copyWithinRun } from './same-memory.js';
import { createSpares } from './spares.js';

/**
 * Words of the control block, on three cache lines by who writes them. The
 * first, seldom written, both sides read: the writer's waits asleep on
 * `ROOM`, not zero once either side closed the ring, the layout and the
 * capacity every opening checks, not zero while a writer waiting on its
 * doorbell wants room (`wantRoom`). The second is the writer's: bytes ever
 * written, and the ring's own doorbell, which the writer rings. The third is
 * the reader's: bytes ever read, and a count it moves when it frees room. On
 * one line, every word either side wrote took the line from the other's core.
 */
const ROOM_SLEEPS = 1;
/**
 * Where the ring's doorbell and its room bell lie, made once and read by an opening
 * from its place alone (`ringMemoryAt`): a word's index in the ring's buffer plus one,
 * 0 for no room bell, `ELSEWHERE` for a bell in another buffer, which no place names.
 */
const BELL_AT = 2;
const ROOM_BELL_AT = 3;
const ELSEWHERE = -1;
const CLOSED = 4;
/** What a thread inside its `close` adds to it, beside one for each close done. */
const CLOSER = 1 << 16;
/** How long another is waited for there: one taken off its core for a while was 23 ms late. */
const CLOSER_MS = 100;
const LAYOUT = 5;
const CAPACITY = 6;
const ROOM_WANTED = 7;
/**
 * Each side's end where it was opened with an identity (`openEnd`: the holder, then
 * the word it marks inside a call), the count of openings with none, and the id of a
 * side the other found said gone and closed the ring for (`otherGone`), 0 where none.
 */
const READER_END = 8;
const WRITER_END = 10;
const OPENINGS = 12;
const GONE = 13;
/**
 * How far either side of a ring of records counts, in fours of bytes, before it begins anew: a
 * count below it is a small integer in every engine. A whole count of bytes passes 1 GiB in a
 * busy ring's first minutes, and Chrome makes a number on the heap of each larger one that
 * `Atomics.load` answers or `Atomics.store` is given: a hundred bytes a record from then on.
 */
const COUNTS = 2 ** 30;
const WRITTEN = 16;
const OWN_BELL = 17;
const READ = 32;
const ROOM = 33;
/**
 * A ring of bytes' counts go to 2^32 for its host (`written`, `consumed`), and are kept in two
 * words for `COUNTS`' reason: the count's low 31 bits, as a small integer of either sign, and
 * `PARTS` words on, which quarter of 2^32 it is in. That one is written first, and only as a
 * quarter ends: whoever reads the count's own word before it may find it one quarter ahead, told
 * by the bit both hold.
 */
const PARTS = 5;
const QUARTER = 2 ** 30;
/** The low 31 bits of `count` as a small integer. @param {number} count */
const small = count=>((count & 0x7fffffff) ^ QUARTER) - QUARTER;
/**
 * The count of bytes in word `word` of a ring of bytes' `control`, whole: below 2^32.
 *
 * @param {Int32Array} control @param {number} word
 */
const wholeCount = (control, word)=>{
    const low = Atomics.load(control, word);
    const quarter = Atomics.load(control, word + PARTS);
    const its = ((low >>> 30) & 1) === (quarter & 1) ? quarter : quarter + 3;
    return (its & 3) * QUARTER + (low & QUARTER - 1);
};
/**
 * An empty ring's counts set to `count`, for a test that starts them near their wrap.
 *
 * @internal
 * @param {Int32Array} control @param {number} count
 */
export const startBytesAt = (control, count)=>{
    for (const word of [WRITTEN, READ])
    {
        control[word + PARTS] = Math.floor(count / QUARTER);
        control[word] = small(count | 0);
    }
};
const CONTROL_WORDS = 48;
/**
 * A word no zeroed or foreign memory holds: "RNG" and the layout's version, a ring of records.
 * Version 3: a length word carries the flags of a record's parts. Version 4: each side's
 * words on a line of its own. Version 5: the places of its bells in its control words.
 * Version 6: a ring of records counts in fours (`COUNTS`).
 * Version 7: a ring of bytes counts in two words (`PARTS`).
 */
const RING_LAYOUT = 0x524e4707;
/**
 * The same of a ring of records whose bodies lie at multiples of 8, not 4
 * (`createRingMemory`'s `align`): a reader views 8-byte elements in place.
 */
const RING_LAYOUT_8 = RING_LAYOUT | 0x80;
/** The same of a ring of bytes: a stream, no records (`openByteRing`). */
const BYTES_LAYOUT = RING_LAYOUT | 0x40;
/**
 * The same of a ring of records many writers reserve in, each record's length
 * word published last (`openWritersRing`, `words.js`), bodies at multiples of 4
 * or of 8.
 */
export const WRITERS_LAYOUT = RING_LAYOUT | 0x20;
export const WRITERS_LAYOUT_8 = WRITERS_LAYOUT | 0x80;
/** The word a writer waiting for room sleeps on, for a test of the close. */
export const ROOM_WORD = ROOM;
/** The words of the counts, for a test that sets them. */
export const WRITTEN_WORD = WRITTEN;
export const READ_WORD = READ;
/** The word not zero once either side closed the ring, and the layout word: a guest names them. */
export const CLOSED_WORD = CLOSED;
export const LAYOUT_WORD = LAYOUT;

/**
 * Why a write, or a wait for room, ended without writing: the ring was closed - by
 * either side, or for a side whose identity was said gone (`gone`, that identity's id,
 * and `side`, which side it held; 0 and null for a close of a side's own).
 */
export class RingClosed extends Error {
    /** @param {number} [gone] @param {'reader' | 'writer' | null} [side] */
    constructor(gone = 0, side = null){
        super(gone === 0 ? 'ring: closed' : `ring: closed, its ${side} (identity ${gone}) said`
            + ' gone');
        this.name = 'RingClosed';
        this.gone = gone;
        this.side = side;
    }
}

/**
 * The `RingClosed` of a ring closed, naming the side it was closed for where that
 * side's identity was said gone.
 *
 * @param {Int32Array} control
 */
export const closedOf = control=>{
    const gone = Atomics.load(control, GONE);
    return gone === 0 ? new RingClosed() : new RingClosed(gone,
        Atomics.load(control, READER_END) === gone ? 'reader' : 'writer');
};

/**
 * How often a writer waiting for room looks whether its reader's identity was said
 * gone (`otherGone`): a few loads, well within `GONE_BOUND_MS`, so the bound a gone is
 * answered in is the system's, not the ring's. A writer with room never looks.
 */
const GONE_LOOK_MS = 100;

/**
 * How an opening of a ring names its side, with its thread's identity: its end held
 * by it (`openEnd`) while the identity lives, and the other side watched - a writer's
 * wait for room ends with `RingClosed` naming the reader once the reader's identity
 * was said gone (`otherGone`).
 *
 * @typedef {{ side: 'reader' | 'writer',
 *     identity: import('./identity.js').Identity }} RingOpening
 */

/**
 * Why a record that came in parts was not handed whole (`peek`, `peekAt`, `drain`,
 * `drainAt`): no place to gather it in was named (`place` null), or the place, `place`
 * bytes, is shorter than the record needs. `need` is its length where its writer said
 * it (`expect`, `exact` true), else the bytes it has reached so far, at least what it
 * needs: a reader names a place of `need` bytes or more (`gatherInto`) and reads again,
 * nothing lost.
 */
export class GatherRefused extends RangeError {
    /** @param {number} need @param {boolean} exact @param {number | null} place */
    constructor(need, exact, place){
        super(place === null ? `ring: a record of ${need} bytes${exact ? '' : ' at least'} that`
            + ' came in parts read whole with no place to gather it in: name one (gatherInto),'
            + ' or read it by parts (drainParts)'
            : `ring: a record of ${need} bytes${exact ? '' : ' at least'} does not fit the place`
            + ` to gather it in, of ${place}: name a larger one (gatherInto) and read again`);
        this.name = 'GatherRefused';
        this.need = need;
        this.exact = exact;
        this.place = place;
    }
}

/** A record's length word that means "the rest of the buffer is unused; go to the start". */
export const WRAP = 0xffffffff;
/**
 * A length word's flags, above any length a part holds (under 2^29): more
 * parts of this record follow; this part goes on a record begun before it;
 * this first part's body begins with the record's whole length, a word in an
 * alignment's room not counted in the part's length, so a reader gathering it
 * knows at its first part whether its place holds it. A record that goes
 * whole has none; WRAP, every bit set, is told apart first.
 */
const MORE = 0x80000000;
const GOES_ON = 0x40000000;
const TOTAL = 0x20000000;
const LENGTH_BITS = 0x1fffffff;
/** Every flag of a length word: none set, a record that went whole (WRAP has them all). */
const PART_FLAGS = MORE | GOES_ON | TOTAL;
/** A record begun in parts that the reader is reading: whole (`drain`, `peek`), or by parts. */
const READ_WHOLE = 1;
const READ_PARTS = 2;

/**
 * @typedef {Object} RingMemory
 * @property {Int32Array} control  its control words, in its range
 * @property {Uint8Array} data  its bytes, after them
 * @property {import('./bell.js').DoorbellMemory} bell  the doorbell it rings
 * @property {import('./bell.js').DoorbellMemory | null} [roomBell]  the writer's, rung as room
 *     is freed, or none
 */

/** The control words and the ring's own doorbell, before its bytes: three lines. */
export const HEAD_BYTES = CONTROL_WORDS * 4;

/** @param {number} capacity */
const ringSize = capacity=>{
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
    return size;
};

/**
 * The bytes a ring of `capacity` takes where it is placed (`createRingMemory`'s
 * `memory` and `at`): its control words and its doorbell, then its bytes, the
 * capacity rounded up to a power of two of at least 64.
 *
 * @param {{ capacity: number }} options
 */
export const ringBytes = ({ capacity })=>HEAD_BYTES + ringSize(capacity);

/**
 * The memory of a ring another thread placed at byte `at` of `memory`, read
 * from its control words - its bells too, as it was made: a thread handed only
 * the place opens it, as a value call can hand a place and not views. Throws
 * where no ring lies there, or where a bell of the ring lies in another buffer
 * than the ring, which the place does not name: such a ring is handed whole.
 *
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number} at
 * @returns {RingMemory}
 */
export function ringMemoryAt(memory, at){
    let buffer = /** @type {SharedArrayBuffer} */ (bufferTo(memory, at + HEAD_BYTES));
    if (!Number.isInteger(at) || at < 0 || at % 64 !== 0 || at + HEAD_BYTES > buffer.byteLength)
    {
        throw new RangeError(`ring: a place of ${at}`);
    }
    const layout = Atomics.load(new Int32Array(buffer, at, CONTROL_WORDS), LAYOUT);
    const size = Atomics.load(new Int32Array(buffer, at, CONTROL_WORDS), CAPACITY);
    if (size > 0)
    {
        buffer = /** @type {SharedArrayBuffer} */ (bufferTo(memory, at + HEAD_BYTES + size));
    }
    const control = new Int32Array(buffer, at, CONTROL_WORDS);
    if (layout !== RING_LAYOUT && layout !== RING_LAYOUT_8 && layout !== BYTES_LAYOUT
        && layout !== WRITERS_LAYOUT && layout !== WRITERS_LAYOUT_8
        || at + HEAD_BYTES + size > buffer.byteLength)
    {
        throw new WrongLayout('ring', { at });
    }
    /** @param {number} word @param {string} which */
    const bellAt = (word, which)=>{
        const said = Atomics.load(control, word);
        if (said === ELSEWHERE)
        {
            throw new WrongLayout('ring', { at, detail: `made with its ${which} in another`
                + ' buffer, which its place does not name: its memory is handed whole' });
        }
        if (said === 0)
        {
            return null;
        }
        const index = (said >>> 0) - 1;
        const its = /** @type {SharedArrayBuffer} */ (bufferTo(memory, (index + 2) * 4));
        if ((index + 2) * 4 > its.byteLength)
        {
            throw new WrongLayout('ring', { at, detail: `its ${which} at word ${index} lies past`
                + ' the memory' });
        }
        return { buffer: its, index };
    };
    const bell = bellAt(BELL_AT, 'doorbell');
    if (bell === null)
    {
        throw new WrongLayout('ring', { at, detail: 'no doorbell recorded' });
    }
    return { control, data: new Uint8Array(buffer, at + HEAD_BYTES, size), bell,
        roomBell: bellAt(ROOM_BELL_AT, 'room bell') };
}

/**
 * What a ring's control word records of where `bell` lies (`BELL_AT`): its index plus
 * one where it lies in `buffer`, the ring's.
 *
 * @param {import('./bell.js').DoorbellMemory | null} bell @param {ArrayBufferLike} buffer
 * @param {unknown} memory  the memory the ring's buffer is one of
 */
const bellPlace = (bell, buffer, memory)=>(bell === null ? 0
    : bell.buffer === buffer || (memory !== undefined && isBufferOf(memory, bell.buffer))
        ? (bell.index + 1) | 0 : ELSEWHERE);

/**
 * The memory of a new ring, to be opened on both sides: at byte `at` of
 * `memory` (a range of one shared memory, `ringBytes` long, as every primitive
 * is placed), or in a buffer of its own.
 *
 * @param {Object} options
 * @param {number} options.capacity  bytes, rounded up to a power of two of at least 64
 * @param {'records' | 'bytes' | 'writers'} [options.mode]  records (`openRing`), a stream of
 *     bytes (`openByteRing`), or records of many writers (`openWritersRing`): what every
 *     opening of the memory finds
 * @param {import('./bell.js').DoorbellMemory} [options.bell]  one shared with other rings;
 *     the ring's own by default, in its range. Its place is recorded in the control words
 *     where it lies in the ring's buffer, so the ring's place alone opens it as made
 *     (`ringMemoryAt`); a bell of another buffer is not, and such a ring is handed whole
 * @param {import('./bell.js').DoorbellMemory | null} [options.roomBell]  the writer's
 *     doorbell, rung as the reader frees room while the writer wants room (`wantRoom`), so
 *     that a writer waiting on its bell for everything it is told (a link's side) waits on
 *     one word: none by default; recorded as `bell` is
 * @param {WebAssembly.Memory | SharedArrayBuffer} [options.memory]  where it is placed
 * @param {number} [options.at]  its byte there, a multiple of 64
 * @param {4 | 8} [options.align]  where a ring of records' bodies lie, every part's too: at
 *     multiples of 4, or of 8 for a reader that views 8-byte elements in place; a record
 *     then pays a head of 8 bytes, not 4, and its length rounded up to 8
 * @returns {RingMemory}
 */
export function createRingMemory({ capacity, mode = 'records', bell, roomBell = null, memory,
    at, align = 4 } = /** @type {any} */ ({}))
{
    if (mode !== 'records' && mode !== 'bytes' && mode !== 'writers')
    {
        throw new RangeError(`ring: a ring of ${mode}`);
    }
    if (align !== 4 && (align !== 8 || mode === 'bytes'))
    {
        throw new RangeError(`ring: an alignment of ${align} for a ring of ${mode}`);
    }
    const size = ringSize(capacity);
    const place = placeIn('ring', { memory, at }, HEAD_BYTES + size);
    const control = new Int32Array(place.buffer, place.at, CONTROL_WORDS);
    control[LAYOUT] = mode === 'bytes' ? BYTES_LAYOUT
        : mode === 'writers' ? (align === 8 ? WRITERS_LAYOUT_8 : WRITERS_LAYOUT)
            : align === 8 ? RING_LAYOUT_8 : RING_LAYOUT;
    control[CAPACITY] = size;
    const rung = bell ?? { buffer: place.buffer, index: place.at / 4 + OWN_BELL };
    bell === undefined && markDoorbell(control, OWN_BELL);
    control[BELL_AT] = bellPlace(rung, place.buffer, memory);
    control[ROOM_BELL_AT] = bellPlace(roomBell, place.buffer, memory);
    return { control, data: new Uint8Array(place.buffer, place.at + HEAD_BYTES, size),
        bell: rung, roomBell };
}

/**
 * What every mode of a ring is made of: its memory checked as one of `layout`,
 * its counts, its bells, the reader's freeing of room as the writer is told of
 * it, the writer's waits for room, and the close. One mechanism; each mode adds
 * the methods it has of its own - the ring of many writers (`words.js`) too,
 * whose written count is the count its writers reserve by.
 *
 * @param {RingMemory} memory @param {number} layout @param {number} [other]  a layout
 *     also of this mode
 * @param {RingOpening} [opening]  the side this opening is and its identity
 * @param {boolean} [writers]  a ring of many writers, whose writers hold no end
 */
export function openSides(memory, layout, other = layout, opening, writers = false){
    const control = memory.control instanceof Int32Array ? memory.control
        : new Int32Array(memory.control);
    const bytes = memory.data instanceof Uint8Array ? memory.data : new Uint8Array(memory.data);
    const capacity = bytes.length;
    // A control block of another ring, or memory that is none, would be read
    // as counts: a ring that holds nothing, or a wait for room that never ends.
    if (control.length < CONTROL_WORDS || control[LAYOUT] !== layout && control[LAYOUT] !== other
        || control[CAPACITY] !== capacity || capacity < 64 || (capacity & (capacity - 1)) !== 0)
    {
        throw new WrongLayout('ring');
    }
    const bell = openDoorbell(memory.bell);
    if (opening !== undefined && (opening.side !== 'reader' && opening.side !== 'writer'
        || typeof opening.identity?.check !== 'function'))
    {
        throw new TypeError('ring: an opening names its side (\'reader\', \'writer\') and its'
            + ' identity');
    }
    const side = opening?.side ?? null;
    /** This opening's end, where it holds one: a ring of many writers' writers hold none. */
    const end = opening === undefined || writers && side === 'writer' ? null
        : openEnd(control, side === 'reader' ? READER_END : WRITER_END, OPENINGS,
            opening.identity, `ring: its ${side}`);
    /** The other side's end a waiting writer watches, where this opening is the writer. */
    const watched = side === 'writer' ? READER_END : side === 'reader' ? WRITER_END : -1;
    const identities = opening?.identity.identities;
    /**
     * Whether the other side's end is held by an identity said gone: the ring then
     * closed for it, as the gone's own repair would close it on the thread that said it -
     * here from the table, on any thread. A look of a few loads, made by a wait, never by
     * a write with room.
     */
    const otherGone = ()=>{
        const held = watched < 0 ? 0 : Atomics.load(control, watched);
        if (held <= 0 || /** @type {NonNullable<typeof identities>} */ (identities).live(held))
        {
            return false;
        }
        Atomics.compareExchange(control, GONE, 0, held);
        close();
        return true;
    };
    /**
     * The deadline of one sleep of a wait for room: `deadline`, or sooner where this
     * opening watches the other side, so a gone is seen within `GONE_LOOK_MS`.
     *
     * @param {number} deadline
     */
    const sliceOf = deadline=>(watched === WRITER_END || watched < 0 ? deadline
        : Math.min(deadline, performance.now() + GONE_LOOK_MS));
    /**
     * Ends the ring for both sides: a writer waiting for room, and every
     * write after, end with `RingClosed`; the reader is rung, reads what
     * was written before, and finds `closed()` true. This opening's end is free again.
     *
     * Once it returns nobody that began to close the ring writes there: the other side gives the
     * memory back as it finds it closed, and closed it first, and this one's bells rang after
     * that, one more in a word of what another had put there.
     */
    const close = ()=>{
        // Seen closed from here on, by one who is inside still.
        Atomics.add(control, CLOSED, CLOSER);
        // Moved, not only notified: a writer that looked at the closed
        // word just before and sleeps just after finds the word moved.
        Atomics.add(control, ROOM, 1);
        Atomics.notify(control, ROOM);
        bell.ring();
        roomRung?.ring();
        end?.release();
        // The last this opening writes there.
        Atomics.add(control, CLOSED, 1 - CLOSER);
        if (Atomics.load(control, CLOSED) >= CLOSER)
        {
            othersClosed();
        }
    };
    /** Waits for another thread inside its `close`, some instructions long, or till it is gone. */
    const othersClosed = ()=>{
        for (const until = performance.now() + CLOSER_MS; performance.now() < until;)
        {
            for (let looks = 0; looks < 64; looks++)
            {
                if (Atomics.load(control, CLOSED) < CLOSER)
                {
                    return;
                }
            }
        }
    };
    /**
     * The writer's doorbell, rung as room is freed while the writer wants it.
     * The reader moves the read count, then looks at the want; the writer
     * says it wants, then tries to write again: one of the two sees the
     * other's word, so room freed as the writer goes to sleep is never missed,
     * and a writer that wants none is not woken by every release.
     */
    const roomRung = memory.roomBell ? openDoorbell(memory.roomBell) : null;
    /** The room bell's words and count, where a wait that serves sleeps (`servedWaiting`). */
    const roomWords = memory.roomBell ? new Int32Array(memory.roomBell.buffer) : null;
    const roomAt = memory.roomBell ? memory.roomBell.index : 0;
    /** @param {number} index */
    const load = index=>Atomics.load(control, index) >>> 0;
    /** The spin of the writer's waits for room. */
    const roomSpin = createSpin();
    /**
     * `waiting` that serves `serve` while it waits, for this wait only (`waitFor`'s
     * `serve`): it sleeps on the room bell, not on `ROOM`, said wanted for the wait, so
     * that room freed rings it and so does whatever else rings that bell - a ring
     * this thread reads whose writer waits on this ring's reader. Every event the
     * server serves rings the bell: no slice, no timer. The count is read before each
     * try, so what rings between the try and the sleep is not missed.
     *
     * @param {(length: number) => number} reserve @param {number} length
     * @param {number} deadline @param {() => void} serve @returns {number}
     */
    const servedWaiting = (reserve, length, deadline, serve)=>{
        if (roomWords === null)
        {
            throw new Error('ring: a wait for room that serves while it waits sleeps on the'
                + ' ring\'s room bell, which what it serves rings (createRingMemory\'s'
                + ' roomBell): this ring has none');
        }
        if (typeof serve !== 'function')
        {
            throw new TypeError('ring: what a wait for room serves (serve) is a function');
        }
        const was = Atomics.load(control, ROOM_WANTED);
        Atomics.store(control, ROOM_WANTED, 1);
        try
        {
            for (;;)
            {
                const seen = Atomics.load(roomWords, roomAt);
                const at = reserve(length);
                if (at >= 0)
                {
                    return at;
                }
                // A close rings the room bell; the try after it throws `RingClosed`.
                const slice = sliceOf(deadline);
                if (waitFor(roomWords, roomAt, seen, roomAt + 1, slice, roomSpin, -1, roomAt,
                    serve) === 'timed-out')
                {
                    if (slice < deadline)
                    {
                        if (otherGone())
                        {
                            throw closedOf(control);
                        }
                        continue;
                    }
                    return reserve(length);
                }
            }
        }
        finally
        {
            Atomics.store(control, ROOM_WANTED, was);
        }
    };
    return {
        control, bytes, capacity, mask: capacity - 1, bell, roomSpin, load,
        /**
         * The writer's: the written count moved to `written`, what lies
         * before it published, and the doorbell rung. `RingClosed` where the
         * ring was closed by the time it was out: it may not be read. Open
         * then, a reader that closes looks at the count after, and reads it.
         *
         * @param {number} written
         */
        wrote(written){
            // The records are published by the count, and the count by the
            // store being atomic: a reader that sees the new count sees the
            // bytes.
            Atomics.store(control, WRITTEN, written | 0);
            if (Atomics.load(control, CLOSED) !== 0)
            {
                throw closedOf(control);
            }
            bell.ring();
        },
        /**
         * The reader's: the read count moved to `read`, room freed, and a writer
         * waiting for it told - on its word, and on its room bell where it wants.
         * No wait: an audio thread frees room through it.
         *
         * @param {number} read
         */
        freed(read){
            Atomics.store(control, READ, read | 0);
            Atomics.add(control, ROOM, 1);
            wake(control, ROOM, ROOM_SLEEPS);
            if (roomRung !== null && Atomics.load(control, ROOM_WANTED) !== 0)
            {
                roomRung.ring();
            }
        },
        /**
         * The writer's, where it may block: `reserve(length)` (an offset, or -1
         * for no room now) asked again each time the reader frees room, up to
         * `deadline` (`deadlineOf`). -1 when there was still no room once its
         * time ran out. The side's own `reserve` and a length, not a closure: a
         * blocking write is a hot call and must make no garbage. A deadline, not
         * a time: a run of bytes written in parts waits more than once in one.
         *
         * With `serve`, it serves that while it waits (`servedWaiting`).
         *
         * @param {(length: number) => number} reserve @param {number} length
         * @param {number} deadline @param {(() => void) | undefined} [serve]
         * @returns {number}
         */
        waiting(reserve, length, deadline, serve){
            if (serve !== undefined)
            {
                return servedWaiting(reserve, length, deadline, serve);
            }
            for (;;)
            {
                const room = Atomics.load(control, ROOM);
                const at = reserve(length);
                if (at >= 0)
                {
                    return at;
                }
                const slice = sliceOf(deadline);
                const ended = waitFor(control, ROOM, room, ROOM_SLEEPS, slice, roomSpin, CLOSED);
                if (ended === 'closed' || ended === 'timed-out' && slice < deadline && otherGone())
                {
                    throw closedOf(control);
                }
                if (ended === 'timed-out' && slice === deadline)
                {
                    // A last look: room made while the wait slept is room.
                    return reserve(length);
                }
            }
        },
        /**
         * `waiting` without blocking the thread: for a writer with an event loop
         * to keep, a page's own above all.
         *
         * @param {(length: number) => number} reserve @param {number} length
         * @param {number} deadline @returns {Promise<number>}
         */
        async waitingAsync(reserve, length, deadline){
            for (;;)
            {
                const room = Atomics.load(control, ROOM);
                const at = reserve(length);
                if (at >= 0)
                {
                    return at;
                }
                const slice = sliceOf(deadline);
                const ended = await waitForAsync(control, ROOM, room, ROOM_SLEEPS, slice, CLOSED);
                if (ended === 'closed' || ended === 'timed-out' && slice < deadline && otherGone())
                {
                    throw closedOf(control);
                }
                if (ended === 'timed-out' && slice === deadline)
                {
                    return reserve(length);
                }
            }
        },
        /** The count the reader moves when it frees room: what `roomAsync` waits past. */
        roomCount: ()=>Atomics.load(control, ROOM),
        /**
         * The writer's: whether it wants room, waiting on the ring's room
         * bell. Said before its last try to write, so that room freed after
         * that try rings the bell.
         *
         * @param {boolean} wanted
         */
        wantRoom: (/** @type {boolean} */ wanted)=>{
            Atomics.store(control, ROOM_WANTED, wanted ? 1 : 0);
        },
        /**
         * Settles once the reader has freed room since the count was `seen`
         * (`roomCount`), or the ring closed - for a reader said gone too, where this
         * opening watches it: for a writer with something waiting for room and an
         * event loop to keep, which reserves nothing by waiting.
         *
         * @param {number} seen @returns {Promise<string>}
         */
        async roomAsync(seen){
            for (;;)
            {
                const slice = sliceOf(Infinity);
                const ended = await waitForAsync(control, ROOM, seen, ROOM_SLEEPS, slice, CLOSED);
                if (ended !== 'timed-out')
                {
                    return ended;
                }
                if (otherGone())
                {
                    return 'closed';
                }
            }
        },
        close,
        otherGone,
        writer: ()=>Atomics.load(control, WRITER_END),
        /** Whether either side closed the ring. */
        closed: ()=>Atomics.load(control, CLOSED) !== 0,
        /** Bytes held: for diagnostics. */
        held: ()=>(load(WRITTEN) - load(READ)) >>> 0,
    };
}

/**
 * One side of a ring of records. Either side may be opened from the same memory
 * in any thread; each method belongs to one of them, as its comment says.
 *
 * @param {RingMemory} memory
 * @param {RingOpening} [opening]  the side this opening is, held by its thread's identity:
 *     a writer's waits for room end once the reader's identity was said gone
 */
export function openRing(memory, opening){
    const sides = openSides(memory, RING_LAYOUT, RING_LAYOUT_8, opening);
    const { control, bytes, capacity, mask, bell, roomSpin, freed } = sides;
    const words = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    /**
     * Where every record's length word, every body and every part's body lie: at
     * multiples of this, set when the ring was made. A record's head is as long,
     * its length word first, so its body is aligned as its head is.
     */
    const align = control[LAYOUT] === RING_LAYOUT_8 ? 8 : 4;
    /** A count of this ring's, in fours of bytes, below `COUNTS`. @param {number} index */
    const load = index=>Atomics.load(control, index);
    /**
     * The count `bytesMore`, whole fours, past `count`.
     *
     * @param {number} count @param {number} bytesMore
     */
    const past = (count, bytesMore)=>(count + (bytesMore >>> 2)) & (COUNTS - 1);
    /** The bytes from count `from` up to count `to`. @param {number} from @param {number} to */
    const between = (from, to)=>((to - from) & (COUNTS - 1)) * 4;
    /** Where in the buffer count `count` lies. @param {number} count */
    const lies = count=>count << 2 & mask;
    /** @param {number} n */
    const aligned = n=>alignUp(n, align);
    /** The longest record: one that fits however the ring is positioned. */
    const maxRecord = capacity / 2 - align;

    /** The reader holds a record `peek` returned and has not released. */
    let peeked = false;
    /** The length of the record `next` found. */
    let nextLength = 0;
    /** Where the record `peekAt` holds lies: one object, written again by each. */
    const peekedAt = { bytes, at: 0, length: 0 };
    /**
     * `peek` with no view made: the next record as where it lies, or null.
     * The same object each call, written again by the next `peekAt`:
     * `bytes`, the array the record is in (the ring's, or the reader's
     * place a record that came in parts was gathered into, `gatherInto`),
     * its offset `at` and its `length`. Held, as `peek`'s view is, until `release`.
     *
     * @returns {Readonly<{ bytes: Uint8Array, at: number, length: number }> | null}
     */
    const peekAt = ()=>{
        const at = next();
        if (at < 0)
        {
            return null;
        }
        peekedAt.bytes = fromGathered ? /** @type {Uint8Array} */ (gatherPlace) : bytes;
        peekedAt.at = at;
        peekedAt.length = nextLength;
        return peekedAt;
    };
    /**
     * The reader's place a record that came in parts and is read whole is
     * gathered in (`gatherInto`): its parts copied there, in order, as they
     * come - each part released as it is copied, so a record longer than the
     * ring is read at all. The reader's, in its memory: the ring makes no
     * buffer of its own, which would be memory beside the one store. None
     * named, such a record is refused, and stays where it is. `gatheredLength`
     * bytes of it there so far; `fromGathered` while the record `next` found
     * is this one.
     *
     * @type {Uint8Array | null}
     */
    let gatherPlace = null;
    let gatheredLength = 0;
    let fromGathered = false;
    /** A record begun in parts the reader is in the middle of (`READ_WHOLE`, `READ_PARTS`), or 0. */
    let partsIn = 0;
    /**
     * Records begun in parts that never ended, for the reader to say what it
     * lost; records gathered whole and their bytes, what reading them whole cost.
     */
    let cutCount = 0;
    let gatheredCount = 0;
    let gatheredBytes = 0;
    /**
     * The part `nextPart` found: what it is (`'part'`, `'last'`, `'cut'`),
     * its length, the read count at its length word (past a tail a wrap left)
     * and the way it is read.
     *
     * @type {'part' | 'last' | 'cut'}
     */
    let partEnd = 'last';
    let partIn = 0;
    let partRead = 0;
    let partWay = 0;
    /** What the part takes of the ring, its head and its record's length too, and that length, or -1. */
    let partStep = 0;
    let partTotal = -1;
    /** The record the reader is in the middle of, cut: `nextPart`'s `'cut'`. */
    const cutPart = ()=>{
        partsIn = 0;
        cutCount++;
        partEnd = 'cut';
        partIn = 0;
        return 0;
    };
    /**
     * The next part, read `way` (`READ_WHOLE`, `READ_PARTS`): its offset in
     * `bytes`, what it is in `partEnd` - a record that went whole is its own
     * last part - or -1 where there is none. A tail a wrap left is skipped,
     * and is room, as much as a record released: a writer waiting for it is
     * told the same way. A record the reader is in the middle of is cut
     * (`'cut'`, no bytes, nothing consumed) where a record's first part comes
     * instead of its next - its writer gave it up or went - or where the ring
     * is empty and closed: the close is looked at before the count, as a
     * reader's loop does, so a last part published before the close is never
     * taken for a cut. The rest of a record begun before this reader is
     * nobody's: freed, and counted cut.
     *
     * @param {number} way
     */
    const nextPart = way=>{
        if (partsIn !== 0 && partsIn !== way)
        {
            throw new Error(way === READ_WHOLE ? 'ring: a record begun by parts (drainParts) read'
                + ' whole' : 'ring: a record begun whole (drain, peek) read by parts');
        }
        for (;;)
        {
            const closed = partsIn !== 0 && Atomics.load(control, CLOSED) !== 0;
            let read = load(READ);
            if (read === load(WRITTEN))
            {
                return closed ? cutPart() : -1;
            }
            let at = lies(read);
            if (words.getUint32(at, true) === WRAP)
            {
                read = past(read, capacity - at);
                freed(read);
                at = 0;
            }
            const head = words.getUint32(at, true);
            const length = head & LENGTH_BITS;
            const said = (head & TOTAL) !== 0 ? align : 0;
            if ((head & GOES_ON) === 0)
            {
                if (partsIn !== 0)
                {
                    return cutPart();
                }
            }
            else if (partsIn === 0)
            {
                freed(past(read, align + said + aligned(length)));
                cutCount += (head & MORE) === 0 ? 1 : 0;
                continue;
            }
            partEnd = (head & MORE) !== 0 ? 'part' : 'last';
            partIn = length;
            partRead = read;
            partWay = way;
            partStep = align + said + aligned(length);
            partTotal = said > 0 ? words.getUint32(at + align, true) : -1;
            return at + align + said;
        }
    };
    /**
     * The part `nextPart` found, read: given back to the writer, and the
     * record it is of marked as being read until its last part.
     */
    const tookPart = ()=>{
        freed(past(partRead, partStep));
        partsIn = partEnd === 'part' ? partWay : 0;
    };
    /**
     * `next` past a record that went whole: a record in parts, gathered or
     * being gathered, a cut, a wrap. Apart from `next`, so the path of a
     * record that went whole stays small enough to be inlined where it is
     * read.
     */
    const nextInParts = ()=>{
        if (fromGathered)
        {
            peeked = true;
            nextLength = gatheredLength;
            return 0;
        }
        for (;;)
        {
            const at = nextPart(READ_WHOLE);
            if (at < 0)
            {
                peeked = false;
                return -1;
            }
            if (partEnd === 'cut')
            {
                gatheredLength = 0;
                continue;
            }
            if (partEnd === 'last' && partsIn === 0)
            {
                // A record that went whole: read where it lies.
                peeked = true;
                nextLength = partIn;
                return at;
            }
            // Refused with the part not taken: the record stays where it is, what was
            // gathered of it in the place, for a reader that names one and reads again.
            const exact = partsIn === 0 && partTotal >= 0;
            const need = exact ? partTotal : gatheredLength + partIn;
            if (gatherPlace === null || need > gatherPlace.length)
            {
                throw new GatherRefused(need, exact, gatherPlace?.length ?? null);
            }
            // Within the run by its own views, none made for the part: a view for each was a
            // hundred bytes. A place outside of the run, or a ring, is copied by one.
            copyWithinRun(gatherPlace, gatheredLength, bytes, at, partIn)
                || gatherPlace.set(bytes.subarray(at, at + partIn), gatheredLength);
            gatheredLength += partIn;
            tookPart();
            if (partEnd === 'last')
            {
                fromGathered = true;
                gatheredCount++;
                gatheredBytes += gatheredLength;
                peeked = true;
                nextLength = gatheredLength;
                return 0;
            }
        }
    };
    /**
     * The next whole record, held as `peek` holds it: its offset (in `bytes`,
     * or in the place it was gathered in where it came in parts) and its length in `nextLength`,
     * or -1 where there is none yet.
     */
    const next = ()=>{
        // A record that went whole, read with no record in parts begun: the
        // path of every record of a ring that never spills, which pays
        // nothing of parts but one test of the flags.
        if (partsIn === 0 && !fromGathered)
        {
            const read = load(READ);
            if (read === load(WRITTEN))
            {
                peeked = false;
                return -1;
            }
            const at = lies(read);
            const head = words.getUint32(at, true);
            if ((head & PART_FLAGS) === 0)
            {
                partRead = read;
                partStep = align + aligned(head);
                peeked = true;
                nextLength = head;
                return at + align;
            }
        }
        return nextInParts();
    };
    /** The reader is inside `drain`'s `take`. */
    let draining = false;

    /**
     * The reservation `reserve` holds until `commit` or `abandon`: the bytes
     * it may publish (-1: none held), the count of bytes written it was made
     * at, and the tail of the buffer it skips to stay whole.
     */
    let reserved = -1;
    let reservedFrom = 0;
    let reservedSkip = 0;
    /** The count of bytes written at which `placeFor` found its place. */
    let placedFrom = 0;
    /**
     * Where a record of `length` bytes goes now: the tail of the buffer it
     * skips (0 where none), the count it begins at in `placedFrom`; -1 where
     * there is no room now. What runs past the end is put at the start, and
     * the tail it skips is spent: a record is always whole, so it is read in
     * place.
     *
     * @param {number} length
     */
    const placeFor = length=>{
        const written = load(WRITTEN);
        const free = capacity - between(load(READ), written);
        const tail = capacity - lies(written);
        const need = align + aligned(length);
        const skip = tail < need ? tail : 0;
        if (skip + need > free)
        {
            return -1;
        }
        placedFrom = written;
        return skip;
    };
    /**
     * Publishes the room placed at `from`, past a tail of `skip`, as a record
     * (or a part) of `length` bytes behind a head of `room` bytes (its length
     * word, and a length a first part says), the word `head`, and rings the
     * doorbell (`sides.wrote`). `RingClosed` where the ring was closed by
     * the time it was out: it may not be read. One that returns is read by a
     * reader that drains after it saw the close.
     *
     * @param {number} from @param {number} skip @param {number} head @param {number} length
     * @param {number} room
     */
    const publish = (from, skip, head, length, room)=>{
        if (Atomics.load(control, CLOSED) !== 0)
        {
            throw closedOf(control);
        }
        const at = lies(from);
        // The tail skipped is marked only now: until the count moves, the
        // reader looks at none of these bytes.
        if (skip > 0)
        {
            words.setUint32(at, WRAP, true);
        }
        words.setUint32((at + skip) & mask, head, true);
        sides.wrote(past(from, skip + room + aligned(length)));
    };

    /**
     * The record `record` builds, from its first reservation to its end or
     * abandon: its bytes in parts already published, which are the reader's;
     * the part it holds (`partOpen`), placed as `placeFor` places a record,
     * its body at `partBody` and `partLength` bytes long; how long the part
     * may grow before the reader's count is looked at again (`partLimit`), so
     * a field written where the room is known costs no atomic load; and what
     * the last reservation left to write (`granted`).
     */
    let recordOpen = false;
    let partsOut = 0;
    let partOpen = false;
    let partFrom = 0;
    let partSkip = 0;
    let partBody = 0;
    let partLength = 0;
    let partLimit = 0;
    let granted = 0;
    /**
     * The part's head: its length word's room, and the record's length's after
     * it in a first part that says it. The length the writer said the record
     * is (`expect`), or -1; the parts the last record ended went in.
     */
    let partHead = align;
    let expected = -1;
    /** The record about to begin, or begun, is held (`hold`): nothing of it published before its end within `maxRecord`. */
    let held = false;
    let partsCount = 0;
    let lastParts = 0;
    /** The longest field: one that fits a first part beside its record's length. */
    const maxField = maxRecord - align;
    /** The most a part held may hold: as a record, less a length it says. */
    const partMost = ()=>maxRecord + align - partHead;
    /**
     * How long the part held may grow now: up to the longest part, the end of
     * the buffer (a part is whole, as a record is), the room the reader left
     * and the length the writer said. Every count here is a multiple of
     * `align`, so the room is too.
     */
    const limitOf = ()=>Math.min(partMost(), capacity - partBody,
        capacity - between(load(READ), partFrom) - partSkip - partHead,
        expected >= 0 ? expected - partsOut : capacity);
    /**
     * A place in the record already published, asked for: the writer's error, said.
     *
     * @param {number} at @returns {never}
     */
    const published = at=>{
        throw new RangeError(`ring: byte ${at} of the record went: its first ${partsOut} bytes`
            + ` were published as it outgrew the longest record (${maxRecord})`);
    };
    /** The record given up: nothing more of it goes, what went of it is cut for the reader. */
    const dropRecord = ()=>{
        held = false;
        recordOpen = false;
        partOpen = false;
        partsOut = 0;
        partLength = 0;
        granted = 0;
        expected = -1;
        partsCount = 0;
    };
    /**
     * The part held published, `flags` (`MORE`) said in its length word.
     *
     * @param {number} flags
     */
    const publishPart = flags=>{
        const head = partLength | flags | (partsOut > 0 ? GOES_ON : 0)
            | (partHead > align ? TOTAL : 0);
        partsOut += partLength;
        partsCount++;
        partOpen = false;
        granted = 0;
        const length = partLength;
        partLength = 0;
        try
        {
            publish(partFrom, partSkip, head, length, partHead);
        }
        catch (e){
            dropRecord();
            throw e;
        }
    };
    /**
     * A part placed for `least` bytes behind a head of `head`, the record's
     * length written there where it is said: whether there was room.
     *
     * @param {number} least @param {number} head
     */
    const placePart = (least, head)=>{
        const skip = placeFor(least + head - align);
        if (skip < 0)
        {
            return false;
        }
        partFrom = placedFrom;
        partSkip = skip;
        partHead = head;
        partBody = ((lies(placedFrom) + skip) & mask) + head;
        if (head > align)
        {
            words.setUint32(partBody - align, expected, true);
        }
        partLimit = limitOf();
        return true;
    };
    /**
     * The part held, which the buffer's end stops short of `least` bytes more, placed
     * again at the buffer's start and its bytes - its record's length where it says it
     * - copied there: whether there was room for it all and `least` more. The tail it
     * leaves is skipped at its publish (`publish` marks it), as for any record placed
     * past it, and nothing of the reader's moves before: a record within the longest is
     * read whole in place, and every place in it is the writer's until its end. Where
     * the reader has not freed the room yet, the part stays where it is and the next
     * reservation tries again. Its offsets in `bytes` change: a writer asks `offsetOf`
     * again past a reservation.
     *
     * @param {number} least
     */
    const movePart = least=>{
        const from = partBody - partHead + align;
        const skip = placeFor(partLength + least + partHead - align);
        if (skip < 0)
        {
            return false;
        }
        partSkip = skip;
        partBody = ((lies(placedFrom) + skip) & mask) + partHead;
        bytes.copyWithin(partBody - partHead + align, from, from + partHead - align + partLength);
        partLimit = limitOf();
        return true;
    };
    /**
     * Room at the record's end for at least `least` contiguous bytes, `most`
     * of them granted where there are: its offset in `bytes`, or -1 where there
     * is none now. Where the part held cannot grow by `least` - the longest
     * record, or the end of the buffer - it is published as a part, and the
     * record goes on in a part placed anew. Where it could grow but the reader
     * has not made the room yet, it is kept and -1 answered: the reader frees
     * what was published before it, so the room comes.
     *
     * @param {number} least @param {number} most
     */
    const recordRoom = (least, most)=>{
        if (expected >= 0 && partsOut + partLength + least > expected)
        {
            throw new RangeError(`ring: ${least} bytes past the ${expected} the record was said`
                + ' to be');
        }
        if (partOpen)
        {
            let room = partLimit - partLength;
            if (room >= least)
            {
                granted = Math.min(most, room);
                return partBody + partLength;
            }
            if (Atomics.load(control, CLOSED) !== 0)
            {
                dropRecord();
                throw closedOf(control);
            }
            partLimit = limitOf();
            room = partLimit - partLength;
            if (room >= least)
            {
                granted = Math.min(most, room);
                return partBody + partLength;
            }
            if (partLength + least <= Math.min(partMost(), capacity - partBody))
            {
                return -1;
            }
            // A record held, within the longest record, publishes nothing before its end:
            // at the buffer's end what it holds moves to the start, or waits for the room.
            if (held && partLength + least <= partMost())
            {
                if (!movePart(least))
                {
                    return -1;
                }
                granted = Math.min(most, partLimit - partLength);
                return partBody + partLength;
            }
            // An empty part was never seen: given back, not published.
            if (partLength > 0)
            {
                publishPart(MORE);
            }
            partOpen = false;
        }
        else
        {
            if (!recordOpen && reserved >= 0)
            {
                throw new Error('ring: a record begun while room is reserved');
            }
            if (Atomics.load(control, CLOSED) !== 0)
            {
                dropRecord();
                throw closedOf(control);
            }
        }
        // A record with nothing of it held begins with its first part: one
        // that never found room holds nothing to give up. A record held whose
        // length was said, within the longest, is placed whole: it never moves.
        if (!placePart(held && partsOut === 0 && expected >= 0 && expected <= maxRecord
            ? Math.max(least, expected) : least, align))
        {
            return -1;
        }
        // A record said longer than its first part can hold says its length
        // there, for its reader to know before it takes any part whether its place holds it.
        if (partsOut === 0 && partLimit < expected && !placePart(least, 2 * align))
        {
            return -1;
        }
        recordOpen = true;
        partOpen = true;
        granted = Math.min(most, partLimit);
        return partBody;
    };
    /**
     * @param {number} length @param {number} [most]  room granted where there is, past
     *     `length`: a writer of many fields asks for room once and writes them in it
     */
    const reserveRecord = (length, most = length)=>{
        // A field where the room is known: a hot call, so nothing looked at but
        // the part.
        if (partOpen && most === length && (length >>> 0) === length
            && length <= partLimit - partLength)
        {
            granted = length;
            return partBody + partLength;
        }
        whole('ring', 'a field of a record', length, 0, maxField);
        if (!(most >= length))
        {
            throw new RangeError(`ring: room of at most ${most} bytes for a field of ${length}`);
        }
        return recordRoom(length, most);
    };
    /** What a waiting reservation grants past its length, for `reserveAsked`. */
    let asked = 0;
    /** `reserveRecord` of `asked`, one argument, as a wait for room asks again. @param {number} length */
    const reserveAsked = length=>reserveRecord(length, asked);
    /** Room for at least one byte of a run, `most` granted where there are. @param {number} most */
    const runRoom = most=>recordRoom(1, most);
    /**
     * Copies what fits now of `run`, from byte `done`, at the record's end,
     * across parts as they fill: how far it got.
     *
     * @param {ArrayLike<number>} run @param {number} done
     */
    const runFrom = (run, done)=>{
        while (done < run.length)
        {
            const at = runRoom(run.length - done);
            if (at < 0)
            {
                break;
            }
            if (granted === run.length)
            {
                // All of it, as most runs go: no view of a part.
                bytes.set(run, at);
            }
            else if (ArrayBuffer.isView(run))
            {
                const from = /** @type {Uint8Array} */ (run);
                if (!copyWithinRun(bytes, at, from, done, granted))
                {
                    bytes.set(from.subarray(done, done + granted), at);
                }
            }
            else
            {
                for (let k = 0; k < granted; k++)
                {
                    bytes[at + k] = run[done + k];
                }
            }
            done += granted;
            partLength += granted;
            granted = 0;
        }
        return done;
    };

    /**
     * The writer's record built straight in the ring, its length known only at
     * its end: fields reserved and written where they lie (`reserve`, `wrote`),
     * runs of bytes of any length (`write`). Where it outgrows the room or the
     * longest record it spills into further parts - each published as the
     * next begins, so a record longer than the ring goes while its reader reads
     * - and the reader reads it whole or part by part (`drain`,
     * `drainParts`). A record held (`hold`) publishes nothing before its end
     * within the longest record: at the buffer's end what it holds moves to
     * the start (`movePart`). Nothing of it is staged
     * elsewhere: a writer that finds no room waits (blocking, or on its event
     * loop), or is answered -1 (0 bytes) and comes back with the record as it
     * was left. One record at a time, and
     * not beside a ring reservation (`reserve`).
     */
    const recordWriter = {
        /**
         * Room for a field of `length` contiguous bytes (up to `maxField`) at
         * the record's end: its offset in `bytes`, or -1 where there is none
         * now - the record kept as it is, to be asked again. The first
         * reservation that finds room begins a record; one that does not fit
         * the part held publishes that part and goes on in the next - in a
         * record held (`hold`), within the longest record, moves it to the
         * buffer's start instead. `RingClosed` once the
         * ring is closed, the record given up. With `most`, up to `most` bytes
         * are granted where the part has them (`granted()`): a writer of many
         * small fields reserves once and writes them in its own loop, as a
         * call per field costs it several times the field's store.
         *
         * @param {number} length @param {number} [most]
         */
        reserve: reserveRecord,
        /**
         * `reserve`, waiting up to `timeoutMs` in all for the reader to make
         * room: -1 where there was still none once its time ran out. With
         * `options.serve`, that is served while it waits (`WaitOptions`).
         *
         * @param {number} length @param {number} [timeoutMs] @param {number} [most]
         * @param {WaitOptions} [options]
         */
        reserveWaiting(length, timeoutMs, most = length, options){
            asked = most;
            return sides.waiting(reserveAsked, length, deadlineOf(timeoutMs),
                serveOf(options));
        },
        /**
         * `reserveWaiting` without blocking the thread.
         *
         * @param {number} length @param {number} [timeoutMs] @param {number} [most]
         * @returns {Promise<number>}
         */
        async reserveWaitingAsync(length, timeoutMs, most = length){
            const deadline = deadlineOf(timeoutMs);
            return sides.waitingAsync(wanted=>reserveRecord(wanted, most), length, deadline);
        },
        /** Bytes the last reservation left to write: at least its length, up to its `most`. */
        granted: ()=>granted,
        /**
         * The record's end moved past `length` bytes written where the last
         * reservation said: no more than it left.
         *
         * @param {number} length
         */
        wrote(length){
            if (!partOpen)
            {
                throw new Error('ring: wrote with no room reserved');
            }
            if (!((length >>> 0) === length && length <= granted))
            {
                whole('ring', 'bytes written of those reserved', length, 0, granted);
            }
            partLength += length;
            granted -= length;
        },
        /**
         * Copies what fits now of `run` (bytes, as `write` of a record takes)
         * at the record's end, across parts as they fill: how many bytes went,
         * fewer than all where the ring is full. The rest is written by a later
         * call from where this one stopped.
         *
         * @param {ArrayLike<number>} run @returns {number}
         */
        write(run){
            return runFrom(bytesOf(run, 'ring'), 0);
        },
        /**
         * `write` of all of `run`, waiting up to `timeoutMs` in all for room:
         * false where its time ran out, what went of it still the record's.
         * With `options.serve`, that is served while it waits.
         *
         * @param {ArrayLike<number>} run @param {number} [timeoutMs]
         * @param {WaitOptions} [options]
         */
        writeWaiting(run, timeoutMs, options){
            const taken = bytesOf(run, 'ring');
            const deadline = deadlineOf(timeoutMs);
            const serve = serveOf(options);
            for (let done = runFrom(taken, 0); done < taken.length; done = runFrom(taken, done))
            {
                if (sides.waiting(runRoom, taken.length - done, deadline, serve) < 0)
                {
                    return false;
                }
            }
            return true;
        },
        /**
         * `writeWaiting` without blocking the thread.
         *
         * @param {ArrayLike<number>} run @param {number} [timeoutMs] @returns {Promise<boolean>}
         */
        async writeWaitingAsync(run, timeoutMs){
            const taken = bytesOf(run, 'ring');
            const deadline = deadlineOf(timeoutMs);
            for (let done = runFrom(taken, 0); done < taken.length; done = runFrom(taken, done))
            {
                if (await sides.waitingAsync(runRoom, taken.length - done, deadline) < 0)
                {
                    return false;
                }
            }
            return true;
        },
        /** Bytes of the record written so far, in every part. */
        length: ()=>partsOut + partLength,
        /**
         * Where byte `at` of the record lies in `bytes`, while it is still the
         * writer's - in the part held - to be written again (a count filled in
         * once known); -1 where it went, or past the record's end. In a record
         * held (`hold`) it holds until the next reservation or write, which may
         * move the part (`movePart`), and a byte published - which a record held
         * goes past only once it outgrew `maxRecord` - is a `RangeError`.
         *
         * @param {number} at
         */
        offsetOf(at){
            whole('ring', 'a place in the record', at);
            if (at < partsOut)
            {
                if (!held)
                {
                    return -1;
                }
                published(at);
            }
            return partOpen && at <= partsOut + partLength ? partBody + at - partsOut : -1;
        },
        /**
         * The record's end taken back to byte `at`, in the part held: what was
         * written past it is written again or not at all. A `RangeError` for a
         * byte published, which says why in a record held.
         *
         * @param {number} at
         */
        truncate(at){
            if (held && at < partsOut)
            {
                published(at);
            }
            whole('ring', 'an end to take the record back to', at, partOpen ? partsOut
                : Infinity, partsOut + partLength);
            partLength = at - partsOut;
            granted = 0;
        },
        /**
         * Publishes the record's last part, the doorbell rung: its length in
         * all. Throws where no record is begun, or where its last reservation
         * found no room (no part is held: `reserve(0)` holds one);
         * `RingClosed` where the ring was closed by then, the record given up.
         *
         * @returns {number}
         */
        end(){
            if (!recordOpen)
            {
                throw new Error('ring: end with no record begun');
            }
            if (!partOpen)
            {
                throw new Error('ring: end of a record whose last reservation found no room');
            }
            const length = partsOut + partLength;
            if (expected >= 0 && length !== expected)
            {
                // Its reader made a buffer of the length said: a record of
                // another length is given up, cut for it, not ended.
                const said = expected;
                dropRecord();
                throw new RangeError(`ring: a record of ${length} bytes, said to be ${said}`);
            }
            publishPart(0);
            lastParts = partsCount;
            held = false;
            recordOpen = false;
            partsOut = 0;
            partsCount = 0;
            expected = -1;
            return length;
        },
        /**
         * Says the length of the record about to begin, before its first
         * reservation: a record that spills says it in its first part, and its
         * reader, gathering it, refuses it before it takes any of it where its
         * place is too short (`gatherInto`). The record must
         * end at that length: past it a reservation throws, short of it `end`
         * does, the record given up.
         *
         * @param {number} total
         */
        expect(total){
            if (recordOpen || reserved >= 0)
            {
                throw new Error('ring: a length said for a record begun, or beside room reserved');
            }
            expected = whole('ring', 'a record\'s length', total, 0, 0xffffffff);
        },
        /**
         * Holds the record about to begin, before its first reservation: within
         * `maxRecord` nothing of it is published before `end`. At the buffer's
         * end what it holds moves to the start (a copy inside the ring), or a
         * reservation answers -1 and publishes nothing, the record kept for a
         * later one; every place in it stays the writer's, to take back or fill
         * in, and an offset holds until the next reservation or write. One whose
         * length was said (`expect`) within `maxRecord` is placed whole and never
         * moves. Past `maxRecord` it goes in parts, as any record. The reader
         * reads it whole in place; it pays in the pipelining a record in parts
         * has, where its reader reads a part while the next is written.
         */
        hold(){
            if (recordOpen || reserved >= 0)
            {
                throw new Error('ring: a hold of a record begun, or beside room reserved');
            }
            held = true;
        },
        /** The parts the last record ended went in. */
        parts: ()=>lastParts,
        /** The longest field (`reserve`): `maxRecord` less a word's alignment. */
        maxField,
        /**
         * The record given up. Nothing more of it goes; where a part went, the
         * reader learns it is cut from the next record, or the close.
         */
        abandon: dropRecord,
    };

    /**
     * Only the thread reporting a lost identity runs its repairs. A reader
     * elsewhere may be asleep on an unchanged bell. Bound that sleep just
     * as the writer bounds a wait for room. No extra wakes for plain rings.
     *
     * @param {number} deadline
     */
    const bellSlice = deadline=>{
        const left = Math.max(0, deadline - performance.now());
        return opening?.side === 'reader' ? Math.min(left, GONE_LOOK_MS) : left;
    };

    /**
     * The writer whose going is watched for this reader's waits on the event loop, and what
     * ends the watch: one beside all of them while the writer is the same, not one made and
     * raced a wait.
     */
    let watchedWriter = 0;
    let unwatch = ()=>{};
    /**
     * @typedef {import('./bell.js').WaitQuit & { then: ((end: import('./bell.js').WaitEnd) => void)
     *     | null }} BellWait  `then`: what goes on after it (`waitBellThen`)
     */
    /** The waits made, each used again once it ended. @type {BellWait[]} */
    const waits = [];
    const spareWaits = /** @type {typeof createSpares<BellWait>} */ (createSpares)();
    /**
     * `wait` over: how, as its reader is told.
     *
     * @param {BellWait} wait @param {import('./bell.js').WaitEnd} end
     */
    const waitEnded = (wait, end)=>{
        spareWaits.push(wait);
        if (sides.otherGone() || sides.closed())
        {
            stopWatching();
            return 'closed';
        }
        // Ended by the watch, the ring another writer's by now: the reader looks again.
        return end === 'closed' ? 'woke' : end;
    };
    const stopWatching = ()=>{
        watchedWriter = 0;
        unwatch();
        unwatch = ()=>{};
    };
    /** Whether the ring is closed or its other side gone; the watch, which no wait needs then, ended. */
    const endedWatch = ()=>{
        const over = sides.closed() || sides.otherGone();
        over && watchedWriter !== 0 && stopWatching();
        return over;
    };
    const writerFreed = ()=>{
        watchedWriter = 0;
        for (const wait of waits)
        {
            bell.quit(wait);
        }
    };
    /** Whether `writer` is watched; not where it is gone already. @param {number} writer */
    const watchWriter = writer=>{
        if (watchedWriter !== writer)
        {
            stopWatching();
            watchedWriter = writer;
            unwatch = /** @type {RingOpening} */ (opening).identity.identities
                .watchFreed(writer, writerFreed);
        }
        return watchedWriter === writer;
    };
    const newWait = ()=>{
        /** @type {BellWait} */
        const wait = { asleep: false, ended: false, over: end=>{
            const { then } = wait;
            wait.then = null;
            wait.broke = undefined;
            const how = waitEnded(wait, end);
            then !== null && then(how);
            return how;
        }, then: null, broke: undefined };
        waits.push(wait);
        return wait;
    };
    /**
     * `waitBellAsync` where no writer is watched: none has the ring yet, it is gone, or the
     * opening named no side.
     *
     * @param {number} seen @param {number | undefined} timeoutMs
     * @returns {Promise<import('./bell.js').WaitEnd>}
     */
    const waitUnwatched = async(seen, timeoutMs)=>{
        const deadline = deadlineOf(timeoutMs);
        while (!sides.closed() && !sides.otherGone())
        {
            const end = await bell.waitAsync(seen, bellSlice(deadline));
            if (end !== 'timed-out' || performance.now() >= deadline)
            {
                return end;
            }
            if (opening?.side === 'reader' && sides.writer() > 0)
            {
                return self.waitBellAsync(seen, Math.max(0, deadline - performance.now()));
            }
        }
        return 'closed';
    };

    const self = {
        capacity,
        maxRecord,
        /** Where every record's body lies, every part's too: at multiples of 4, or 8. */
        align,
        bell,
        /**
         * Wait after sampling the bell and draining the ring. A close
         * (including a lost writer) still allows a final drain.
         *
         * @param {number} seen @param {number} [timeoutMs]
         * @returns {import('./bell.js').WaitEnd}
         */
        waitBell(seen, timeoutMs){
            const deadline = deadlineOf(timeoutMs);
            while (!sides.closed() && !sides.otherGone())
            {
                const end = bell.wait(seen, bellSlice(deadline));
                if (end !== 'timed-out' || performance.now() >= deadline)
                {
                    return end;
                }
            }
            return 'closed';
        },
        /**
         * The same wait on the event loop.
         *
         * @param {number} seen @param {number} [timeoutMs]
         * @returns {Promise<import('./bell.js').WaitEnd>}
         */
        waitBellAsync(seen, timeoutMs){
            const writer = opening?.side === 'reader' ? sides.writer() : 0;
            if (writer > 0 && !sides.closed() && !sides.otherGone() && watchWriter(writer))
            {
                const wait = spareWaits.pop() ?? newWait();
                wait.ended = false;
                return bell.waitAsync(seen, timeoutMs, wait);
            }
            endedWatch();
            return waitUnwatched(seen, timeoutMs);
        },
        /**
         * `waitBellAsync` for a loop that a kept function goes on with: how the wait ended where
         * it did without sleeping, or null, and `then` is called with it as it ends. No promise
         * is made for it but the platform's own. `fail` is told what the wait failed with; what
         * `then` throws nothing catches.
         *
         * @param {number} seen @param {number | undefined} timeoutMs
         * @param {(end: import('./bell.js').WaitEnd) => void} then
         * @param {(error: unknown) => void} fail
         * @returns {import('./bell.js').WaitEnd | null}
         */
        waitBellThen(seen, timeoutMs, then, fail){
            const writer = opening?.side === 'reader' ? sides.writer() : 0;
            if (writer > 0 && !sides.closed() && !sides.otherGone() && watchWriter(writer))
            {
                const wait = spareWaits.pop() ?? newWait();
                wait.ended = false;
                const end = bell.waitOver(seen, timeoutMs, wait);
                if (end !== null)
                {
                    return waitEnded(wait, end);
                }
                wait.then = then;
                wait.broke = fail;
                return null;
            }
            endedWatch();
            void waitUnwatched(seen, timeoutMs).then(then, fail);
            return null;
        },
        /** What the writer's waits for room learnt of their spin, for diagnostics. */
        roomSpin,
        /**
         * The whole buffer of records, for the writer to build a record in
         * where `reserve` says: `bytes[at]` up to `bytes[at + length]`.
         */
        bytes,
        record: recordWriter,

        /**
         * The writer's: room for one record of up to `length` bytes, at
         * `bytes[at]`, the offset it returns, or -1 and nothing held when
         * there is not room now; `RingClosed` once the ring is closed. The
         * writer fills the bytes and publishes them with `commit`, or gives
         * the room back with `abandon`; the reader sees nothing of it before.
         * One reservation at a time, and none while a record is built
         * (`record`): a second before the first is committed throws.
         *
         * @param {number} length
         * @returns {number}
         */
        reserve(length){
            if (Atomics.load(control, CLOSED) !== 0)
            {
                throw closedOf(control);
            }
            if (reserved >= 0)
            {
                throw new Error('ring: reserved again before the last reservation was committed');
            }
            if (recordOpen)
            {
                throw new Error('ring: reserved while a record is built (ring.record)');
            }
            whole('ring', 'a record of bytes', length);
            if (length > maxRecord)
            {
                throw new RangeError(
                    `ring: a record of ${length} bytes is longer than ${maxRecord}`);
            }
            const skip = placeFor(length);
            if (skip < 0)
            {
                return -1;
            }
            reserved = length;
            reservedFrom = placedFrom;
            reservedSkip = skip;
            return ((lies(placedFrom) + skip) & mask) + align;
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
            whole('ring', 'a commit of reserved bytes', length, 0, reserved);
            reserved = -1;
            publish(reservedFrom, reservedSkip, length, length, align);
        },

        /** The writer's: gives back the room `reserve` gave, nothing published. */
        abandon(){
            reserved = -1;
        },

        /**
         * The writer's, where it may block: `reserve`, waiting up to
         * `timeoutMs` in all for the reader to make room. -1 when there was
         * still no room once its time ran out. With `options.serve`,
         * that is served while it waits (`WaitOptions`).
         *
         * @param {number} length
         * @param {number} [timeoutMs]
         * @param {WaitOptions} [options]
         * @returns {number}
         */
        reserveWaiting(length, timeoutMs, options){
            return sides.waiting(self.reserve, length, deadlineOf(timeoutMs),
                serveOf(options));
        },

        /** The count the reader moves when it frees room: what `roomAsync` waits past. */
        room: sides.roomCount,
        wantRoom: sides.wantRoom,
        roomAsync: sides.roomAsync,

        /**
         * `reserveWaiting` without blocking the thread: for a writer with an
         * event loop to keep, a page's own above all.
         *
         * @param {number} length
         * @param {number} [timeoutMs]
         * @returns {Promise<number>}
         */
        async reserveWaitingAsync(length, timeoutMs){
            return sides.waitingAsync(self.reserve, length, deadlineOf(timeoutMs));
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
         * @param {WaitOptions} [options]
         * @returns {boolean} whether it was written
         */
        writeWaiting(record, timeoutMs, options){
            const taken = bytesOf(record, 'ring');
            const at = self.reserveWaiting(taken.length, timeoutMs, options);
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
            const at = peekAt();
            return at === null ? null : at.bytes.subarray(at.at, at.at + at.length);
        },

        peekAt,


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
            if (fromGathered)
            {
                fromGathered = false;
                gatheredLength = 0;
                return;
            }
            // A record handed whole from the ring is read with no record in
            // parts begun: nothing to mark, only its room to give back.
            freed(past(partRead, partStep));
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
            return self.drainAt((ring, at, length)=>take(ring.subarray(at, at + length)), most);
        },

        /**
         * `drain` with no view made: each record handed to `take` as where it
         * lies, the ring's bytes (`bytes`), its offset and its length, valid
         * until `take` returns. For a reader that reads a record's words in
         * place and makes nothing of it (a link).
         *
         * @param {(ring: Uint8Array, at: number, length: number) => void} take
         * @param {number} [most]
         */
        drainAt(take, most = Infinity){
            if (draining)
            {
                throw new Error('ring: drained from inside its own take');
            }
            draining = true;
            let count = 0;
            try
            {
                for (let at = count < most ? next() : -1; at >= 0;
                    at = count < most ? next() : -1)
                {
                    take(fromGathered ? /** @type {Uint8Array} */ (gatherPlace) : bytes, at,
                        nextLength);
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
         * The reader's: the records' parts there are, each handed to `take`
         * where it lies before the next is read, no copy made - for a reader
         * that reads a record a part at a time (a texture uploaded as it
         * comes, a stream of commands read field by field, as the writer
         * reserved each field whole in one part). `end` says what the part
         * is: `'part'` where more of its record follow, `'last'` for a
         * record's last part or one that went whole; `'cut'` (no bytes) where
         * the record whose parts came before will not be finished - its writer
         * gave it up or went, or the ring closed under it. `most` parts at
         * the most; how many. One reader reads a record one way: a record
         * begun by `drain` or `peek` and read on here throws. `take` may not
         * read this ring itself, as `drain`'s.
         *
         * @param {(ring: Uint8Array, at: number, length: number,
         *     end: 'part' | 'last' | 'cut') => void} take
         * @param {number} [most]
         */
        drainParts(take, most = Infinity){
            if (draining)
            {
                throw new Error('ring: drained from inside its own take');
            }
            if (peeked)
            {
                throw new Error('ring: a record begun whole (drain, peek) read by parts');
            }
            draining = true;
            let count = 0;
            try
            {
                for (let at = count < most ? nextPart(READ_PARTS) : -1; at >= 0;
                    at = count < most ? nextPart(READ_PARTS) : -1)
                {
                    take(bytes, at, partIn, partEnd);
                    // Given back only once taken: a take that throws leaves the
                    // part where it lies, to be taken again.
                    if (partEnd !== 'cut')
                    {
                        tookPart();
                    }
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
         * The reader's, since it opened: records begun in parts and cut, never
         * handed whole (`cuts`); records that came in parts gathered whole
         * into the reader's place (`gathered`) and their bytes (`gatheredBytes`).
         */
        figures: ()=>({ cuts: cutCount, gathered: gatheredCount, gatheredBytes }),
        /**
         * The reader's: the place where every record that came in parts and is
         * read whole (`peek`, `peekAt`, `drain`, `drainAt`) is gathered, `bytes`
         * long from byte `at` (a multiple of `align`) of `memory`, shared: the
         * reader's, in the run's memory - the ring makes none of its own. Such a
         * record with no place named, or longer than the place, is refused and
         * stays where it is: refused before any of it is taken where its writer
         * said its length (`expect`), else at the part that does not fit, what
         * went before it kept in the place. A larger place named then takes what
         * was gathered with it, and the next read goes on. Null names none, where
         * no record is half gathered. A reader that reads a record as it comes
         * gathers nothing (`drainParts`).
         *
         * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer, at?: number,
         *     bytes: number } | null} place
         */
        gatherInto(place){
            if (fromGathered)
            {
                throw new Error('ring: a place to gather in named while a record gathered is held');
            }
            if (place === null)
            {
                if (gatheredLength > 0)
                {
                    throw new Error(`ring: no place to gather in, with ${gatheredLength} bytes of`
                        + ' a record gathered: name a larger one');
                }
                gatherPlace = null;
                return;
            }
            const { memory: within, at = 0, bytes: length } = place;
            whole('ring', 'a place to gather in', at);
            whole('ring', 'the bytes of a place to gather in', length);
            if (at % align !== 0)
            {
                throw new RangeError(`ring: a place to gather in at ${at}, not a multiple of`
                    + ` ${align}`);
            }
            const buffer = sharedOnly(typeof WebAssembly === 'object'
                && within instanceof WebAssembly.Memory ? bufferReaching(within, at + length)
                : /** @type {SharedArrayBuffer} */ (within), 'ring: a place to gather in');
            if (at + length > buffer.byteLength)
            {
                throw new RangeError(`ring: ${length} bytes at ${at} to gather in lie past the`
                    + ` memory, of ${buffer.byteLength}`);
            }
            if (length < gatheredLength)
            {
                throw new RangeError(`ring: a place of ${length} bytes to gather in, with`
                    + ` ${gatheredLength} gathered already`);
            }
            const view = new Uint8Array(buffer, at, length);
            if (gatheredLength > 0)
            {
                view.set(/** @type {Uint8Array} */ (gatherPlace).subarray(0, gatheredLength));
            }
            gatherPlace = view;
        },

        close(){
            // A watch left would keep this ring, and the run's memory with it, as long as the
            // writer lives.
            watchedWriter !== 0 && stopWatching();
            sides.close();
        },
        closed(){
            const closed = sides.closed();
            closed && watchedWriter !== 0 && stopWatching();
            return closed;
        },
        otherGone: sides.otherGone,
        /** Bytes held, records and their framing: for diagnostics. */
        /** Bytes held: for diagnostics. */
        held: ()=>between(load(READ), load(WRITTEN)),
    };
    return self;
}

/**
 * One side of a ring of bytes: a stream with no records - what an audio thread
 * reads PCM from, or any parser of a stream. The writer puts bytes in and the
 * reader reads them where they lie, at any offset from its read position and
 * without consuming them (a read ahead), then consumes any count. The reader's
 * side never waits: it asks what is there (`available`) and takes it, so an
 * audio thread, which must not block, reads with it. Either side may be opened
 * from the same memory in any thread.
 *
 * Bytes wrap at the end of the buffer, so what is read or reserved may lie in
 * two pieces: `bytes[at]` up to the end, then from `bytes[0]`. Where a reader
 * needs one run it copies into a scratch of its own (`copy`), nothing made.
 *
 * @param {RingMemory} memory @param {RingOpening} [opening]  as `openRing`'s
 */
export function openByteRing(memory, opening){
    const sides = openSides(memory, BYTES_LAYOUT, BYTES_LAYOUT, opening);
    const { control, bytes, capacity, mask } = sides;
    /** A count's low bits (`PARTS`), which say where it lies. @param {number} word */
    const load = word=>Atomics.load(control, word);
    /** Bytes in the ring. */
    const held = ()=>(load(WRITTEN) - load(READ)) & 0x7fffffff;
    /**
     * The count in `word`, this side's own, `length` bytes on: its low bits, to be published, the
     * quarter it comes to told first.
     *
     * @param {number} word @param {number} length
     */
    const movedBy = (word, length)=>{
        const from = load(word);
        const to = small(from + length | 0);
        if (((from ^ to) & QUARTER) !== 0)
        {
            Atomics.store(control, word + PARTS, load(word + PARTS) + 1 & 3);
        }
        return to;
    };
    /** The bytes `reserve` holds until `commit` or `abandon` (-1: none). */
    let reserved = -1;
    /** Bytes there to read now, from the reader's side. */
    const available = held;
    /** Bytes free to write now, from the writer's side: less what it holds reserved. */
    const free = ()=>capacity - held() - Math.max(reserved, 0);
    /**
     * The buffer seen as elements of one type, made the first time a type is
     * asked for and kept: a copy in a reader's or writer's own element type
     * moves elements, not bytes, and makes nothing. Few types are ever asked
     * of one ring, so a short list, not a map.
     *
     * @type {Elements[]}
     */
    const views = [bytes];
    /**
     * @template {Elements} T
     * @param {{ new (buffer: ArrayBufferLike, offset: number, length: number): T,
     *   BYTES_PER_ELEMENT: number }} Type @returns {T}
     */
    const viewOf = Type=>{
        for (let i = 0; i < views.length; i++)
        {
            if (views[i].constructor === Type)
            {
                return /** @type {T} */ (views[i]);
            }
        }
        if (Type.BYTES_PER_ELEMENT > capacity)
        {
            throw new RangeError(`ring: a ${Type.name} wider than a ring of ${capacity} bytes`);
        }
        const view = new Type(bytes.buffer, bytes.byteOffset, capacity / Type.BYTES_PER_ELEMENT);
        views.push(view);
        return view;
    };
    /**
     * The shift of an element's width, where `offset` and `length` (bytes)
     * both fall on whole elements of `array`; a RangeError where they do not.
     *
     * @param {Elements} array @param {number} offset @param {number} length
     */
    const shiftOf = (array, offset, length)=>{
        const size = array.BYTES_PER_ELEMENT;
        if (((offset | length) & (size - 1)) !== 0)
        {
            throw new RangeError(`ring: ${length} bytes at ${offset} are no whole`
                + ` ${array.constructor.name} elements`);
        }
        return 31 - Math.clz32(size);
    };
    /**
     * Copies `length` bytes of `from` into the buffer from offset `at`, element
     * by element in `from`'s own type: in one copy where they do not wrap, two
     * runs where they do - a view of each piece would be an object made each
     * time.
     *
     * @param {Elements} from @param {number} at @param {number} length
     */
    const copyIn = (from, at, length)=>{
        const shift = shiftOf(from, at, length);
        const view = viewOf(/** @type {any} */ (from.constructor));
        const start = at >>> shift;
        const count = length >>> shift;
        if (at + length <= capacity && count === from.length)
        {
            view.set(/** @type {any} */ (from), start);
            return;
        }
        const first = Math.min(count, (capacity >>> shift) - start);
        // The same loop twice on purpose: a loop's element reads and writes learn
        // the types they meet, and one that has met floats stays slower for bytes
        // (polymorphic). Bytes, the stream's own unit, keep a loop of their own.
        if (from.constructor === Uint8Array)
        {
            for (let k = 0; k < first; k++)
            {
                view[start + k] = from[k];
            }
            for (let k = first; k < count; k++)
            {
                view[k - first] = from[k];
            }
            return;
        }
        for (let k = 0; k < first; k++)
        {
            view[start + k] = from[k];
        }
        for (let k = first; k < count; k++)
        {
            view[k - first] = from[k];
        }
    };
    const self = {
        capacity,
        bell: sides.bell,
        /** What the writer's waits for room learnt of their spin, for diagnostics. */
        roomSpin: sides.roomSpin,
        /** The whole buffer: where `reserve` and `peek` say, wrapping at its end. */
        bytes,

        /** The writer's: bytes free to write now. */
        free,
        /** Bytes ever written, a count that wraps at 2^32: where the next write begins. */
        written: ()=>wholeCount(control, WRITTEN),
        /** Bytes ever consumed, a count that wraps at 2^32. */
        consumed: ()=>wholeCount(control, READ),
        /**
         * The writer's: room for `length` bytes from `bytes[at]`, the offset it
         * returns, wrapping at the buffer's end (`capacity - at` bytes there, the
         * rest from 0); -1 and nothing held where there is not room now;
         * `RingClosed` once the ring is closed. The reader sees nothing of it
         * before `commit`. One reservation at a time.
         *
         * @param {number} length
         */
        reserve(length){
            if (Atomics.load(control, CLOSED) !== 0)
            {
                throw closedOf(control);
            }
            if (reserved >= 0)
            {
                throw new Error('ring: reserved again before the last reservation was committed');
            }
            whole('ring', 'a reservation of bytes', length, 0, capacity);
            const written = load(WRITTEN);
            if (length > free())
            {
                return -1;
            }
            reserved = length;
            return written & mask;
        },
        /**
         * The writer's: publishes the first `length` bytes `reserve` gave (all of
         * them by default) and rings the doorbell; `RingClosed` where the ring was
         * closed by the time they were out.
         *
         * @param {number} [length]
         */
        commit(length = reserved){
            if (reserved < 0)
            {
                throw new Error('ring: commit with nothing reserved');
            }
            whole('ring', 'a commit of reserved bytes', length, 0, reserved);
            reserved = -1;
            if (Atomics.load(control, CLOSED) !== 0)
            {
                throw closedOf(control);
            }
            // Published by the count, as a record is: a reader that sees it sees
            // the bytes stored before it.
            sides.wrote(movedBy(WRITTEN, length));
        },
        /** The writer's: gives back the room `reserve` gave, nothing published. */
        abandon(){
            reserved = -1;
        },
        /**
         * The writer's: `data` as long as it is now, all of it or none: false and
         * nothing written where there is not room for it now. Any typed array of
         * numbers, copied in its own type: a RangeError, nothing held, where the
         * stream is not at a whole element of it.
         *
         * @param {Elements} data
         */
        write(data){
            shiftOf(data, load(WRITTEN), data.byteLength);
            const at = self.reserve(data.byteLength);
            if (at < 0)
            {
                return false;
            }
            copyIn(data, at, data.byteLength);
            self.commit();
            return true;
        },
        /**
         * The writer's, where it may block: `write`, waiting up to `timeoutMs` in all
         * for the reader to make room. Whether it was written.
         *
         * With `options.serve`, that is served while it waits (`WaitOptions`).
         *
         * @param {Elements} data @param {number} [timeoutMs] @param {WaitOptions} [options]
         */
        writeWaiting(data, timeoutMs, options){
            shiftOf(data, load(WRITTEN), data.byteLength);
            const at = sides.waiting(self.reserve, data.byteLength, deadlineOf(timeoutMs),
                serveOf(options));
            if (at < 0)
            {
                return false;
            }
            copyIn(data, at, data.byteLength);
            self.commit();
            return true;
        },
        /**
         * `writeWaiting` without blocking the thread.
         *
         * @param {Elements} data @param {number} [timeoutMs] @returns {Promise<boolean>}
         */
        async writeWaitingAsync(data, timeoutMs){
            shiftOf(data, load(WRITTEN), data.byteLength);
            const at = await sides.waitingAsync(self.reserve, data.byteLength,
                deadlineOf(timeoutMs));
            if (at < 0)
            {
                return false;
            }
            copyIn(data, at, data.byteLength);
            self.commit();
            return true;
        },
        /** The count the reader moves when it frees room, as a ring of records' `room`. */
        room: sides.roomCount,
        wantRoom: sides.wantRoom,
        roomAsync: sides.roomAsync,

        /** The reader's: bytes there to read now. Never waits. */
        available,
        /**
         * The reader's: where the `length` bytes from `at` past the read position
         * lie, consuming nothing - an offset of `bytes`, the bytes wrapping at its
         * end (`capacity - offset` there, the rest from 0) - or -1 where fewer
         * are there. A number, not a view: a read makes nothing.
         *
         * @param {number} at @param {number} length
         */
        peek(at, length){
            whole('ring', 'an offset', at);
            whole('ring', 'a length', length);
            if (at + length > available())
            {
                return -1;
            }
            return (load(READ) + at) & mask;
        },
        /**
         * The buffer as elements of `Type` (a Float32Array, an Int16Array), made
         * once and kept: where `peek` says, shifted by the element's width, a
         * reader reads samples in place with no copy.
         */
        viewOf,
        /**
         * The reader's: `length` bytes from `at` past the read position copied into
         * the reader's own `target` (all of it by default), element by element in
         * its type, consuming nothing: one run where they wrap. False, and nothing
         * copied, where fewer are there; a RangeError where `at` or `length` falls
         * inside an element. A float moves as a number, as any read of it does:
         * a signalling NaN may come out quiet, so exact bits go through an
         * integer array of the same width.
         *
         * @param {Elements} target @param {number} [at] @param {number} [length]
         */
        copy(target, at = 0, length = target.byteLength){
            const offset = self.peek(at, length);
            if (offset < 0 || length > target.byteLength)
            {
                return false;
            }
            const shift = shiftOf(target, offset, length);
            const view = viewOf(/** @type {any} */ (target.constructor));
            const start = offset >>> shift;
            const count = length >>> shift;
            const first = Math.min(count, (capacity >>> shift) - start);
            // Two loops, as in copyIn: bytes keep their own.
            if (target.constructor === Uint8Array)
            {
                for (let k = 0; k < first; k++)
                {
                    target[k] = view[start + k];
                }
                for (let k = first; k < count; k++)
                {
                    target[k] = view[k - first];
                }
                return true;
            }
            for (let k = 0; k < first; k++)
            {
                target[k] = view[start + k];
            }
            for (let k = first; k < count; k++)
            {
                target[k] = view[k - first];
            }
            return true;
        },
        /**
         * The reader's: the first `length` bytes there given back to the writer, a
         * writer waiting for room told. Never waits.
         *
         * @param {number} length
         */
        consume(length){
            whole('ring', 'bytes consumed of those there', length, 0, available());
            sides.freed(movedBy(READ, length));
        },

        close: sides.close,
        closed: sides.closed,
        otherGone: sides.otherGone,
        /** Bytes held: for diagnostics. */
        held,
    };
    return self;
}

/** @typedef {ReturnType<typeof openRing>} Ring */
/** @typedef {ReturnType<typeof openByteRing>} ByteRing */
/**
 * A typed array of numbers: what a byte ring writes from and copies into.
 * @typedef {Uint8Array | Int8Array | Uint8ClampedArray | Int16Array | Uint16Array
 *   | Int32Array | Uint32Array | Float32Array | Float64Array} Elements
 */
/** @typedef {import('./bell.js').WaitEnd} WaitEnd */
/**
 * What a wait for room serves, from its options: refused under its old name
 * (`whileWaiting`, the bell's removed hook's), which would otherwise be dropped
 * unseen and the wait serve nothing.
 *
 * @param {WaitOptions | undefined} options
 */
function serveOf(options){
    if (options != null && 'whileWaiting' in options)
    {
        throw new TypeError('ring: a wait for room takes what it serves as { serve },'
            + ' not { whileWaiting }');
    }
    return options?.serve;
}
/**
 * What a writer's blocking wait for room is given beside its time. `serve`:
 * served while this wait waits, as the thread's servers (`serveWhileWaiting`)
 * are served and before them - before each sleep, what it throws ending the wait -
 * for this wait only: a ring this thread reads whose writer may be waiting on this
 * ring's reader. The wait sleeps on the ring's room bell (`createRingMemory`'s
 * `roomBell`), and the ring this thread reads rings that bell (it is that ring's
 * `bell`): every event the wait serves wakes it, with no timer. A ring with no room
 * bell is an `Error`.
 *
 * @typedef {{ serve?: () => void }} WaitOptions
 */
