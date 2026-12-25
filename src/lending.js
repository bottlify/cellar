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
 * begun copies the bytes into a room of a stash both sides see and points the
 * lend there; one it is reading waits the read out, serving what this thread
 * serves while it waits (`serveWhileWaiting`) - or, asked not to wait, answers it as
 * still reading the range, for a host that writes elsewhere meanwhile; one it
 * has read is done. A lend takes no room: most are read and never claimed, so
 * the stash bounds the bytes claimed and not yet read, not the bytes lent. A
 * claim whose copy finds no room - the stash full of copies not read, or a lend
 * longer than it - waits for the first room given back that holds it, or for its
 * read where that comes before, the lender's `beforeWait` first sending what it has
 * not sent. A lend made ahead of need,
 * whose claim must not wait so (`room`), takes the room for its copy at the lend,
 * or is refused there: the claim copies into the room it holds.
 *
 * Everything lies in one range of the one memory (an arena's, or a keeper's
 * reservation; `lendingBytes` says how long): a head of counts, the lends'
 * slots, a bit a slot for those in use, the stash's lists and the stash. A
 * lend takes any slot free, and a claim a room of the stash for its copy
 * (`buddy.js`, the stash a power of two); a lend done frees its slot whatever
 * lends before it are still out, its room kept in it idle for the next claim
 * there, and every room no copy is read from back to the stash's lists where a
 * claim finds none: a lend a borrower never reads holds its own slot, nothing
 * else. The lender, the one that takes and gives them, gives back what is done
 * a few at each lend, the next lend in the first slot it finds done, and all of
 * them where a lend finds no slot. What a lend answers names its slot and the lend in it: a slot
 * taken again by a later lend is not the earlier lend's, and a begin, a done or
 * a withdraw of the earlier finds it so. A lend not read that will not be
 * (its range lent again, or freed) is withdrawn by the lender (`withdraw`),
 * counted as dropped, not as read.
 *
 * Bytes made only to be lent are made in the stash: a room taken first
 * (`takeRoom`) is a lend of bytes stashed from its start with nothing copied,
 * its number told to no one; the caller writes it and lends it as its bytes,
 * once, with no copy - the same slot and room, given back as any lend's.
 *
 * A slot's state moves LENT -> READING -> DONE on the borrower's side, or
 * LENT -> STASHED -> READING_STASHED -> DONE when the lender claims first, or
 * LENT or STASHED -> DONE when it is withdrawn or released unread (and a lend
 * being read when released); one compareExchange on each
 * side decides which, on a word that holds the state and the lend's number in
 * the slot. Why a borrower that finds a lend stashed reads whole bytes: the
 * lender copies them into the stash first and then moves the state by its
 * compareExchange, a store-release at least; the borrower moves it by its own,
 * a load-acquire at least, before it reads the stash. Why a lender that finds a
 * lend done may write the range: the borrower reads before it stores DONE, a
 * store-release; the lender loads DONE, a load-acquire, before it lets anything
 * write. Why a stash room is not reused under a read: the lender gives a room
 * back only once its lend is done. Atomics a cycle in place: the lender's
 * stores of the state and the head (and a slot's bit where it takes a free
 * one), the borrower's compareExchange and store; a claim's loads. A wake
 * only where a claim sleeps.
 *
 * A range of a frame space (`openFrames`) is pinned at the lend - its frames
 * stay where they are, never evicted - and let go of once it is stashed or
 * done, by the lender (as it lends or claims next); a range of plain memory
 * pins nothing. The same code: the source says where an address lies and
 * whether it pins.
 *
 * A thread can end anywhere, and a browser cannot say when a worker it
 * terminated has stopped. Each side is opened with its thread's identity
 * (`identity.js`), and every call checks its fence first. Each side holds an
 * end (`openEnd`), and the lender says itself inside it through each call that
 * writes - the borrower needs not: each change it makes is one compareExchange
 * from a word of the lend's own number. Whoever owns a side that is
 * finished says it gone (`identities.gone(id)`, which runs the lending's
 * `gone(id)`), stopped or not: fenced, the call it is inside waited out a
 * bounded time, then - a borrower gone leaves every lend done, so no claim
 * waits on a read that will not end; a lender gone leaves every lend not being
 * read done. The next lender gives back what is done. A lend the lender died
 * making before it stored its state is none: its slot, free or done with its
 * bit set, is given back as one. A pin it took and had not recorded is
 * the frames' to report (`pinsAtGone`), as every pin a thread ends with.
 *
 * A side that ends of its own closes (`close`), and never refuses: a lender's
 * lends not begun are withdrawn (nobody will read them), those being read
 * waited out, serving meanwhile - or taken back at once where the borrower's
 * thread is said gone - and every pin let go of; a borrower's reads are done.
 *
 * Nothing fails quietly: a lend refused (no slot, no pin, no room for one that
 * takes it at the lend) answers -1 and is counted, and the caller copies; a
 * claim whose copy found no room is counted (`roomless`) and waits for the
 * read; a claim that waited past its limit throws `LendTimedOut` and is
 * counted, its range not to be written; a begin of a lend that is not there
 * answers -1 and is counted.
 */

import { CannotWait, deadlineOf, mayBlock, waitFor, wake, whole } from './bell.js';
import { WrongLayout, alignUp, bufferReaching, bufferTo, bytesKept,
    isBufferOf, joinWords, placeIn, viewReaching }
    from './bytes.js';
import { GRAIN, buddyBytes, checkSegmentBytes, createBuddy, grainsOf } from './buddy.js';
import { leftEnd, openEnd } from './identity.js';
import { isShared } from './memory64.js';
import { copyWithinRun } from './same-memory.js';

/** A slot's states: the low three bits of its state word. */
export const LEND = Object.freeze({ FREE: 0, LENT: 1, READING: 2, DONE: 3, STASHED: 4,
    READING_STASHED: 5 });
const { FREE, LENT, READING, DONE, STASHED, READING_STASHED } = LEND;
/**
 * The state of a state word; the rest of it, 29 bits, is the lend's number in
 * its slot: the slot's own count of the lends made in it, so an answer stays
 * its lend's for 2^29 lends of its slot, however many slots there are.
 */
const STATE_BITS = 7;
const NUMBER_MASK = 0x1fffffff;
/** What `takeRoom` lends as its bytes: a room taken, nothing copied into it. */
const NO_COPY = new Uint8Array(0);
/** A lend of a room alone (`takeRoom`): one record for all. */
const ROOM_ALONE = { bytes: NO_COPY };
/**
 * Sets of states, a bit a state, for `isIn`: a lend not begun (a claim may move it
 * from LENT to STASHED at any time), one being read, and one out - either.
 */
const NOT_READ = 1 << LENT | 1 << STASHED;
const BEING_READ = 1 << READING | 1 << READING_STASHED;
const OUT = NOT_READ | BEING_READ;
/** `moveFrom`'s target for a read begun: each state to its reading one, the next. */
const BEGUN = -1;
/**
 * Whether state word `word` is lend `number`'s (its number in the slot, shifted to
 * the word's place) in one of the states `states` (a bit a state): the one test of a
 * state word against a lend, so a move of its state by the other side between two
 * looks - a claim's LENT to STASHED - is never taken for another lend.
 *
 * @param {number} word @param {number} number @param {number} states
 */
const isIn = (word, number, states)=>(word & ~STATE_BITS) === number
    && (states >>> (word & STATE_BITS) & 1) !== 0;
/**
 * Whether a lend in `state` reads its range where it lies: lent and not begun, or
 * being read in place. A lend that left them - stashed, done, its slot free - never
 * comes back: only a lend made again in the slot is lent, and the lender, which makes
 * it, enters it in its index anew.
 *
 * @param {number} state
 */
const readsInPlace = state=>state === LENT || state === READING;

/** The head's words. */
const LAYOUT = 0;
const SLOTS = 1;
/** Lends ever made, for `figures`. */
const HEAD = 2;
/** The bit word the lender's next look for lends done starts at. */
const CURSOR = 3;
/** Claims asleep on a read. */
const SLEEPS = 4;
/** The bit word the lender's next look for a free slot starts at. */
const HINT = 5;
const STASH_BYTES = 8;
const REFUSED = 9;
const STASHED_COUNT = 10;
const WAITED = 11;
const TIMED_OUT = 12;
const LOST_BEGINS = 13;
/**
 * The sides' ends (`openEnd`): each its opening's identity, and in the word
 * after it that identity while it is inside a call that writes - what a gone
 * of it and a take-over wait out.
 */
const LENDER = 14;
const BORROWER = 16;
/** Lends a lender's close withdrew before they were begun. */
const WITHDRAWN = 18;
/** Lends the lender withdrew, not read, while it lends on (`withdraw`). */
const DROPPED = 19;
/** The count an opening of no identity takes its end's number from (`openEnd`). */
const OPENINGS = 6;
/** Lends whose room is a list of pieces (`pieces`), for `figures`. */
const PIECED = 7;
/** Claims of a lend not begun whose copy found no room, so waited for its read instead. */
const ROOMLESS = 20;
/**
 * Rooms no longer in use: lends moved to DONE, by any side, from STASHED or
 * READING_STASHED, or lent with their room (`ROOM_HELD`). The lender walks the slots
 * for idle rooms only where this moved since its last walk (`giveIdleRooms`).
 */
const UNSTASHED = 21;
/** Walks of the slots for idle rooms, for `figures`. */
const IDLE_WALKS = 22;
// Total time waiting for reads, in milliseconds, including timeouts.
const WAITED_MS = 23;
/**
 * Those waits by what they were for, four words each: a read in place under way, or, the
 * copy having found no room in the stash, the read of a lend not begun. How many, their time,
 * the longest and the bytes of the lend it was for; times in milliseconds.
 */
const FOR_READ = 24;
const FOR_ROOM = 28;
const W_COUNT = 0;
const W_MS = 1;
const W_LONGEST = 2;
const W_LONGEST_BYTES = 3;
/**
 * Moved at each lend done while a claim waits for room, and how many do: counted from before
 * the claim's look at the stash to the end of its wait, so a room given back between its look
 * and its sleep is not missed.
 */
const ROOM_BELL = 32;
const ROOM_SLEEPS = 33;
/** The bytes copied in pieces, by grains. */
const PIECED_GRAINS = 34;
/** Rooms held for lends made ahead that a claim took for its copy (`giveUpHeld`). */
const GIVEN_UP = 35;
/** The most bytes of the stash held at once, and the longest copy, by grains. */
const HELD_MOST = 36;
const LONGEST = 37;
const HEAD_WORDS = 38;
const LENDING_LAYOUT = 0x4c454e4e;
/** How long a claim waits for a read to bring room before it takes that held for lends ahead. */
const HELD_MS = 250;
const clock = globalThis.performance ?? Date;

/**
 * A slot's words: its state word, the range (its address in two words, low and
 * high: a frame space reaches 64 GiB; its length in one), its room in the stash
 * plus one (0 for none) and the room's bytes, its flags (`PINNED`, `MAY_PIECE`,
 * `ROOM_HELD`). The room is read by the borrower only while the lend is stashed,
 * and held for the copy of a lend lent with its room (`ROOM_HELD`) while it is
 * lent: otherwise it is idle, the lender's alone, kept for the next claim in the
 * slot of a length it holds - so a claim in the steady state makes no change to
 * the stash's lists - and back to the lists where a claim finds no room.
 */
const STATE = 0;
const ADDRESS = 1;
const LENGTH = 2;
const ROOM = 3;
const ROOM_BYTES = 4;
const FLAGS = 5;
const ADDRESS_HIGH = 6;
/**
 * The pieces of a lend's room, 0 for one room: then `ROOM` is a room of one grain
 * holding their list - each piece's offset in the stash and the bytes of the lend
 * it holds, in the lend's order - and `ROOM_BYTES` that grain.
 */
const PIECES = 7;
/**
 * A range of a frame space: the frames' epoch as it was pinned (`Frames.epoch`), so
 * its bytes are read where a detach moved them since and its pins let go of there.
 */
const EPOCH = 8;
const SLOT_WORDS = 9;
/**
 * A slot's flags: its range pinned (a frame space's), its copy may be made of pieces, and
 * its room taken at the lend for its copy (`lend`'s `room`), held while it is lent.
 */
const PINNED = 1;
const MAY_PIECE = 2;
const ROOM_HELD = 4;
/**
 * The pieces a grain of a lend's list holds, each its offset and its bytes, and the word past them:
 * the offset of the list's next grain, one more, where there are more.
 */
const LIST_PIECES = GRAIN / 8 - 1;
const LIST_NEXT = 2 * LIST_PIECES;
/**
 * The most pieces a copy had in 2.0.0. It has as many as it needs now: kept so that code which
 * names it still loads.
 *
 * @deprecated
 */
export const MOST_PIECES = 64;
/** What `begin` answers for a lend read from pieces of the stash (`borrow`, `copyInto`). */
export const IN_PIECES = -3;
/** Bit words the lender looks at for lends done, at each lend. */
const LOOK_WORDS = 2;
/**
 * The inverse of the width of a bucket of `claim`'s index for each size class
 * c of a lend's length: 2^-(c + 1), a product by it as exact as a quotient.
 */
const PER_WIDTH = Float64Array.from({ length: 32 }, (_, sized)=>2 ** -(sized + 1));
/** The size class whose buckets are a page of 4 KiB wide, those of the classes below it narrower. */
const PAGE_CLASS = 11;
/**
 * The most buckets of its own width a walk reads of a class below a page's, past
 * which it reads the page's: those a range no longer than the class's widest lend
 * spans, with the one before - a claim of what one lend lent. A page's question
 * spans 2^(11 - c) + 1 of a class c, which two or three of the page's replace.
 */
const OWN_MOST = 3;
/**
 * The most a range's end may be: a safe integer, past every space and memory, so
 * a claim's sums of address and length stay exact.
 */
const ADDRESS_MOST = Number.MAX_SAFE_INTEGER;
/**
 * Throws where `address` is no whole number or its range of `length` ends past
 * `ADDRESS_MOST`. The sum is made only near the end: below it, nothing is.
 *
 * @param {number} address @param {number} length
 */
const endWithin = (address, length)=>{
    whole('lending', 'an address', address, 0, ADDRESS_MOST);
    if (address > ADDRESS_MOST - 2 ** 32 && address + length > ADDRESS_MOST)
    {
        throw new RangeError(`lending: an address ${address} whose ${length} bytes end past`
            + ` ${ADDRESS_MOST}`);
    }
};
/** Slot `s`'s address, its two words. @param {Int32Array} words @param {number} s */
const addressOf = (words, s)=>joinWords(words[s + ADDRESS_HIGH], words[s + ADDRESS]);

/** No bytes: where a borrower's copy target rests between copies. @type {Uint8Array} */
const NO_BYTES = new Uint8Array(0);
/** The longest copy a reader makes byte by byte: past it, one copy of the run. */
const SHORT_COPY = 64;
/** How many views of runs copied to a thread's own bytes are kept: a power of two. */
const VIEWS = 64;
/** A page of the memory, by which most buffers lent lie. */
const PAGE_BYTES = 65536;
/** The last place a word holds without its sign. */
const WORD_MOST = 2 ** 31 - 1;
/** No array: where the lender's `found` rests between its `outOver`s, holding no caller's. @type {number[]} */
const NO_FOUND = [];

/** What `begin` answers for a lend read where it lies. */
export const IN_PLACE = -2;

/** An entry of that index not begun yet. */
const NOT_BEGUN = 1;

/**
 * A lend a borrower was told of: the lend, its range, the order it was told in (a
 * newer lend's bytes decide where two cross), where its bytes lie once begun
 * (`begin`'s answer, `NOT_BEGUN` before), and the last read that met it. Its slot's
 * for the borrower's life, told again and again: `lend` -1 while the slot holds no
 * lend told.
 *
 * @typedef {{ lend: number, address: number, length: number, order: number, where: number,
 *     met: number }} Expected
 */

/** A claim that waited past its limit for a read to end: its range must not be written. */
export class LendTimedOut extends Error {
    /**
     * @param {number} address @param {number} length @param {number} waitedMs
     * @param {string} [why]  what the claim waited for: the read, or room for a copy
     */
    constructor(address, length, waitedMs, why = 'being read'){
        super(`lending: a read of ${length} bytes at ${address} not done in ${waitedMs} ms:`
            + ` ${why}`);
        this.name = 'LendTimedOut';
    }
}

/** The words of the slots' bits, a bit a slot. @param {number} slots */
const bitWords = slots=>Math.ceil(slots / 32);
/** The head, the slots and their bits. @param {number} slots */
const controlBytes = slots=>alignUp((HEAD_WORDS + slots * SLOT_WORDS + bitWords(slots)) * 4, 64);

/** @param {number} slots */
const checkSlots = slots=>{
    whole('lending', 'slots', slots, 1, 1 << 20);
    if ((slots & (slots - 1)) !== 0)
    {
        throw new RangeError(`lending: ${slots} slots, not a power of two`);
    }
    return slots;
};

/** @param {number} stash */
const checkStash = stash=>{
    try
    {
        checkSegmentBytes(stash);
        return stash;
    }
    catch {
        throw new RangeError(`lending: a stash of ${stash} bytes: a power of two from 4 KiB`
            + ' to 1 GiB');
    }
};

/**
 * The bytes a lending of `slots` lends and `stash` bytes of stash takes: what
 * a host takes from its arena (or a keeper's reservation) for it. A stash as
 * long as the most bytes outstanding at once that should be claimable without
 * a copy at the lend, a power of two: a lend that finds no room is refused and
 * copied. Its rooms are taken in grains of 512 bytes.
 * It is whole from the start, never grown as copies come: the thread a claim makes wait for room
 * may be the only one that could make it, and then no room ever comes.
 *
 * @param {{ slots?: number, stash?: number }} [sizes]
 */
export const lendingBytes = ({ slots = 4096, stash = 1 << 24 } = {})=>
    controlBytes(checkSlots(slots)) + alignUp(buddyBytes(checkStash(stash)), 64) + stash;

/**
 * What a side says of the lending (`figures`), its waits by what they were for.
 *
 * @typedef {{ count: number, ms: number, msPeak: number, msPeakBytes: number }} LendingWaits
 * @typedef {{ outstanding: number, lent: number, refused: number, stashed: number,
 *     waited: number, waitedMs: number, waitedFor: { read: LendingWaits, room: LendingWaits },
 *     timedOut: number, lostBegins: number, withdrawn: number, dropped: number, pieced: number,
 *     piecedBytes: number, roomsGivenUp: number, stashMost: number, stashLongest: number,
 *     roomless: number, idleWalks: number, walked: number, stashFree: number }} LendingFigures
 */

/**
 * A lending's memory: a range of the one memory, `lendingBytes` long at byte
 * `at` (a multiple of 64), zeroed when made.
 *
 * @typedef {{ memory: WebAssembly.Memory | SharedArrayBuffer, at: number, slots: number,
 *     stash: number }} LendingMemory
 */

/**
 * What a lending's views are made over: the memory, or a `SharedArrayBuffer`
 * as a memory whose buffer it is - every primitive may be placed in either.
 *
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory
 * @returns {{ buffer: ArrayBufferLike }}
 */
const holderOf = memory=>(isShared(memory) ? { buffer: memory }
    : /** @type {WebAssembly.Memory} */ (memory));

/**
 * Makes a lending in a range the host took from the one memory.
 *
 * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer, at: number, slots?: number,
 *     stash?: number }} where
 * @returns {LendingMemory}
 */
export function createLendingMemory({ memory, at, slots = 4096, stash = 1 << 24 }){
    // Placed as every primitive is (`placeIn`), its range zeroed; always in a
    // memory, as what it lends lies there.
    const bytes = lendingBytes({ slots, stash });
    // The stash is not: a room of it is written before anyone reads it, whatever lay there.
    const { buffer } = placeIn('lending', { memory, at }, bytes, bytes - stash);
    const words = new Int32Array(buffer, at, controlBytes(slots) / 4);
    createBuddy(stash, { memory: memory ?? buffer, at: at + controlBytes(slots), fresh: true });
    // The bits past the last slot taken for good: no look finds a slot there.
    if (slots % 32 !== 0)
    {
        words[HEAD_WORDS + slots * SLOT_WORDS + bitWords(slots) - 1] = -1 << (slots % 32);
    }
    words[SLOTS] = slots;
    words[STASH_BYTES] = stash;
    Atomics.store(words, LAYOUT, LENDING_LAYOUT);
    return { memory, at, slots, stash };
}

/**
 * The memory of a lending made at byte `at` of `memory`, its slots and stash read
 * from its head: what a thread handed only the place of a primitive that holds one
 * (a link) opens it by. Throws where no lending lies there.
 *
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number} at
 * @returns {LendingMemory}
 */
export function lendingMemoryAt(memory, at){
    const { buffer } = holderOf(memory);
    if (!(Number.isInteger(at) && at >= 0 && at % 64 === 0
        && at + HEAD_WORDS * 4 <= buffer.byteLength))
    {
        throw new WrongLayout('lending', { at });
    }
    const words = new Int32Array(buffer, at, HEAD_WORDS);
    if (Atomics.load(words, LAYOUT) !== LENDING_LAYOUT)
    {
        throw new WrongLayout('lending', { at });
    }
    const slots = words[SLOTS];
    const stash = words[STASH_BYTES];
    if (at + lendingBytes({ slots, stash }) > buffer.byteLength)
    {
        throw new WrongLayout('lending', { at, detail: 'its range lies past the memory' });
    }
    return { memory, at, slots, stash };
}

/**
 * Where a lend's addresses lie: plain memory, an address `base` past a byte of
 * the memory, nothing pinned; or a frame space (`openFrames`), each range
 * pinned while lent; or plain memory counted from a window (`Frames.window`, one read by a
 * constant): an address below its `bytes` lies at `at` plus the address, any other at that sum
 * less 2^32, so a place below the window has an address too. A range lies whole on one side. For
 * it the window's bytes are handed on as a view that begins there, their offset the address: a
 * place past 2^30 is a number an engine makes on its heap each time a call takes it.
 * The host implements it: a minor version adds to it only members that are optional.
 *
 * @typedef {{ base?: number, space?: import('./frames.js').Frames,
 *     window?: { at: number, bytes: number } }} LendSource
 */

/**
 * An index of lends by where they start, each at the size of its own length's
 * class: a lend of class c (shorter than 2^(c + 1)) in the bucket of 2^(c + 1)
 * bytes of addresses it starts in, so one that reaches into a range starts in
 * the range's buckets or the one before - entered once at that width, whatever
 * its length, and found in two buckets a class at most; the buckets of every
 * class hashed onto `slots` chains. And a list of each class's lends: a range
 * that spans more buckets of a class than it has lends walks those. Keyed by
 * slot, in arrays made once: entering and leaving make nothing.
 *
 * A lend shorter than a page is in a bucket a page wide as well, one for every
 * class below a page's: a host asks by page - a store that traps on one, a page
 * held - and a page spans 2^(11 - c) buckets of a class c below it, which a
 * page's question replaces by two or three of the page's, read once for every
 * such class; a range as short as the lends of a class - a claim of what one
 * lend lent - reads that class's buckets of their own width (`OWN_MOST`), and
 * meets only the lends that start near it, however many more share its page. A
 * lend is entered at each width a walk may read it by, so a walk picks its
 * buckets by the range alone and never searches.
 *
 * Each side keeps its own, of the lends it knows - the lender those it made, the
 * borrower those it was told of (`expect`) - on its own thread: the lender's lend
 * writes no shared word for it, and neither reads a structure the other changes.
 * Neither trusts an entry past its slot's state word: the lender's walks read the
 * state and the range of each slot found, and the borrower's begin checks the
 * lend's number, so a lend withdrawn, done, or ended by a side said gone, and a
 * slot lent again, is found so where it is met. A walk's `visit` answers true for
 * an entry its side needs no more - the lender's for a lend that reads its range
 * in place no longer, the borrower's for a lend it was told and is no more - and it
 * leaves the index there: a lend made again and again
 * at one address and done by the borrower would otherwise stay in its bucket
 * until its slot was given back, and each walk there would meet every one.
 *
 * @param {number} slots
 */
function createLendIndex(slots){
    // Only slot and chain numbers and -1 go into the links. A class count can
    // reach slots itself, so inClass stays wide even for 32768 slots.
    /** @typedef {Int16Array | Int32Array} SlotLinks */
    const Links = slots <= 32768 ? Int16Array : Int32Array;
    const chains = new Links(slots).fill(-1);
    const nextIn = new Links(slots);
    const previousIn = new Links(slots);
    /** The chain a slot is in, -1 for none. */
    const chainAt = new Links(slots).fill(-1);
    /** The chains of the buckets a page wide of the lends of every class below a page's. */
    const pageChains = new Links(slots).fill(-1);
    const nextOnPage = new Links(slots);
    const previousOnPage = new Links(slots);
    /** The page's chain a slot is in, -1 for none: a lend a page long or longer. */
    const pageChainAt = new Links(slots).fill(-1);
    const classAt = new Int8Array(slots);
    const inClass = new Int32Array(32);
    const classFirst = new Links(32).fill(-1);
    const nextOfClass = new Links(slots);
    const previousOfClass = new Links(slots);
    /** A bit a size class with a lend in use. */
    let classes = 0;
    /** The entries the walks met, for `figures`: what a walk costs. */
    let walked = 0;
    /** The chain of the bucket `bucket` of class `sized`. @param {number} sized @param {number} bucket */
    const chainOf = (sized, bucket)=>((bucket | 0) + Math.imul(sized, 0x9e3779b1)) & (slots - 1);
    /**
     * A doubly linked list of slots: `slot` put first in the list `heads[head]`
     * begins, or taken out of it.
     *
     * @param {SlotLinks} heads @param {number} head @param {SlotLinks} next
     * @param {SlotLinks} previous @param {number} slot
     */
    const link = (heads, head, next, previous, slot)=>{
        const first = heads[head];
        previous[slot] = -1;
        next[slot] = first;
        if (first >= 0)
        {
            previous[first] = slot;
        }
        heads[head] = slot;
    };
    /** @param {SlotLinks} heads @param {number} head @param {SlotLinks} next @param {SlotLinks} previous @param {number} slot */
    const unlink = (heads, head, next, previous, slot)=>{
        const before = previous[slot];
        const after = next[slot];
        if (before >= 0)
        {
            next[before] = after;
        }
        else
        {
            heads[head] = after;
        }
        if (after >= 0)
        {
            previous[after] = before;
        }
    };
    /** Slot `slot` out of the index, where it is in it. @param {number} slot */
    const unindex = slot=>{
        const chain = chainAt[slot];
        if (chain < 0)
        {
            return;
        }
        chainAt[slot] = -1;
        const sized = classAt[slot];
        unlink(chains, chain, nextIn, previousIn, slot);
        if (pageChainAt[slot] >= 0)
        {
            unlink(pageChains, pageChainAt[slot], nextOnPage, previousOnPage, slot);
            pageChainAt[slot] = -1;
        }
        unlink(classFirst, sized, nextOfClass, previousOfClass, slot);
        if (--inClass[sized] === 0)
        {
            classes &= ~(1 << sized);
        }
    };
    /**
     * Slot `slot`'s lend entered in the index where it starts: left there where the
     * slot is there already - a slot lent again, or told again, where its last lend
     * started, as a lend made again and again at one address is - else moved there.
     *
     * @param {number} slot @param {number} address @param {number} length
     */
    const index = (slot, address, length)=>{
        const sized = length > 0 ? 31 - Math.clz32(length) : 0;
        const chain = chainOf(sized, Math.floor(address * PER_WIDTH[sized]));
        const page = sized < PAGE_CLASS
            ? chainOf(PAGE_CLASS, Math.floor(address * PER_WIDTH[PAGE_CLASS])) : -1;
        if (chainAt[slot] === chain && classAt[slot] === sized && pageChainAt[slot] === page)
        {
            return;
        }
        unindex(slot);
        chainAt[slot] = chain;
        classAt[slot] = sized;
        link(chains, chain, nextIn, previousIn, slot);
        if (page >= 0)
        {
            pageChainAt[slot] = page;
            link(pageChains, page, nextOnPage, previousOnPage, slot);
        }
        link(classFirst, sized, nextOfClass, previousOfClass, slot);
        if (inClass[sized]++ === 0)
        {
            classes |= 1 << sized;
        }
    };
    /** @typedef {(slot: number, address: number, length: number) => boolean | void} Visit */
    /**
     * `visit` for each lend of class `sized`, a slot out of the index where it answers true.
     *
     * @param {number} sized @param {number} address @param {number} length @param {Visit} visit
     */
    const eachOfClass = (sized, address, length, visit)=>{
        for (let slot = classFirst[sized]; slot >= 0;)
        {
            const next = nextOfClass[slot];
            walked++;
            if (visit(slot, address, length) === true)
            {
                unindex(slot);
            }
            slot = next;
        }
    };
    /**
     * `visit` for each lend of a class of `mask` in `buckets` buckets from `first`, keyed
     * as of class `keyed`, in the chains `heads` with `next`; a slot out of the index
     * where it answers true.
     *
     * @param {SlotLinks} heads @param {SlotLinks} next @param {number} keyed
     * @param {number} first @param {number} buckets @param {number} mask
     * @param {number} address @param {number} length @param {Visit} visit
     */
    const eachInBuckets = (heads, next, keyed, first, buckets, mask, address, length, visit)=>{
        for (let k = 0; k < buckets; k++)
        {
            for (let slot = heads[chainOf(keyed, first + k)]; slot >= 0;)
            {
                const after = next[slot];
                walked++;
                if ((mask >>> classAt[slot] & 1) !== 0 && visit(slot, address, length) === true)
                {
                    unindex(slot);
                }
                slot = after;
            }
        }
    };
    /**
     * `visit(slot, address, length)` for each slot in the index whose lend may reach
     * into `[address, address + length)`: those of the buckets of each class in use it
     * can start in - of the class's own width, or, for the classes below a page's whose
     * own span more than `OWN_MOST`, a page's, read once for all of them - or a class's
     * lends where they are fewer; a slot out of the index where `visit` answers true.
     * Each slot once: a walk of buckets walks fewer than the lends it could meet, so
     * fewer than the chains, and buckets one after another fall on chains one after
     * another, none twice. `visit` reads the slot and decides.
     *
     * @param {number} address @param {number} length @param {Visit} visit
     */
    const each = (address, length, visit)=>{
        if (length === 0)
        {
            return;
        }
        const last = address + length - 1;
        /** The classes read by the page's buckets, and their lends. */
        let paged = 0;
        let pagedLends = 0;
        for (let rest = classes; rest !== 0; rest &= rest - 1)
        {
            const sized = 31 - Math.clz32(rest & -rest);
            const per = PER_WIDTH[sized];
            const at = Math.floor(address * per);
            const first = at > 0 ? at - 1 : 0;
            const buckets = Math.floor(last * per) - first + 1;
            if (sized < PAGE_CLASS && buckets > OWN_MOST)
            {
                paged |= 1 << sized;
                pagedLends += inClass[sized];
            }
            else if (buckets >= inClass[sized])
            {
                eachOfClass(sized, address, length, visit);
            }
            else
            {
                eachInBuckets(chains, nextIn, sized, first, buckets, 1 << sized, address, length,
                    visit);
            }
        }
        if (paged === 0)
        {
            return;
        }
        const per = PER_WIDTH[PAGE_CLASS];
        const at = Math.floor(address * per);
        const first = at > 0 ? at - 1 : 0;
        const buckets = Math.floor(last * per) - first + 1;
        if (buckets < pagedLends)
        {
            eachInBuckets(pageChains, nextOnPage, PAGE_CLASS, first, buckets, paged, address,
                length, visit);
            return;
        }
        for (let rest = paged; rest !== 0; rest &= rest - 1)
        {
            eachOfClass(31 - Math.clz32(rest & -rest), address, length, visit);
        }
    };
    return { index, unindex, each, walked: ()=>walked };
}

/**
 * What both sides are made of: the words, the stash and its lists, the walk of
 * the slots in use, `gone`, `close`'s end and the figures.
 *
 * @param {LendingMemory} lending @param {LendSource} source
 * @param {import('./identity.js').Identity | undefined} identity  none: the side is this
 *     opening's for the lending's life, as a link's side of no identity is (`openEnd`)
 * @param {number} side  LENDER or BORROWER: the end this opening takes
 */
function openSides(lending, source, identity, side){
    if (identity !== undefined && typeof identity?.check !== 'function')
    {
        throw new TypeError('lending: opened with an identity that is none (identity.js\'s'
            + ' join)');
    }
    // A zombie opening a side changes nothing and leaves no repair: its fence
    // first, as every entry point that writes the lending's words.
    identity?.check();
    let closed = false;
    const { at, slots } = lending;
    const memory = holderOf(lending.memory);
    const buffer = bufferReaching(memory, at + controlBytes(slots) + buddyBytes(lending.stash));
    const words = new Int32Array(buffer, at, controlBytes(slots) / 4);
    if (words[LAYOUT] !== LENDING_LAYOUT || words[SLOTS] !== slots
        || words[STASH_BYTES] !== lending.stash)
    {
        throw new WrongLayout('lending');
    }
    const stash = lending.stash;
    const buddy = createBuddy(stash, { memory, at: at + controlBytes(slots),
        fresh: false });
    const stashAt = at + controlBytes(slots) + alignUp(buddyBytes(stash), 64);
    /** Where offset `offset` of the stash lies in the memory. @param {number} offset */
    const atOf = offset=>stashAt + offset;
    /** The memory as words, as far as a list of pieces last needed it. */
    let listed = new Int32Array(buffer, 0, Math.floor(buffer.byteLength / 4));
    /** The list of pieces at `room` of the stash: its words' first in `listWords()`. @param {number} room */
    const listAt = room=>{
        const lies = atOf(room);
        listed = viewReaching(listed, memory, lies + GRAIN);
        return lies / 4;
    };
    const listWords = ()=>listed;
    /**
     * Slot `s`'s room as its pieces: `visit(offset, length, at)` for each, its offset
     * in the stash, the bytes of the lend it holds and where in the lend they begin;
     * one room is one piece of the whole length.
     *
     * @param {number} s
     * @param {(offset: number, length: number, at: number) => void} visit
     */
    const eachPiece = (s, visit)=>{
        const count = words[s + PIECES];
        if (count === 0)
        {
            visit(words[s + ROOM] - 1, words[s + LENGTH], 0);
            return;
        }
        let list = listAt(words[s + ROOM] - 1);
        for (let k = 0, done = 0; k < count; k++)
        {
            const n = 2 * (k % LIST_PIECES);
            list = n === 0 && k > 0 ? listAt(listed[list + LIST_NEXT] - 1) : list;
            const length = listed[list + n + 1];
            visit(listed[list + n], length, done);
            done += length;
        }
    };
    /** The stash slot `s`'s room holds, its pieces and their list together. @param {number} s */
    const roomBytesOf = s=>{
        // Bounded: read with no lock, so of a lending let go of it may be any number.
        const count = Math.min(words[s + PIECES] >>> 0, stash / GRAIN);
        let held = words[s + ROOM_BYTES];
        // Read with no lock, as the count: a room no more there has no list to read.
        const room = words[s + ROOM] - 1;
        if (count === 0 || room < 0 || room >= stash)
        {
            return held;
        }
        let list = listAt(room);
        for (let k = 0; k < count; k++)
        {
            const n = 2 * (k % LIST_PIECES);
            if (n === 0 && k > 0)
            {
                const next = listed[list + LIST_NEXT] - 1;
                if (!(next >= 0 && next < stash && next % GRAIN === 0))
                {
                    return held;
                }
                held += GRAIN;
                list = listAt(next);
            }
            held += grainsOf(listed[list + n + 1]);
        }
        return held;
    };
    const mask = slots - 1;
    /** The greatest answer, a number of 29 bits times the slots, below 2^49: reckoned at each
     * call, it was a number made each time. */
    const lastLend = (NUMBER_MASK + 1) * slots - 1;
    const perSlot = 1 / slots;
    const slotBits = 31 - Math.clz32(slots);
    const BITS = HEAD_WORDS + slots * SLOT_WORDS;
    const bitCount = bitWords(slots);
    const space = source.space ?? null;
    const base = source.base ?? 0;
    const window = source.window ?? null;
    if (window !== null && (space !== null || base !== 0))
    {
        throw new TypeError('lending: a source is a window, a space or a base, one of them');
    }
    const windowBytes = window === null ? 0 : window.bytes;
    const windowAt = window === null ? 0 : window.at;
    /**
     * Refuses a range counted from the window that is neither in it nor below it in the memory.
     *
     * @param {number} address @param {number} end
     */
    const besideWindow = (address, end)=>{
        if (address < windowBytes ? end > windowBytes
            : address < 2 ** 32 - windowAt || end > 2 ** 32)
        {
            throw new RangeError(`lending: a range from ${address} to ${end} counted from a window`
                + ` of ${windowBytes} bytes at ${windowAt}: whole in it, or whole below it`);
        }
    };
    const windowed = window !== null;
    /** The window's bytes as far as the memory was last needed there, from its first. */
    let inWindow = NO_BYTES;
    /**
     * The window's view, over `end` bytes of it at least: made again where the memory grew.
     *
     * @param {number} end
     */
    const windowNow = end=>{
        // Not by `length`, which V8 13.6's Maglev has below zero from 2 GiB on.
        if (inWindow.byteLength < end)
        {
            const its = bufferReaching(memory, windowAt + end);
            inWindow = new Uint8Array(its, windowAt,
                Math.min(windowBytes, its.byteLength - windowAt));
        }
        return inWindow;
    };
    /** The memory as far as it was last needed: the view kept (`viewReaching`). */
    let bytes = new Uint8Array(bufferTo(memory, 0));
    /** The whole pages `bytes` has. */
    let bytesPages = 0;
    /**
     * The memory's bytes as far as `end` at least: the view kept, made again
     * only where it falls short (`viewReaching`), never over the buffer this
     * thread saw before another grew it, whose copies would be cut at the old end.
     *
     * @param {number} end
     */
    const bytesNow = end=>{
        // Told by pages: a length past 2^30 is a number made on the heap by Chrome at each read.
        if (end / 65536 > bytesPages)
        {
            bytes = viewReaching(bytes, memory, end);
            bytesPages = Math.floor(bytes.byteLength / 65536);
        }
        return bytes;
    };
    /**
     * Views of runs copied out to a thread's own bytes, by where they begin (`viewOfRun`).
     *
     * @type {(Uint8Array | null)[]}
     */
    const runViews = new Array(VIEWS).fill(null);
    /** The buffer they lie over. @type {ArrayBufferLike | null} */
    let viewsOver = null;
    /**
     * `all`'s bytes `[from, from + length)`: the view made for the last copy of the same, as a
     * frame reads the buffers the one before it read. None is kept over a buffer read no more.
     *
     * @param {Uint8Array} all @param {number} from @param {number} length
     */
    const viewOfRun = (all, from, length)=>{
        if (all.buffer !== viewsOver)
        {
            runViews.fill(null);
            viewsOver = all.buffer;
        }
        // Places apart by a page or by a stash's grain both spread over the slots.
        const slot = (from / GRAIN ^ from / PAGE_BYTES) & VIEWS - 1;
        const kept = runViews[slot];
        if (kept !== null && kept.byteOffset === all.byteOffset + from && kept.length === length)
        {
            return kept;
        }
        const made = all.subarray(from, from + length);
        runViews[slot] = made;
        return made;
    };
    /**
     * `length` bytes of the memory from `from` copied into `target` at `to`: a short run
     * byte by byte, a run within the memory `target` lies in by one `copyWithin`, else
     * through a view of the run (`copyWithinRun`): a reader's copy makes no view of its own.
     *
     * @param {number} from @param {number} length @param {Uint8Array} target @param {number} to
     */
    const copyOut = (from, length, target, to)=>copyFrom(bytesNow(from + length), from, length,
        target, to);
    /**
     * `copyOut` from the view `all`, the memory's or the window's.
     *
     * @param {Uint8Array} all @param {number} from @param {number} length
     * @param {Uint8Array} target @param {number} to
     */
    const copyFrom = (all, from, length, target, to)=>{
        if (length <= SHORT_COPY)
        {
            let k = 0;
            // Eight at a time, by places that fit a word of 31 bits: one byte a turn, by a
            // place that may not, took twice as long as the view this copy does without.
            const eights = Math.max(from, to) + length <= WORD_MOST ? length - 7 : 0;
            for (; k < eights; k += 8)
            {
                const f = from + k | 0;
                const t = to + k | 0;
                target[t] = all[f];
                target[t + 1] = all[f + 1];
                target[t + 2] = all[f + 2];
                target[t + 3] = all[f + 3];
                target[t + 4] = all[f + 4];
                target[t + 5] = all[f + 5];
                target[t + 6] = all[f + 6];
                target[t + 7] = all[f + 7];
            }
            for (; k < length; k++)
            {
                target[to + k] = all[from + k];
            }
        }
        else if (!copyWithinRun(target, to, all, from, length))
        {
            target.set(viewOfRun(all, from, length), to);
        }
    };
    /** Slot `slot`'s first word. @param {number} slot */
    const slotOf = slot=>HEAD_WORDS + slot * SLOT_WORDS;
    /**
     * The length of the piece `pieceOf` found last, left here: no pair made, and a
     * field of a record, which a caller's loop reads as cheaply as a local - not a
     * variable of this closure behind a getter, which cost a read of 64 bytes a fifth.
     */
    const lastPiece = { length: 0, bytes };
    /**
     * Where the bytes from `address` lie in the memory, as one piece, `end` at
     * most: its length left in `lastPiece`, and the view it is an offset of. A frame
     * space's run of pages
     * that follow one another - of a lend pinned at `epoch`, where they lay then
     * (`Frames.where`); plain memory is one piece, read without this.
     *
     * @param {number} address @param {number} end @param {number} [epoch]
     */
    const pieceOf = (address, end, epoch)=>{
        if (space === null)
        {
            lastPiece.length = end - address;
            if (windowed)
            {
                besideWindow(address, end);
                if (address < windowBytes)
                {
                    lastPiece.bytes = windowNow(end);
                    return address;
                }
                const below = address + windowAt - 2 ** 32;
                lastPiece.bytes = bytesNow(below + end - address);
                return below;
            }
            lastPiece.bytes = bytesNow(end - base);
            return address - base;
        }
        lastPiece.length = space.runEnd(address, end, epoch) - address;
        const where = space.where(address, epoch);
        lastPiece.bytes = bytesNow(where + lastPiece.length);
        return where;
    };
    /**
     * The slot lend `lend` (what `lend` answered) is in, its words' first:
     * checked a lend's answer, an integer of 0 or more below 2^49. Its low bits
     * the slot: a bitwise and keeps the low 32 of any safe integer.
     *
     * @param {number} lend
     */
    const slotOfLend = lend=>{
        whole('lending', 'a lend', lend, 0, lastLend);
        return slotOf(lend & mask);
    };
    /**
     * Lend `lend`'s number in its slot, shifted to the state word's place: past 31 bits a
     * product by the inverse of a power of two, exact, as a quotient by it is.
     *
     * @param {number} lend
     */
    const numberOf = lend=>(lend <= 0x7fffffff ? lend >>> slotBits
        : (lend - (lend & mask)) * perSlot) << 3;
    /**
     * Whether slot `s`'s room, its lend in `state`, is in use: a copy read from it, or
     * held for the copy of a lend lent with its room (`ROOM_HELD`) while it is lent.
     * Any other room is idle, the lender's to keep or give back.
     *
     * @param {number} s @param {number} state
     */
    const roomInUse = (s, state)=>state === STASHED || state === READING_STASHED
        || state === LENT && (words[s + FLAGS] & ROOM_HELD) !== 0;
    /**
     * A room no longer in use, where slot `s`'s lend moved to DONE from `state` - a
     * copy's, or one held from the lend: counted (`UNSTASHED`), as it is idle from now.
     *
     * @param {number} s @param {number} state
     */
    const unstashed = (s, state)=>{
        if (state === STASHED || state === READING_STASHED || (words[s + FLAGS] & ROOM_HELD) !== 0)
        {
            Atomics.add(words, UNSTASHED, 1);
        }
    };
    /**
     * Lend `number`'s state in slot `s` moved from one of `states` (`isIn`) to `to`, or
     * with `BEGUN` to its reading one: one compareExchange, first from the word guessed -
     * the lend in the first state of `states`, the one it is most often in - then from
     * the word each exchange that missed found there: no load before it, which cost a
     * move a third, as an exchange that misses answers what a load would. The state it
     * moved from, or -1 where the slot holds another lend or one in no state of
     * `states`. A move to DONE counts a copy no longer read and wakes a claim on the lend.
     *
     * @param {number} s @param {number} number @param {number} states @param {number} to
     */
    const moveFrom = (s, number, states, to)=>{
        for (let word = number | 31 - Math.clz32(states & -states); isIn(word, number, states);)
        {
            const state = word & STATE_BITS;
            const was = Atomics.compareExchange(words, s + STATE, word, number | (to === BEGUN
                ? state + 1 : to));
            if (was === word)
            {
                if (to === DONE)
                {
                    unstashed(s, state);
                    wake(words, s + STATE, SLEEPS);
                    if (Atomics.load(words, ROOM_SLEEPS) > 0)
                    {
                        Atomics.add(words, ROOM_BELL, 1);
                        Atomics.notify(words, ROOM_BELL);
                    }
                }
                return state;
            }
            word = was;
        }
        return -1;
    };
    /**
     * Moves every lend in use in one of `states` to DONE (`moveFrom`); counts those
     * it moved under `counted` where one is given.
     *
     * @param {number} states @param {number} [counted]
     */
    const finish = (states, counted = -1)=>{
        for (let w = 0; w < bitCount; w++)
        {
            for (let bits = Atomics.load(words, BITS + w); bits !== 0; bits &= bits - 1)
            {
                const slot = w * 32 + 31 - Math.clz32(bits & -bits);
                if (slot >= slots)
                {
                    break;
                }
                const s = slotOf(slot);
                if (moveFrom(s, Atomics.load(words, s + STATE) & ~STATE_BITS, states, DONE) >= 0
                    && counted >= 0)
                {
                    Atomics.add(words, counted, 1);
                }
            }
        }
    };
    const identities = identity?.identities;
    /**
     * Whether side `id` (an end's word) is held by a thread still live: one of no
     * identity always is, as is one whose table this side cannot ask.
     *
     * @param {number} id
     */
    const live = id=>id !== 0 && (id < 0 || identities === undefined || identities.live(id));
    /**
     * The side's end, taken from no one or from an identity said gone (whose
     * call under way is waited out); one held by another, live or fenced with
     * its repairs to come, is refused: two openings of one side would split it.
     * An opening of no identity takes its number from the counter.
     */
    const guard = openEnd(words, side, OPENINGS, identity,
        `lending: the ${side === LENDER ? 'lender' : 'borrower'}`);
    /**
     * Whether this side was closed, then its fence: every call's first. Its
     * end needs no look of its own - it is taken over only from an identity
     * fenced, and given up only as this side closes.
     */
    const check = ()=>{
        if (closed)
        {
            throw new Error('lending: this side is closed');
        }
        identity?.check();
    };
    /**
     * Inside a call that writes the lending's words, until `leave`: said in
     * this side's end first, then its fence and the end looked at - so a gone
     * of it, or a take-over, waits the call out before it goes on.
     */
    const enter = ()=>{
        if (closed)
        {
            throw new Error('lending: this side is closed');
        }
        guard.enter();
    };
    /** What this side's figures were as it closed. @type {LendingFigures | null} */
    let last = null;
    const sides = {
        /** The stash's lists made anew, every room free (`remakeStash`). */
        freshStash: ()=>createBuddy(stash, { memory, at: at + controlBytes(slots), fresh: true }),
        took: guard.took, enter, leave: guard.leave, words, stash, atOf, buddy, space,
        slots, BITS, bitCount, windowed, besideWindow, slotOf, slotOfLend, numberOf, moveFrom,
        finish, bytesNow, copyOut, copyFrom, pieceOf, check, live,
        eachPiece, roomBytesOf,
        listAt, listWords, roomInUse, lastPiece,
        /** @type {() => void} */
        end: ()=>{},
        /**
         * A side is finished (`id`, its identity's), stopped or not: fenced, a
         * call it was inside waited out (bounded), then the borrower - every lend
         * done, no claim left waiting on its read; or the lender - every lend not
         * being read done. The next lender gives back what is done. Whether `id` was a
         * side's; again, nothing more.
         *
         * @param {number} id
         */
        gone(id){
            check();
            const borrower = Atomics.load(words, BORROWER) === id;
            const lender = Atomics.load(words, LENDER) === id;
            if (identities === undefined || !borrower && !lender || id === identity?.id)
            {
                return false;
            }
            identities.fence(id);
            leftEnd(words, borrower ? BORROWER : LENDER, id, identities);
            finish(borrower ? OUT : NOT_READ);
            return true;
        },
        /** How many lends are out: neither done nor taken back. */
        outstanding(){
            if (last !== null)
            {
                return last.outstanding;
            }
            let out = 0;
            for (let w = 0; w < bitCount; w++)
            {
                for (let bits = Atomics.load(words, BITS + w); bits !== 0; bits &= bits - 1)
                {
                    const slot = w * 32 + 31 - Math.clz32(bits & -bits);
                    const state = slot < slots ? Atomics.load(words, slotOf(slot) + STATE)
                        & STATE_BITS : FREE;
                    out += state !== FREE && state !== DONE ? 1 : 0;
                }
            }
            return out;
        },
        /**
         * The lends out, and what was lent, refused, stashed, waited for, lost,
         * withdrawn and dropped, the claims whose copy found no room; the waits by what
         * they were for, a read under way or room for a copy, each with its longest; the stash
         * less the rooms copies are read from and those held for a lend's copy. A
         * lend done counts as given back, as the lender's next lend gives it back.
         * `walked`: the entries of its index this side's walks met, its own
         * (`createLendIndex`). A side closed answers its last: its place may be another's.
         *
         * @param {number} walked
         * @returns {LendingFigures}
         */
        figures: walked=>{
            if (last !== null)
            {
                return { ...last, walked };
            }
            const waitsOf = (/** @type {number} */ kind)=>({
                count: Atomics.load(words, kind + W_COUNT) >>> 0,
                ms: Atomics.load(words, kind + W_MS) >>> 0,
                msPeak: Atomics.load(words, kind + W_LONGEST) >>> 0,
                msPeakBytes: Atomics.load(words, kind + W_LONGEST_BYTES) >>> 0 });
            let outstanding = 0;
            let held = 0;
            for (let w = 0; w < bitCount; w++)
            {
                for (let bits = Atomics.load(words, BITS + w); bits !== 0; bits &= bits - 1)
                {
                    const slot = w * 32 + 31 - Math.clz32(bits & -bits);
                    if (slot >= slots)
                    {
                        break;
                    }
                    const s = slotOf(slot);
                    const state = Atomics.load(words, s + STATE) & STATE_BITS;
                    outstanding += state !== FREE && state !== DONE ? 1 : 0;
                    // Only a copy read from the stash, or a room held for one, holds it.
                    held += roomInUse(s, state) ? roomBytesOf(s) : 0;
                }
            }
            return { outstanding, lent: Atomics.load(words, HEAD) >>> 0,
                refused: Atomics.load(words, REFUSED) >>> 0,
                stashed: Atomics.load(words, STASHED_COUNT) >>> 0,
                waited: Atomics.load(words, WAITED) >>> 0,
                waitedMs: Atomics.load(words, WAITED_MS) >>> 0,
                waitedFor: { read: waitsOf(FOR_READ), room: waitsOf(FOR_ROOM) },
                timedOut: Atomics.load(words, TIMED_OUT) >>> 0,
                lostBegins: Atomics.load(words, LOST_BEGINS) >>> 0,
                withdrawn: Atomics.load(words, WITHDRAWN) >>> 0,
                dropped: Atomics.load(words, DROPPED) >>> 0,
                pieced: Atomics.load(words, PIECED) >>> 0,
                piecedBytes: (Atomics.load(words, PIECED_GRAINS) >>> 0) * GRAIN,
                roomsGivenUp: Atomics.load(words, GIVEN_UP) >>> 0,
                stashMost: (Atomics.load(words, HELD_MOST) >>> 0) * GRAIN,
                stashLongest: (Atomics.load(words, LONGEST) >>> 0) * GRAIN,
                roomless: Atomics.load(words, ROOMLESS) >>> 0,
                idleWalks: Atomics.load(words, IDLE_WALKS) >>> 0,
                walked, stashFree: stash - held };
        },
    };
    const unrepair = identity === undefined ? ()=>{} : identity.identities.onGone(identity.id,
        id=>{
            sides.gone(id);
        }, false, 'an end of a lending');
    /**
     * This side ended of its own: its repair taken off the identity's table and
     * its end given up, so the next opening takes it and the lending's range
     * may go back to its memory's owner.
     */
    sides.end = ()=>{
        last = sides.figures(0);
        closed = true;
        unrepair();
        guard.release();
    };
    return sides;
}

/**
 * The lending side: one thread.
 *
 * @param {LendingMemory} lending @param {LendSource} source
 * @param {{ identity: import('./identity.js').Identity | undefined, waitLimitMs?: number,
 *     beforeWait?: () => void }} options  `identity`:
 *     this thread's, whose fence every call checks; `beforeWait`: called before a claim waits for
 *     a lend with no room still lent, so the caller sends what it has not sent yet - that lend
 *     among it
 */
export function openLender(lending, source, { identity, waitLimitMs = 10_000,
    beforeWait = ()=>{} })
{
    const sides = openSides(lending, source, identity, LENDER);
    const { words, stash, atOf, buddy, space, slots, BITS, bitCount, slotOf,
        slotOfLend, numberOf, moveFrom, pieceOf, bytesNow, check, enter, leave, eachPiece,
        listAt, listWords, roomInUse, lastPiece, windowed, besideWindow, copyFrom,
        roomBytesOf } = sides;
    // Taken from a lender said gone: what it lent and no one is reading is done,
    // as its gone makes it where an opening of the lending runs that; then the
    // stash's lists made again from the slots (`remakeStash`, below).
    if (sides.took !== 0)
    {
        sides.finish(NOT_READ);
        // It may have ended in a wait for room, which no one is in now.
        Atomics.store(words, ROOM_SLEEPS, 0);
    }
    /** A refusal counted: the caller copies. */
    const refuse = ()=>{
        Atomics.add(words, REFUSED, 1);
        return -1;
    };
    /**
     * Which bit words have a slot in use, a bit a word: this lender's alone, as
     * only the lender sets or clears a slot's bit - so its walks of the slots in
     * use pass over the words that have none. Made from the bits as it opens;
     * for the same reason the lender reads the bits themselves plain.
     */
    const inUse = new Int32Array(Math.ceil(bitCount / 32));
    for (let w = 0; w < bitCount; w++)
    {
        if (Atomics.load(words, BITS + w) !== 0)
        {
            inUse[w >>> 5] |= 1 << (w & 31);
        }
    }
    /** Slot `slot`'s bit set: in use. @param {number} slot */
    const setBit = slot=>{
        Atomics.or(words, BITS + (slot >>> 5), 1 << (slot & 31));
        inUse[slot >>> 10] |= 1 << ((slot >>> 5) & 31);
    };
    /** Slot `slot`'s bit cleared: free. @param {number} slot */
    const clearBit = slot=>{
        const w = slot >>> 5;
        const bit = 1 << (slot & 31);
        if ((Atomics.and(words, BITS + w, ~bit) & ~bit) === 0)
        {
            inUse[w >>> 5] &= ~(1 << (w & 31));
        }
    };
    /** The first bit word in use from `from` on, wrapping; -1 where none is. @param {number} from */
    const nextInUse = from=>{
        const first = from >>> 5;
        for (let u = 0; u <= inUse.length; u++)
        {
            const index = (first + u) % inUse.length;
            // The summary word `from` is in: its words from `from` on, then, come
            // round again, those before it.
            const ws = u === 0 ? inUse[index] & (-1 << (from & 31))
                : u === inUse.length ? inUse[index] & ~(-1 << (from & 31)) : inUse[index];
            if (ws !== 0)
            {
                return index * 32 + 31 - Math.clz32(ws & -ws);
            }
        }
        return -1;
    };
    /** The frame slot `s`'s lend begins in, by its words. @param {number} s */
    const firstFrame = s=>words[s + ADDRESS_HIGH] * 65536 + (words[s + ADDRESS] >>> 16);
    /** The frame its last byte lies in. @param {number} s */
    const lastFrame = s=>firstFrame(s)
        + (((words[s + ADDRESS] & 0xffff) + words[s + LENGTH] - 1) >>> 16);
    /** The frames of `[address, address + length)` pinned. @param {number} address @param {number} length */
    const pinned = (address, length)=>{
        const last = address + length - 1;
        // No division below 4 GiB: its quotient, not whole, is a number made.
        const first = address <= 0xffffffff ? address >>> 16 : Math.floor(address / 65536);
        return /** @type {NonNullable<typeof space>} */ (space).pinFrames(first,
            (last <= 0xffffffff ? last >>> 16 : Math.floor(last / 65536)) - first + 1);
    };
    /** Lets go of slot `s`'s pin where it holds one. @param {number} s */
    const letGo = s=>{
        if ((words[s + FLAGS] & PINNED) !== 0)
        {
            words[s + FLAGS] &= ~PINNED;
            // By number of frame: an address past 2^30 is a number V8 makes on the heap a call.
            const first = firstFrame(s);
            space?.releaseFrames(first, lastFrame(s) - first + 1, words[s + EPOCH]);
        }
    };
    /**
     * Slot `slot`'s lend given back where it is done: its pin let go of, the
     * slot free with its room kept for the next lend in it, and its bit
     * cleared. A slot in use and free is one a lender that died left in the
     * middle of a lend: given back the same.
     *
     * @param {number} slot
     */
    const giveBack = slot=>{
        const s = slotOf(slot);
        const word = Atomics.load(words, s + STATE);
        const state = word & STATE_BITS;
        if (state !== DONE && state !== FREE)
        {
            return;
        }
        letGo(s);
        if (state === DONE)
        {
            Atomics.store(words, s + STATE, (word & ~STATE_BITS) | FREE);
        }
        clearBit(slot);
        unindex(slot);
    };
    /**
     * The first `count` pieces of the list at `room` given back, each grain of it after its own.
     *
     * @param {number} room @param {number} count
     */
    const givePieces = (room, count)=>{
        let grain = room;
        let list = listAt(grain);
        for (let k = 0; k < count; k++)
        {
            const n = 2 * (k % LIST_PIECES);
            if (n === 0 && k > 0)
            {
                const next = listWords()[list + LIST_NEXT] - 1;
                buddy.give(grain, GRAIN);
                grain = next;
                list = listAt(grain);
            }
            buddy.give(listWords()[list + n], grainsOf(listWords()[list + n + 1]));
        }
        buddy.give(grain, GRAIN);
    };
    /**
     * Slot `s`'s room given back to the stash's lists: its word cleared first,
     * so a lender that dies between leaves a room recorded nowhere, never one given
     * twice - which the next lender's `remakeStash` finds free.
     *
     * @param {number} s
     */
    const giveRoom = s=>{
        const room = words[s + ROOM];
        const count = words[s + PIECES];
        Atomics.store(words, s + ROOM, 0);
        Atomics.store(words, s + PIECES, 0);
        if (room > 0)
        {
            count > 0 ? givePieces(room - 1, count) : buddy.give(room - 1, words[s + ROOM_BYTES]);
        }
    };
    /**
     * Every room not in use (`roomInUse`) given back to the stash's lists: a claim or
     * a lend that takes a room found none. Only a lend stashed - its copy there, or
     * being read from there - or one lent with its room still lent holds its room; any
     * other slot's is idle, as the borrower reads a slot's room only once it moved the
     * lend from STASHED, and a state moved to STASHED is the lender's own store. A held
     * room seen lent and begun meanwhile is kept to the next walk: it is read by no one.
     *
     * A walk finds something only where a room went idle since the last: a copy no
     * longer read (`UNSTASHED` moved) or a room this lender took for a copy whose
     * lend the borrower began first (`idleSince`). Otherwise it is skipped, so a
     * claim that finds no room again and again costs no walk of the slots.
     */
    /** `UNSTASHED` as the last walk read it: none yet, so the first walks. */
    let unstashedSeen = -1;
    /** A room taken for a copy and left idle since the last walk. */
    let idleSince = false;
    const giveIdleRooms = ()=>{
        const now = Atomics.load(words, UNSTASHED);
        if (now === unstashedSeen && !idleSince)
        {
            return;
        }
        unstashedSeen = now;
        idleSince = false;
        Atomics.add(words, IDLE_WALKS, 1);
        for (let slot = 0; slot < slots; slot++)
        {
            const s = slotOf(slot);
            if (!roomInUse(s, Atomics.load(words, s + STATE) & STATE_BITS))
            {
                giveRoom(s);
            }
        }
    };
    /**
     * The lends done in the slots of bit word `w` given back; where `keep`, the
     * first one found kept for the lend that looks - its pin let go of, its bit
     * left set, no change but its next state - and answered, else -1.
     *
     * @param {number} w @param {boolean} keep
     */
    const giveBackWord = (w, keep)=>{
        let kept = -1;
        for (let bits = words[BITS + w]; bits !== 0; bits &= bits - 1)
        {
            const slot = w * 32 + 31 - Math.clz32(bits & -bits);
            if (slot >= slots)
            {
                break;
            }
            if (keep && kept < 0 && (Atomics.load(words, slotOf(slot) + STATE) & STATE_BITS)
                === DONE)
            {
                letGo(slotOf(slot));
                kept = slot;
                continue;
            }
            giveBack(slot);
        }
        return kept;
    };
    /** Every lend done given back. */
    const giveBackAll = ()=>{
        for (let w = 0; w < bitCount; w++)
        {
            giveBackWord(w, false);
        }
    };
    /**
     * A room of the stash for `length` bytes in slot `slot`, whose own room is idle:
     * the one it keeps where that holds them in at most twice their grains - no change
     * to the stash's lists - else one placed, recorded in the slot at once, its old room
     * given back first; with
     * `pieced`, where no one room holds them, pieces (`piecesIn`). The room's offset,
     * or -1 where the stash has none.
     *
     * @param {number} slot @param {number} length @param {boolean} pieced
     */
    const roomFor = (slot, length, pieced)=>{
        const s = slotOf(slot);
        const grains = grainsOf(length);
        // A room kept for the next lend that fits it, but not one far larger: a placed room
        // wastes less than a grain (the buddy gives the rest of its block back), so a short
        // lend in a long idle room - a room taken and held, or a copy not yet read - would
        // hold the stash a placed one leaves free. Twice keeps the steady state of lends of
        // one size, or sizes within a factor of two, off the lists.
        const kept = words[s + ROOM_BYTES];
        if (words[s + ROOM] > 0 && words[s + PIECES] === 0 && kept >= grains
            && kept <= 2 * grains)
        {
            return words[s + ROOM] - 1;
        }
        giveRoom(s);
        const room = buddy.place(grains, stash, 1);
        if (room >= 0)
        {
            Atomics.store(words, s + ROOM_BYTES, grains);
            Atomics.store(words, s + ROOM, room + 1);
            noteHeld(grains);
            return room;
        }
        const list = pieced ? piecesIn(slot, length) : -1;
        Atomics.add(words, PIECED, list < 0 ? 0 : 1);
        return list;
    };
    /**
     * The rooms held for lends not begun given back for a copy of `bytes` that waited and found
     * none: only the thread that waits can give them. The lends stay, read where they lie: a reader
     * finds one by its range, and would take newer bytes for those of a lend withdrawn. Its own
     * claim looks for a room again. False, none given, where `bytes` are not there even so.
     *
     * @param {number} bytes
     */
    const giveUpHeld = bytes=>{
        let free = stash - buddy.used();
        for (let pass = 0; pass < 2; pass++)
        {
            for (let slot = 0; slot < slots; slot++)
            {
                const s = slotOf(slot);
                if ((words[s + FLAGS] & ROOM_HELD) === 0 || words[s + ROOM] === 0
                    || (Atomics.load(words, s + STATE) & STATE_BITS) !== LENT)
                {
                    continue;
                }
                if (pass === 0)
                {
                    free += roomBytesOf(s);
                    continue;
                }
                words[s + FLAGS] &= ~ROOM_HELD;
                giveRoom(s);
                Atomics.add(words, GIVEN_UP, 1);
            }
            if (free < bytes)
            {
                return false;
            }
        }
        return true;
    };
    /**
     * `roomFor` one room, and where the stash has none, once more after every idle
     * room went back to its lists (`giveIdleRooms`) - pieces only then, where one
     * room may be had.
     *
     * @param {number} slot @param {number} length @param {boolean} pieced
     */
    const roomOrIdle = (slot, length, pieced)=>{
        const room = roomFor(slot, length, false);
        if (room >= 0)
        {
            return room;
        }
        giveIdleRooms();
        return roomFor(slot, length, pieced);
    };
    /**
     * A room of pieces for a lend of `length` in free slot `slot`, where no one room
     * holds it: the largest block free taken each time, as much of the lend as it holds,
     * so the pieces are as few as the stash's free blocks allow; their list in grains of its
     * own, the first recorded in the slot as one room is. The list's offset, or -1, nothing
     * kept, where the stash holds less.
     *
     * @param {number} slot @param {number} length
     */
    const piecesIn = (slot, length)=>{
        const s = slotOf(slot);
        const list = buddy.place(GRAIN, stash, 1);
        if (list < 0)
        {
            return -1;
        }
        // Fewer free than it needs: not taken piece by piece only to be given back.
        if (stash - buddy.used() < grainsOf(length))
        {
            buddy.give(list, GRAIN);
            return -1;
        }
        let lies = listAt(list);
        let count = 0;
        for (let done = 0; done < length; count++)
        {
            const n = 2 * (count % LIST_PIECES);
            const more = n === 0 && count > 0 ? buddy.place(GRAIN, stash, 1) : 0;
            const piece = Math.min(buddy.largest(), length - done);
            const offset = more >= 0 && piece > 0 ? buddy.place(grainsOf(piece), stash, 1) : -1;
            if (offset < 0)
            {
                more > 0 && buddy.give(more, GRAIN);
                givePieces(list, count);
                return -1;
            }
            if (n === 0 && count > 0)
            {
                listWords()[lies + LIST_NEXT] = more + 1;
                lies = listAt(more);
            }
            listWords()[lies + n] = offset;
            listWords()[lies + n + 1] = piece;
            done += piece;
        }
        Atomics.add(words, PIECED_GRAINS, grainsOf(length) / GRAIN);
        noteHeld(grainsOf(length));
        Atomics.store(words, s + ROOM_BYTES, GRAIN);
        Atomics.store(words, s + PIECES, count);
        Atomics.store(words, s + ROOM, list + 1);
        return list;
    };
    /** A room of `bytes` just taken: the most held at once, and the longest. @param {number} bytes */
    const noteHeld = bytes=>{
        const held = buddy.used() / GRAIN;
        held > words[HELD_MOST] && Atomics.store(words, HELD_MOST, held);
        bytes / GRAIN > words[LONGEST] && Atomics.store(words, LONGEST, bytes / GRAIN);
    };
    /** A slot no lend is in: its index, or -1 where every one is in use. */
    const freeSlot = ()=>{
        const hint = words[HINT];
        for (let k = 0; k < bitCount; k++)
        {
            const w = (hint + k) % bitCount;
            const bits = words[BITS + w];
            if (bits !== -1)
            {
                const free = ~bits;
                words[HINT] = w;
                return w * 32 + 31 - Math.clz32(free & -free);
            }
        }
        return -1;
    };
    /**
     * The stash's lists made again from the slots, the one record of which rooms are
     * taken, by a lender that took the side from one said gone: that one may have
     * stopped anywhere - inside a change of the lists, between a room placed and its
     * record in the slot, between a record cleared and its room given back - so its
     * lists are not trusted. The take-over made every lend not being read done: only
     * a copy being read keeps its room, placed where it lies; every other slot's
     * room, idle, is dropped. A borrower that finishes meanwhile leaves its room
     * placed and idle, given back as any.
     */
    const remakeStash = ()=>{
        sides.freshStash();
        /** @param {number} offset @param {number} length */
        const keep = (offset, length)=>{
            if (!buddy.placeAt(offset, length, 1))
            {
                throw new Error(`lending: a copy being read at ${offset} of the stash, ${length}`
                    + ' bytes, crosses another: the slots\' records are broken');
            }
        };
        for (let slot = 0; slot < slots; slot++)
        {
            const s = slotOf(slot);
            const room = words[s + ROOM];
            if ((Atomics.load(words, s + STATE) & STATE_BITS) === READING_STASHED && room > 0)
            {
                for (let k = 0, list = listAt(room - 1); k < words[s + PIECES]; k++)
                {
                    const n = 2 * (k % LIST_PIECES);
                    if (n === 0 && k > 0)
                    {
                        const next = listWords()[list + LIST_NEXT] - 1;
                        keep(next, GRAIN);
                        list = listAt(next);
                    }
                    keep(listWords()[list + n], grainsOf(listWords()[list + n + 1]));
                }
                keep(room - 1, words[s + ROOM_BYTES]);
                continue;
            }
            Atomics.store(words, s + ROOM, 0);
            Atomics.store(words, s + PIECES, 0);
        }
    };
    if (sides.took !== 0)
    {
        remakeStash();
    }
    /** The lends in use, by where they start (`createLendIndex`): for `claim` and `outOver`. */
    const { index, unindex, each, walked } = createLendIndex(slots);
    for (let slot = 0; slot < slots; slot++)
    {
        const s = slotOf(slot);
        if ((Atomics.load(words, BITS + (slot >>> 5)) & (1 << (slot & 31))) !== 0
            && (Atomics.load(words, s + STATE) & STATE_BITS) !== FREE)
        {
            index(slot, addressOf(words, s), words[s + LENGTH]);
        }
    }
    /**
     * Whether a lend is being read where it was lent by a borrower still live: a
     * close would wait for it. One read from the stash reads nothing of the range.
     */
    const readsOut = ()=>{
        if (!sides.live(Atomics.load(words, BORROWER)))
        {
            return false;
        }
        for (let slot = 0; slot < slots; slot++)
        {
            if ((Atomics.load(words, slotOf(slot) + STATE) & STATE_BITS) === READING)
            {
                return true;
            }
        }
        return false;
    };
    // Whether the walk under way (a claim, an outOver) is inside (`enter`): from its
    // first store on, so a walk that changes nothing says nothing.
    let walking = false;
    /** The walk under way inside, where it is not yet: before each of its stores. */
    const write = ()=>{
        if (!walking)
        {
            enter();
            walking = true;
        }
    };
    /** The walk under way out of its `enter`, where it went inside (`write`). */
    const walkEnds = ()=>{
        if (walking)
        {
            walking = false;
            leave();
        }
    };
    /**
     * Slot `s`'s lend, in `state`, which reads its range in place no more, let go of with
     * its entry in the index: a lend done its pin let go of as a claim lets go of one it
     * meets, so a walk that drops it leaves nothing pinned until its slot is given back.
     * A lend stashed keeps what it holds (its pin went as it was stashed, its room is
     * read); one withdrawn or given back let go of everything then. True, for `each`.
     *
     * @param {number} s @param {number} state
     */
    const letGoOut = (s, state)=>{
        if (state === DONE && (words[s + FLAGS] & PINNED) !== 0)
        {
            write();
            letGo(s);
        }
        return true;
    };
    /** `claim`'s walk: each lend the index finds over the range made safe to write over. @param {number} address @param {number} length */
    const claimIn = (address, length)=>each(address, length, claimSlot);
    /** Where `outOver` puts what it finds: the caller's array, and how many it holds. */
    let found = NO_FOUND;
    let foundCount = 0;
    /**
     * The lend in slot `slot` put in `found`, with its address and length, where it is
     * out over `[address, address + length)` and read there: lent or being read in
     * place - not stashed, which reads the stash, nor done or withdrawn. Whether it
     * reads its range in place no more (`readsInPlace`), so the index lets it go.
     *
     * @param {number} slot @param {number} address @param {number} length
     */
    const outSlot = (slot, address, length)=>{
        const s = slotOf(slot);
        const word = Atomics.load(words, s + STATE);
        if (!readsInPlace(word & STATE_BITS))
        {
            return letGoOut(s, word & STATE_BITS);
        }
        const from = addressOf(words, s);
        const lent = words[s + LENGTH];
        if (from < address + length && from + lent > address)
        {
            found[3 * foundCount] = (word >>> 3) * slots + slot;
            found[3 * foundCount + 1] = from;
            found[3 * foundCount + 2] = lent;
            foundCount++;
        }
        return false;
    };
    /** Whether the claim under way waits for the reads it meets (`claim`'s `wait`). */
    let waiting = true;
    /** When that claim ends its waits, one time for all the lends it meets; 0 before the first. */
    let claimUntil = 0;
    /** The lends the claim under way leaves reading its range in place. */
    let left = 0;
    /**
     * The lend of `lent` bytes from `from` in slot `slot`, not begun as it was looked at, copied
     * into a room of the stash and pointed there: `STASHED`; `LENT` where the stash has no room
     * for it; else the state the borrower moved it to meanwhile.
     *
     * @param {number} slot @param {number} from @param {number} lent @param {number} lendNumber
     */
    const stashLend = (slot, from, lent, lendNumber)=>{
        const s = slotOf(slot);
        // A room for the copy now - or the one held since the lend - idle as the
        // borrower may begin meanwhile; the bytes first, the state after: a borrower
        // that finds it stashed finds them whole. One that began first reads in
        // place, and the room stays idle in the slot.
        const flags = words[s + FLAGS];
        const room = (flags & ROOM_HELD) !== 0 ? words[s + ROOM] - 1
            : roomOrIdle(slot, lent, (flags & MAY_PIECE) !== 0);
        if (room < 0)
        {
            return LENT;
        }
        eachPiece(s, stashPiece.at(from, words[s + EPOCH]));
        if (moveFrom(s, lendNumber, 1 << LENT, STASHED) === LENT)
        {
            Atomics.add(words, STASHED_COUNT, 1);
            letGo(s);
            return STASHED;
        }
        idleSince = true;
        // Begun meanwhile, or done: only the lender takes the slot for another lend.
        return Atomics.load(words, s + STATE) & STATE_BITS;
    };
    /**
     * Waits for room for the copy of a lend not begun, tried again at each lend done: the
     * borrower gives rooms back as it goes, long before it comes to this one, which may be the
     * last it was sent. The state the lend is in then: `STASHED`, or what the borrower moved it
     * to; `LENT` still where the time ran out; `FREE` where its slot is another lend's.
     *
     * @param {number} slot @param {number} from @param {number} lent @param {number} lendNumber
     * @param {number} deadline
     */
    const waitForRoom = (slot, from, lent, lendNumber, deadline)=>{
        const s = slotOf(slot);
        let gaveUp = false;
        Atomics.add(words, ROOM_SLEEPS, 1);
        try
        {
            for (;;)
            {
                const seen = Atomics.load(words, ROOM_BELL);
                const word = Atomics.load(words, s + STATE);
                if (word !== (lendNumber | LENT))
                {
                    // Another lend's where what this thread served took it back and lent again.
                    return (word & ~STATE_BITS) === lendNumber ? word & STATE_BITS : FREE;
                }
                const state = lent <= stash ? stashLend(slot, from, lent, lendNumber) : LENT;
                if (state !== LENT)
                {
                    return state;
                }
                // The last resort once: a lend made ahead was promised its room, so it is not taken
                // while a read may yet bring some.
                const until = gaveUp ? deadline : Math.min(deadline, deadlineOf(HELD_MS));
                if (waitFor(words, ROOM_BELL, seen, ROOM_SLEEPS, until) === 'timed-out')
                {
                    if (gaveUp || until === deadline)
                    {
                        return LENT;
                    }
                    gaveUp = true;
                    lent <= stash && giveUpHeld(grainsOf(lent));
                }
            }
        }
        finally
        {
            Atomics.sub(words, ROOM_SLEEPS, 1);
        }
    };
    /** What a claim that found no room for its copy says of the stash. */
    const roomWanted = ()=>{
        const { stashFree, outstanding } = sides.figures(0);
        return `not begun, and no room for its copy: ${stashFree} bytes of a stash of ${stash}`
            + ` hold no copy, ${Math.max(0, buddy.largest())} of them in one stretch, of`
            + ` ${outstanding} lends not read`;
    };
    /**
     * Lend in slot `slot` made safe to write `[address, address + length)` over,
     * where it reaches into it: or, where the claim does not wait, counted in `left`
     * where it still reads the range in place. Whether it reads its range in place no
     * more (`readsInPlace`), so the index lets it go.
     *
     * @param {number} slot @param {number} address @param {number} length
     */
    const claimSlot = (slot, address, length)=>{
        const s = slotOf(slot);
        const word = Atomics.load(words, s + STATE);
        const lendNumber = word & ~STATE_BITS;
        let state = word & STATE_BITS;
        const from = addressOf(words, s);
        const lent = words[s + LENGTH];
        if (state === FREE || from >= address + length || from + lent <= address)
        {
            return !readsInPlace(state) && letGoOut(s, state);
        }
        let roomless = false;
        if (state === LENT)
        {
            write();
            state = stashLend(slot, from, lent, lendNumber);
            if (state === STASHED)
            {
                return true;
            }
            if (state === LENT)
            {
                roomless = true;
                Atomics.add(words, ROOMLESS, 1);
            }
        }
        // One whose copy found no room waits for room, or for its read where that comes first:
        // its unsent batch sent before, so a lend not sent is never waited on.
        if (state === READING || state === LENT)
        {
            if (!waiting)
            {
                left++;
                return false;
            }
            // Where it may not block, refused before the batch is sent: no wait follows.
            if (!mayBlock())
            {
                const why = roomless ? 'with no room for its copy' : 'being read';
                throw new CannotWait(`lending: a claim of ${lent} bytes at ${from}, its lend`
                    + ` ${why}`, 'a claim from a thread that may block, or one that does not'
                    + ' wait; the range is not to be written');
            }
            write();
            if (state === LENT)
            {
                beforeWait();
            }
            Atomics.add(words, WAITED, 1);
            const started = clock.now();
            try
            {
                const deadline = claimUntil ||= deadlineOf(waitLimitMs);
                if (state === LENT)
                {
                    state = waitForRoom(slot, from, lent, lendNumber, deadline);
                    if (state === STASHED || state === FREE)
                    {
                        return state === STASHED;
                    }
                }
                while (state === READING || state === LENT)
                {
                    const waited = waitFor(words, s + STATE, lendNumber | state, SLEEPS, deadline);
                    state = Atomics.load(words, s + STATE) & STATE_BITS;
                    if (waited === 'timed-out' && (state === READING || state === LENT))
                    {
                        Atomics.add(words, TIMED_OUT, 1);
                        throw new LendTimedOut(from, lent, waitLimitMs, state === READING
                            ? 'its borrower reads it where it lies' : roomWanted());
                    }
                }
            }
            finally
            {
                const elapsed = Math.max(0, Math.round(clock.now() - started));
                Atomics.add(words, WAITED_MS, elapsed);
                const kind = roomless ? FOR_ROOM : FOR_READ;
                Atomics.add(words, kind + W_COUNT, 1);
                Atomics.add(words, kind + W_MS, elapsed);
                if (elapsed > Atomics.load(words, kind + W_LONGEST))
                {
                    Atomics.store(words, kind + W_LONGEST, elapsed);
                    Atomics.store(words, kind + W_LONGEST_BYTES, lent);
                }
            }
        }
        return letGoOut(s, state);
    };
    /**
     * Copies the lend from `from` into a piece of its room - `offset` of the stash,
     * `length` bytes of the lend from `at` - run by run where it lies; made once,
     * `from` set before each claim's copy, so a copy makes no closure.
     */
    const stashPiece = {
        from: 0,
        epoch: 0,
        /** @param {number} from @param {number} epoch */
        at(from, epoch){
            stashPiece.from = from;
            stashPiece.epoch = epoch;
            return stashPiece.copy;
        },
        /** @param {number} offset @param {number} length @param {number} at */
        copy: (offset, length, at)=>{
            const into = atOf(offset);
            const from = stashPiece.from + at;
            for (let done = 0; done < length;)
            {
                const where = pieceOf(from + done, from + length, stashPiece.epoch);
                const run = lastPiece.length;
                if (lastPiece.bytes.byteOffset > 0)
                {
                    copyFrom(lastPiece.bytes, where, run, bytesNow(into + length), into + done);
                }
                else
                {
                    // The one memory, seen as far as the room, which may lie past the bytes, and
                    // a copy past a view's end is cut short without a word.
                    bytesNow(Math.max(into + length, where + run))
                        .copyWithin(into + done, where, where + run);
                }
                done += run;
            }
        },
    };
    /**
     * The rooms `takeRoom` handed out, by where they lie in the memory: the slot of the
     * lend each one is (stashed from its taking, its number known to no one until it is
     * lent), and whether it was lent. One lent stays until another room is taken there,
     * so a second lend of it is refused, and a lend of it taken back finds it. One given back
     * unlent keeps its record, of slot -1, for the next room there: a room taken makes its view.
     *
     * @type {Map<number, { slot: number, number: number, length: number, lent: boolean,
     *     buffer: ArrayBufferLike }>}
     */
    const rooms = new Map();
    /** A room `takeRoom` handed out that `view` starts, or undefined. @param {ArrayBufferView} view */
    const roomOf = view=>{
        if (rooms.size === 0 || !isShared(view.buffer))
        {
            return undefined;
        }
        const room = rooms.get(view.byteOffset);
        // One of the memory's buffers, whichever the view was made over.
        return room !== undefined && room.slot >= 0 && (view.buffer === room.buffer
            || isBufferOf(holderOf(lending.memory), view.buffer)) ? room
            : undefined;
    };
    /** A room lent once more: refused, its bytes its borrower's or given back. */
    const lentAgain = ()=>new Error('lending: a room lent again: a room taken is lent once and'
        + ' written no more');
    /**
     * Room `room`, taken and not lent, given back: a lend nobody will read, dropped as a
     * withdrawn one is. Inside the caller's `enter`.
     *
     * @param {NonNullable<ReturnType<typeof roomOf>>} room
     */
    const dropTaken = room=>{
        moveFrom(slotOf(room.slot), room.number, NOT_READ, DONE);
        Atomics.add(words, DROPPED, 1);
        giveBack(room.slot);
    };
    /**
     * Room `room` lent, its first `length` bytes: the lend it is from its taking, no copy.
     * A second lend of it is refused - its bytes are its borrower's, or given back.
     *
     * @param {NonNullable<ReturnType<typeof roomOf>>} room @param {number} length
     */
    const lendRoom = (room, length)=>{
        if (room.lent)
        {
            throw lentAgain();
        }
        if (length > room.length)
        {
            throw new RangeError(`lending: ${length} bytes lent of a room of ${room.length}`);
        }
        enter();
        try
        {
            // Read by the borrower once the lend reaches it, which publishes it.
            words[slotOf(room.slot) + LENGTH] = length;
            room.lent = true;
            return (room.number >>> 3) * slots + room.slot;
        }
        finally
        {
            leave();
        }
    };
    const self = {
        /**
         * A lend of `[address, address + length)`, the bytes as they are now to
         * be read later: what names it to the borrower (its slot and its number
         * there, a safe integer below 2^49, its own for 2^29 lends of its slot);
         * or -1, counted, where no slot is free or the frames would not pin: then
         * the caller copies. It takes no room of the stash, so the lends out are not
         * bounded by it, nor a lend's length: a claim takes a room for its copy
         * where it needs one. A lend left unread holds its own slot only. Makes
         * nothing.
         *
         * `bytes`: the bytes, `length` of them (the stash at most), lie in no memory
         * the lending reaches (a thread's own): copied into a room at the lend, the
         * lend stashed from its start - no range of the memory is lent, so none is
         * pinned or claimed, and `address` names nothing (0); -1, counted, where the
         * stash has no room for them.
         *
         * `pieces`: where no one room of the stash holds the lend's copy, a claim makes
         * its room a list of pieces (`piecesIn`), one lend all the same; its borrower
         * reads it stashed in pieces, in order (`borrow`, `copyInto`).
         *
         * A room `takeRoom` handed out, as `bytes` (the room or a part of it from its start):
         * lent where it lies, no copy, as a lend of bytes copied there would be - once.
         *
         * `room`: for a lend made ahead of need, the room for its copy taken at the lend
         * (of pieces with `pieces`), so a claim of it never finds none and never waits but
         * for a read begun; -1, counted, where the stash has no room for it, as for
         * `bytes`. The room is held while the lend is lent, and idle as any copy's once
         * it is read, begun, done, withdrawn, or ended by a close or a side said gone.
         *
         * @param {number} address @param {number} length
         * @param {{ bytes?: Uint8Array, pieces?: boolean, room?: boolean }} [options]
         */
        lend(address, length, options){
            const own = options?.bytes;
            if (own !== undefined && own !== NO_COPY && (!(own instanceof Uint8Array)
                || own.length !== length || address !== 0))
            {
                throw new TypeError(`lending: a lend of bytes of ${String(own?.length)}: a byte`
                    + ' array, their length and the address 0');
            }
            const taken = own === undefined || own === NO_COPY ? undefined : roomOf(own);
            if (taken !== undefined)
            {
                return lendRoom(taken, length);
            }
            whole('lending', 'a length', length, 1, own === undefined ? 0x7fffffff : stash);
            endWithin(address, length);
            windowed && own === undefined && besideWindow(address, address + length);
            enter();
            try
            {
                // The lends done in a few bit words in use given back at each lend, the
                // look going round them; all where a lend is short.
                // The first done is this lend's slot, its bit set already.
                // A word once a lend: come round to where it began, the look ends, or it
                // would give back the slot it kept, not lent yet.
                const start = words[CURSOR];
                let cursor = start;
                let slot = -1;
                for (let k = 0, past = -1; k < LOOK_WORDS; k++)
                {
                    const w = nextInUse(cursor);
                    const from = (w - start + bitCount) % bitCount;
                    if (w < 0 || from <= past)
                    {
                        break;
                    }
                    past = from;
                    const kept = giveBackWord(w, slot < 0);
                    slot = slot < 0 ? kept : slot;
                    cursor = (w + 1) % bitCount;
                }
                words[CURSOR] = cursor;
                let fresh = slot < 0;
                slot = fresh ? freeSlot() : slot;
                // Bytes of a thread's own are copied now, and a lend with its room holds
                // one for its copy: their room taken at the lend.
                const held = own === undefined && options?.room === true;
                const roomy = own !== undefined || held;
                let room = slot < 0 ? -1 : roomy ? roomFor(slot, length, false) : 0;
                if (room < 0)
                {
                    // Short of a slot or a room: every lend done given back, and every
                    // idle room, then once more - in pieces for a held room that may.
                    giveBackAll();
                    giveIdleRooms();
                    slot = freeSlot();
                    fresh = true;
                    room = slot < 0 ? -1 : roomy ? roomFor(slot, length, false) : 0;
                    if (room < 0 && slot >= 0)
                    {
                        room = roomFor(slot, length, held && options?.pieces === true);
                    }
                    if (room < 0)
                    {
                        return refuse();
                    }
                }
                const s = slotOf(slot);
                if (own === undefined && space !== null && pinned(address, length) !== 'ok')
                {
                    // A room taken for it idle in the slot: the next walk gives it back.
                    idleSince ||= held;
                    return refuse();
                }
                // The epoch read after the pin: its pins are the frames' until a detach.
                words[s + EPOCH] = space === null ? 0 : space.epoch();
                // Indexed where it starts now: a slot kept from a lend done was where that
                // started. Bytes of a thread's own are in no range a claim reaches.
                if (own === undefined)
                {
                    index(slot, address, length);
                }
                else
                {
                    unindex(slot);
                    bytesNow(atOf(room) + length).set(own, atOf(room));
                }
                words[s + LENGTH] = length;
                words[s + ADDRESS] = address;
                // No division below 4 GiB: its quotient, not whole, is a number made.
                words[s + ADDRESS_HIGH] = address > 0xffffffff ? Math.floor(address / 2 ** 32) : 0;
                words[s + FLAGS] = (space !== null && own === undefined ? PINNED : 0)
                    | (options?.pieces === true ? MAY_PIECE : 0) | (held ? ROOM_HELD : 0);
                // The slot's next number: a free slot and one done keep the last. A plain
                // read: a slot free or done is this lender's alone, its state last stored by
                // it or seen by the load that found it so.
                const number = ((words[s + STATE] >>> 3) + 1) & NUMBER_MASK;
                // Its bit, then its state: a lender that dies between leaves a slot in
                // use and free, which the next gives back.
                if (fresh)
                {
                    setBit(slot);
                }
                // The bytes copied first, the state after: stored with a release.
                Atomics.store(words, s + STATE, (number << 3) | (own === undefined ? LENT
                    : STASHED));
                // A figure, this lender's alone to write: no fence of its own, the state's
                // store before it is the lend's.
                words[HEAD] = (words[HEAD] + 1) | 0;
                return number * slots + slot;
            }
            finally
            {
                leave();
            }
        },
        /**
         * A room of the stash for `length` bytes (the stash at most), taken now for bytes
         * the caller writes there in place of its own: `lend(0, n, { bytes })` of the room,
         * or of its first `n` bytes, lends it with no copy - once; the room is the lend's
         * from then, given back as any lend's is, and written no more. Taken and not lent,
         * it is the caller's until `dropRoom`, a close, or this side said gone. Null,
         * counted as a lend refused, where the stash has no room now: the caller writes its
         * own bytes and lends them, copied, as before.
         *
         * @param {number} length
         * @returns {Uint8Array | null}
         */
        takeRoom(length){
            whole('lending', 'a length', length, 1, stash);
            const lend = self.lend(0, length, ROOM_ALONE);
            if (lend < 0)
            {
                return null;
            }
            const slot = lend & (slots - 1);
            const at = atOf(words[slotOf(slot) + ROOM] - 1);
            const view = bytesKept(holderOf(lending.memory), at, length);
            const room = rooms.get(at);
            if (room === undefined)
            {
                rooms.set(at, { slot, number: numberOf(lend), length, lent: false,
                    buffer: view.buffer });
                return view;
            }
            room.slot = slot;
            room.number = numberOf(lend);
            room.length = length;
            room.lent = false;
            room.buffer = view.buffer;
            return view;
        },
        /**
         * A room `takeRoom` handed out and not lent given back to the stash: true; false
         * where `view` is no such room (its own bytes, or a room lent).
         *
         * @param {ArrayBufferView} view
         */
        dropRoom(view){
            const room = roomOf(view);
            if (room === undefined || room.lent)
            {
                return false;
            }
            enter();
            try
            {
                dropTaken(room);
                return true;
            }
            finally
            {
                room.slot = -1;
                // An old buffer of the memory is not held for a room nobody has.
                room.buffer = NO_BYTES.buffer;
                leave();
            }
        },
        /**
         * Whether `view` is a room `takeRoom` handed out and not lent: bytes a caller that
         * keeps a lend's bytes for later need not copy, as nothing but their lend writes
         * them. A room lent throws, as its lend would: asked before the lend, it fails what
         * would send it before anything goes.
         *
         * @param {ArrayBufferView} view
         */
        holdsRoom(view){
            const room = roomOf(view);
            if (room?.lent === true)
            {
                throw lentAgain();
            }
            return room !== undefined;
        },
        /**
         * The lends out over `[address, address + length)` that read it where it lies:
         * lent and not begun, or being read in place - found through the index `claim`
         * walks, not over every slot. Each is out until its borrower is done with it
         * or a claim stashes it; none where nothing reads the range in place, so a
         * write there needs no claim. `into` filled with three numbers a lend - the
         * lend, its address and its length - in no order, and their count answered,
         * numbers past them an earlier call's: the caller's array, never cut, as the
         * borrower's `over` takes it, so a question asked at every page a store traps
         * on makes nothing once the array held the most.
         *
         * @param {number} address @param {number} length @param {number[]} into
         */
        outOver(address, length, into){
            check();
            whole('lending', 'a length', length, 0, 0xffffffff);
            endWithin(address, length);
            if (!Array.isArray(into))
            {
                throw new TypeError('lending: outOver fills an array of numbers, the caller\'s');
            }
            found = into;
            foundCount = 0;
            try
            {
                each(address, length, outSlot);
            }
            finally
            {
                found = NO_FOUND;
                walkEnds();
            }
            return foundCount;
        },
        /**
         * Before anything on this side lets `[address, address + length)` be
         * written: every lend it overlaps made safe to write over - stashed where
         * not begun (a room taken for the copy), waited for where being read or
         * where the copy found no room, nothing where done. Throws `LendTimedOut`,
         * counted, where a read did not end in time: the range must not be written.
         * It looks at the lends that can reach into the range - for each size class
         * in use, those starting in the range's buckets of its size or the one
         * before - not at every lend out.
         *
         * `wait: false`: no read waited for, nothing sent, nothing refused on a thread
         * that may not block - what is not begun stashed all the same, and the lends
         * that still read the range in place counted. The range may be written where
         * that is 0; else it must not be written where it lies until those reads end
         * (`outOver`, `settled`, or a claim that waits), and the host that goes on
         * writes elsewhere.
         *
         * How many lends still read the range in place: 0 for a claim that waits.
         *
         * @param {number} address @param {number} length @param {{ wait?: boolean }} [options]
         */
        claim(address, length, options){
            check();
            whole('lending', 'a length', length, 0, 0xffffffff);
            endWithin(address, length);
            const wait = options?.wait ?? true;
            if (typeof wait !== 'boolean')
            {
                throw new TypeError(`lending: a claim's wait of ${String(wait)}: a boolean`);
            }
            waiting = wait;
            left = 0;
            const outer = claimUntil;
            claimUntil = 0;
            try
            {
                claimIn(address, length);
                return left;
            }
            finally
            {
                waiting = true;
                claimUntil = outer;
                walkEnds();
            }
        },
        /**
         * Whether the borrower is finished with lend `lend`: read and done,
         * withdrawn, or given back. One load: no claim, no copy, nothing waited
         * for - what a lender asks before each write it would otherwise claim for.
         *
         * @param {number} lend
         */
        settled(lend){
            check();
            return !isIn(Atomics.load(words, slotOfLend(lend) + STATE), numberOf(lend), OUT);
        },
        /**
         * Whether lend `lend` reads its range where it lies: lent and not begun, or being
         * read in place - so the range is not to be written there unclaimed. False where
         * it is stashed, done, withdrawn, or its slot another lend's now. One load, as
         * `settled`.
         *
         * @param {number} lend
         */
        readsInPlace(lend){
            check();
            const word = Atomics.load(words, slotOfLend(lend) + STATE);
            return isIn(word, numberOf(lend), OUT) && readsInPlace(word & STATE_BITS);
        },
        /**
         * Lend `lend` taken back where it is not being read: done, counted as
         * dropped, not as read - its range lent again or let go of, so no one will
         * read it - and its slot and room given back at once. A begin of it after
         * finds it lost. Whether it was withdrawn: false where it is being read,
         * or done, or another lend's slot now. A lend of a room `takeRoom` handed out
         * leaves the room the caller's, not lent, to lend again or drop.
         *
         * @param {number} lend
         */
        withdraw(lend){
            const s = slotOfLend(lend);
            enter();
            try
            {
                const room = rooms.size === 0 || words[s + ROOM] === 0 ? undefined
                    : rooms.get(atOf(words[s + ROOM] - 1));
                if (room !== undefined && room.lent && room.slot === (lend & (slots - 1))
                    && room.number === numberOf(lend))
                {
                    // A room lent and taken back is the caller's again, under a number of
                    // its own, so a begin of the lend taken back finds it lost.
                    const number = (((room.number >>> 3) + 1) & NUMBER_MASK) << 3;
                    if (Atomics.compareExchange(words, s + STATE, room.number | STASHED,
                        number | STASHED) !== (room.number | STASHED))
                    {
                        return false;
                    }
                    room.number = number;
                    room.lent = false;
                    return true;
                }
                if (moveFrom(s, numberOf(lend), NOT_READ, DONE) < 0)
                {
                    return false;
                }
                Atomics.add(words, DROPPED, 1);
                giveBack(lend & (slots - 1));
                return true;
            }
            finally
            {
                leave();
            }
        },
        /**
         * This side ends of its own, and never refuses: each lend still out
         * withdrawn where not begun (nobody will read it: a borrower's begin
         * finds it lost), waited out where being read in place - serving meanwhile, as
         * every wait of Cellar does - or taken back at once where the
         * borrower's thread is said gone; every pin let go of; what is done
         * given back; its repair dropped and the side given up. The caller may
         * reuse what it lent once this returns. Calls after it throw.
         *
         * `leave`: the side given up and nothing more, every lend left as it is for its
         * borrower - for a lender of bytes alone (`lend`'s `bytes`), whose lends lie in
         * the stash and hold nothing of a range: a link's last records, still to be read.
         * What is done is given back by the next lender.
         *
         * @param {{ leave?: boolean }} [options]
         */
        close(options){
            check();
            if (options?.leave === true)
            {
                // A room taken and not lent nobody will read: given back, as by `dropRoom`.
                enter();
                try
                {
                    for (const room of rooms.values())
                    {
                        if (!room.lent && room.slot >= 0)
                        {
                            dropTaken(room);
                        }
                    }
                }
                finally
                {
                    leave();
                }
                rooms.clear();
                sides.end();
                return;
            }
            // A lend being read by a borrower still live is waited out: where this thread
            // may not block, refused before anything changes, for a close that may.
            if (!mayBlock() && readsOut())
            {
                throw new CannotWait('lending: a lender\'s close with lends being read',
                    'its close from a thread that may block');
            }
            rooms.clear();
            enter();
            try
            {
                sides.finish(NOT_READ, WITHDRAWN);
                for (let w = 0; w < bitCount; w++)
                {
                    for (let bits = words[BITS + w]; bits !== 0; bits &= bits - 1)
                    {
                        const slot = w * 32 + 31 - Math.clz32(bits & -bits);
                        if (slot >= slots)
                        {
                            break;
                        }
                        const s = slotOf(slot);
                        // Read from the stash, a lend reads nothing of the range: not waited for.
                        for (let word = Atomics.load(words, s + STATE);
                            (word & STATE_BITS) === READING;
                            word = Atomics.load(words, s + STATE))
                        {
                            if (!sides.live(Atomics.load(words, BORROWER)))
                            {
                                sides.finish(BEING_READ);
                                break;
                            }
                            // A slice at a time: a borrower said gone meanwhile is seen.
                            waitFor(words, s + STATE, word, SLEEPS, deadlineOf(50));
                        }
                        letGo(s);
                    }
                }
                giveBackAll();
            }
            finally
            {
                leave();
            }
            sides.end();
        },
        gone: sides.gone,
        /** `figures().outstanding` alone, with no report made: why a lend was refused, say. */
        outstanding: sides.outstanding,
        figures: ()=>sides.figures(walked()),
    };
    return self;
}

/**
 * The borrowing side: one thread at a time.
 *
 * @param {LendingMemory} lending @param {LendSource} source
 * @param {{ identity: import('./identity.js').Identity | undefined }} options  `identity`: this
 *     thread's, whose fence every call checks
 */
export function openBorrower(lending, source, { identity }){
    const sides = openSides(lending, source, identity, BORROWER);
    // Its every change is one compareExchange from a word of the lend's own
    // number: a zombie's after a repair changes nothing, so it says
    // itself inside nowhere (`enter`) - a fence a call less than the lender's.
    const { words, atOf, space, slotOf, slotOfLend, numberOf, moveFrom, pieceOf,
        bytesNow, copyOut, copyFrom, check, eachPiece, lastPiece } = sides;
    /**
     * A borrow's pieces of the stash handed on: `use` set before each walk, so a
     * borrow makes no closure; and `copyInto`'s `use`, its target and offset set
     * before each copy.
     */
    const walk = {
        /** @type {(bytes: Uint8Array, offset: number, length: number, at: number) => void} */
        use: ()=>{},
        /** @param {number} offset @param {number} length @param {number} at */
        piece: (offset, length, at)=>{
            const lies = atOf(offset);
            walk.use(bytesNow(lies + length), lies, length, at);
        },
        target: NO_BYTES,
        to: 0,
        /** @param {Uint8Array} bytes @param {number} offset @param {number} length @param {number} at */
        copy: (bytes, offset, length, at)=>{
            copyFrom(bytes, offset, length, walk.target, walk.to + at);
        },
    };
    /** The part of a lend `readBegun` copies, piece by piece: made once, so a read makes nothing. */
    const asked = {
        at: 0,
        end: 0,
        target: NO_BYTES,
        to: 0,
        /** @param {number} offset @param {number} length @param {number} at */
        piece: (offset, length, at)=>{
            const from = Math.max(at, asked.at);
            const past = Math.min(at + length, asked.end);
            if (from < past)
            {
                copyOut(atOf(offset) + from - at, past - from, asked.target,
                    asked.to + from - asked.at);
            }
        },
    };
    /**
     * The lends this borrower was told of (`expect`) and has not done, by slot, and
     * their index (`createLendIndex`, as the lender's): its own, on its thread, so the
     * lender pays nothing for it. An entry is checked by the begin a read makes of it -
     * -1 where the lend was withdrawn or done, its slot lent again, or the borrower
     * said gone - and dropped then: a read never meets a lend the lending does not name.
     * A slot's entry is made at its first lend told and kept, so an expect makes nothing;
     * a lend done leaves its slot in the index until a walk meets it or the slot's next
     * lend told starts elsewhere, so a slot told again where it was costs the index nothing.
     *
     * @type {(Expected | null)[]}
     */
    const toldIn = new Array(sides.slots).fill(null);
    const toldIndex = createLendIndex(sides.slots);
    let toldCount = 0;
    let told = 0;
    let reads = 0;
    /**
     * The entries the read under way met, put as `meet`'s caller asked: the first
     * `metCount`. The array is never cut, so a read makes nothing once it held the most
     * a read met; an entry past the count is the last read's, overwritten by the next.
     *
     * @type {Expected[]}
     */
    const met = [];
    let metCount = 0;
    /**
     * The entries reads began and `finish` does: the first `begunCount`, counted as `met`
     * is, so a read and its finish make nothing once it held the most begun.
     *
     * @type {Expected[]}
     */
    const begun = [];
    let begunCount = 0;
    /**
     * A lend told's slot, its words' first: its lend checked as it was told, so not again.
     *
     * @param {Expected} entry
     */
    const slotOfTold = entry=>slotOf(entry.lend & (sides.slots - 1));
    /**
     * `entry`'s lend told no more: left in the index, which a walk that meets it leaves
     * (`meetSlot`), or the slot's next lend told moves where it starts elsewhere.
     *
     * @param {Expected} entry
     */
    const forget = entry=>{
        entry.lend = -1;
        toldCount--;
    };
    /**
     * `list`'s entry `root` sifted down its heap of the first `end`, the greatest `rank`
     * on top. @param {Expected[]} list @param {number} root @param {number} end
     * @param {(entry: Expected) => number} rank
     */
    const siftDown = (list, root, end, rank)=>{
        for (let child = 2 * root + 1; child < end; root = child, child = 2 * root + 1)
        {
            if (child + 1 < end && rank(list[child + 1]) > rank(list[child]))
            {
                child++;
            }
            if (rank(list[root]) >= rank(list[child]))
            {
                return;
            }
            const was = list[root];
            list[root] = list[child];
            list[child] = was;
        }
    };
    /** @param {Expected} entry */
    const byOrder = entry=>entry.order;
    /** @param {Expected} entry */
    const byAddress = entry=>entry.address;
    /**
     * `met`'s entries put by `rank`, least first, in place (a heap sort): the engine's
     * sort makes a copy of what it sorts at each call.
     *
     * @param {(entry: Expected) => number} rank
     */
    const sortMet = rank=>{
        for (let k = (metCount >>> 1) - 1; k >= 0; k--)
        {
            siftDown(met, k, metCount, rank);
        }
        for (let end = metCount - 1; end > 0; end--)
        {
            const was = met[0];
            met[0] = met[end];
            met[end] = was;
            siftDown(met, 0, end, rank);
        }
    };
    /** The read under way's mark: `meetSlot` takes an entry once. */
    let read = 0;
    /** @param {number} slot @param {number} address @param {number} length */
    const meetSlot = (slot, address, length)=>{
        const entry = /** @type {Expected} */ (toldIn[slot]);
        if (entry.lend < 0)
        {
            return true;
        }
        if (entry.met !== read && entry.address < address + length
            && entry.address + entry.length > address)
        {
            entry.met = read;
            met[metCount++] = entry;
        }
    };
    /**
     * The entries over `[address, address + length)` in `met`, put by `rank`, least
     * first; with `start`, each not begun begun, and one the lending no longer lends
     * dropped.
     *
     * @param {number} address @param {number} length @param {boolean} start
     * @param {(entry: Expected) => number} rank
     */
    const meet = (address, length, start, rank)=>{
        metCount = 0;
        if (toldCount === 0)
        {
            return;
        }
        read = ++reads;
        toldIndex.each(address, length, meetSlot);
        sortMet(rank);
        if (!start)
        {
            return;
        }
        let kept = 0;
        for (let k = 0; k < metCount; k++)
        {
            const entry = met[k];
            if (entry.where === NOT_BEGUN)
            {
                entry.where = beginIn(slotOfTold(entry), numberOf(entry.lend));
                if (entry.where === -1)
                {
                    forget(entry);
                    continue;
                }
                begun[begunCount++] = entry;
            }
            met[kept++] = entry;
        }
        metCount = kept;
    };
    /**
     * What the runs of a read are handed to (`readRuns`), or null where they are copied into a
     * target.
     *
     * @type {((bytes: Uint8Array, from: number, length: number, at: number) => void) | null}
     */
    let handing = null;
    /**
     * A run of a read, `length` bytes of `all` from `from`, copied into `target` or handed on.
     *
     * @param {Uint8Array} all @param {number} from @param {number} length
     * @param {Uint8Array} target @param {number} to
     */
    const runOut = (all, from, length, target, to)=>{
        if (handing === null)
        {
            copyFrom(all, from, length, target, to);
        }
        else
        {
            handing(all, from, length, to);
        }
    };
    /**
     * `length` bytes of the memory from `address` copied into `target` from `to`,
     * however they lie (`pieceOf`): of a lend pinned at `epoch`, where they lay then.
     *
     * @param {number} address @param {number} length @param {Uint8Array} target @param {number} to
     * @param {number} [epoch]
     */
    const memoryInto = (address, length, target, to, epoch)=>{
        for (let at = 0; at < length;)
        {
            const from = pieceOf(address + at, address + length, epoch);
            const run = lastPiece.length;
            runOut(lastPiece.bytes, from, run, target, to + at);
            at += run;
        }
    };
    /** A part of a lend in pieces copied, or viewed: what `piecePart` and `pieceRun` read. */
    const part = { from: 0, length: 0, target: NO_BYTES, to: 0,
        view: /** @type {Uint8Array | null} */ (null) };
    /** @param {number} offset @param {number} length @param {number} at */
    const pieceRun = (offset, length, at)=>{
        if (at <= part.from && part.from + part.length <= at + length)
        {
            const start = atOf(offset) + part.from - at;
            part.view = bytesNow(start + part.length).subarray(start, start + part.length);
        }
    };
    /** @param {number} offset @param {number} length @param {number} at */
    const piecePart = (offset, length, at)=>{
        const from = Math.max(at, part.from);
        const to = Math.min(at + length, part.from + part.length);
        if (from < to)
        {
            const start = atOf(offset) + from - at;
            runOut(bytesNow(start + to - from), start, to - from, part.target,
                part.to + from - part.from);
        }
    };
    /**
     * Bytes `[from, from + length)` of `entry`'s lend, begun, copied into `target`
     * from `to`, wherever they lie.
     *
     * @param {Expected} entry @param {number} from @param {number} length
     * @param {Uint8Array} target @param {number} to
     */
    const lendInto = (entry, from, length, target, to)=>{
        if (entry.where >= 0)
        {
            const start = entry.where + from;
            runOut(bytesNow(start + length), start, length, target, to);
        }
        else if (entry.where === IN_PLACE)
        {
            memoryInto(entry.address + from, length, target, to,
                words[slotOfTold(entry) + EPOCH]);
        }
        else
        {
            part.from = from;
            part.length = length;
            part.target = target;
            part.to = to;
            eachPiece(slotOfTold(entry), piecePart);
            part.target = NO_BYTES;
        }
    };
    /**
     * Whether `entry`'s lend holds all of `[from, to)`.
     *
     * @param {Expected} entry @param {number} from @param {number} to
     */
    const holdsAll = (entry, from, to)=>entry.address <= from
        && entry.address + entry.length >= to;
    /**
     * The lends over the point a read's sweep is at, a heap the newest told on top: the
     * first `liveCount`, one ended left until it comes to the top. Never cut, as `met`.
     *
     * @type {Expected[]}
     */
    const live = [];
    let liveCount = 0;
    /** `entry` onto `live`'s heap. @param {Expected} entry */
    const goLive = entry=>{
        let at = liveCount++;
        for (; at > 0 && live[(at - 1) >>> 1].order < entry.order; at = (at - 1) >>> 1)
        {
            live[at] = live[(at - 1) >>> 1];
        }
        live[at] = entry;
    };
    /**
     * `[from, to)` of a read copied into `target` at `from + shift`: each byte from the
     * newest of `met`'s entries (put by address) that holds it, else from the memory.
     * One sweep by address, the lends begun on its way on a heap by when they were
     * told: each run goes from the newest over it up to its end or the next start of a
     * newer lend - so a read's work grows as its lends times their logarithm, its depth
     * as nothing.
     *
     * @param {number} from @param {number} to @param {Uint8Array} target @param {number} shift
     */
    const fill = (from, to, target, shift)=>{
        // The newest over all of it holds every byte: the commonest read, no sweep.
        let newest = metCount === 0 ? null : met[0];
        for (let k = 1; k < metCount; k++)
        {
            newest = met[k].order > /** @type {Expected} */ (newest).order ? met[k] : newest;
        }
        if (newest !== null && holdsAll(newest, from, to))
        {
            lendInto(newest, from - newest.address, to - from, target, from + shift);
            return;
        }
        liveCount = 0;
        let next = 0;
        while (from < to)
        {
            while (next < metCount && met[next].address <= from)
            {
                goLive(met[next++]);
            }
            while (liveCount > 0 && live[0].address + live[0].length <= from)
            {
                live[0] = live[--liveCount];
                siftDown(live, 0, liveCount, byOrder);
            }
            if (liveCount === 0)
            {
                const end = next < metCount ? Math.min(to, met[next].address) : to;
                memoryInto(from, end - from, target, from + shift);
                from = end;
                continue;
            }
            const top = live[0];
            const topEnd = Math.min(to, top.address + top.length);
            // An older lend that starts under the newest waits on the heap: its run
            // goes on over it.
            while (next < metCount && met[next].address < topEnd && met[next].order < top.order)
            {
                goLive(met[next++]);
            }
            const end = next < metCount ? Math.min(topEnd, met[next].address) : topEnd;
            lendInto(top, from - top.address, end - from, target, from + shift);
            from = end;
        }
    };
    /**
     * A view of `[address, address + length)` where one source holds all of it as one
     * run - the newest lend over it, or with none the memory - else null.
     *
     * @param {Expected | null} entry @param {number} address @param {number} length
     */
    const runOf = (entry, address, length)=>{
        if (entry !== null && entry.where >= 0)
        {
            const start = entry.where + address - entry.address;
            return bytesNow(start + length).subarray(start, start + length);
        }
        if (entry !== null && entry.where !== IN_PLACE)
        {
            part.from = address - entry.address;
            part.length = length;
            part.view = null;
            eachPiece(slotOfTold(entry), pieceRun);
            return part.view;
        }
        const from = pieceOf(address, address + length, entry === null ? undefined
            : words[slotOfTold(entry) + EPOCH]);
        return lastPiece.length < length ? null
            : lastPiece.bytes.subarray(from, from + length);
    };
    /**
     * Lend `number` of slot `s` begun, as `begin` answers: the call that asks checked the
     * side, and its lend - a lend told was checked as it was told.
     *
     * @param {number} s @param {number} number
     */
    const beginIn = (s, number)=>{
        const was = moveFrom(s, number, NOT_READ, BEGUN);
        if (was === LENT)
        {
            return IN_PLACE;
        }
        if (was === STASHED)
        {
            return words[s + PIECES] > 0 ? IN_PIECES : atOf(words[s + ROOM] - 1);
        }
        Atomics.add(words, LOST_BEGINS, 1);
        return -1;
    };
    /**
     * Lend `lend` done from one of `states` (`moveFrom`), and off the index of the
     * lends told: whether it moved.
     *
     * @param {number} lend @param {number} states
     */
    const doneFrom = (lend, states)=>{
        check();
        // From a word of its lend, not over whatever is there: a zombie past its
        // fence whose lend the repair ended and the lender lent again in the
        // slot changes nothing.
        const was = moveFrom(slotOfLend(lend), numberOf(lend), states, DONE);
        const entry = toldIn[lend & (sides.slots - 1)];
        if (entry !== null && entry.lend === lend)
        {
            forget(entry);
        }
        return was >= 0;
    };
    const self = {
        /**
         * Lend `lend` begun: where its bytes lie - an offset of the memory, in the
         * stash, whole; or `IN_PLACE`, where it was lent, or `IN_PIECES`, in pieces of
         * the stash (`borrow` walks either); or -1, counted, where it is not lent:
         * withdrawn, or its slot another lend's now. Makes nothing.
         *
         * @param {number} lend
         */
        begin(lend){
            check();
            return beginIn(slotOfLend(lend), numberOf(lend));
        },
        /**
         * `length` bytes from byte `at` of a lend begun and not done, copied into `target` from
         * `offset`, wherever they lie: in place, stashed whole or in pieces. For a reader that
         * reads parts of one lend, as often as it likes, by its number. False, nothing copied,
         * where the lend is not being read. Makes nothing up to 64 bytes, or into the run's
         * memory; else a view for each stretch it copies.
         *
         * @param {number} lend @param {number} at @param {number} length
         * @param {Uint8Array} target @param {number} [offset]
         */
        readBegun(lend, at, length, target, offset = 0){
            check();
            const s = slotOfLend(lend);
            const word = Atomics.load(words, s + STATE);
            if (!isIn(word, numberOf(lend), BEING_READ))
            {
                return false;
            }
            if (!(at >= 0 && length >= 0 && at + length <= words[s + LENGTH] && offset >= 0
                && offset + length <= target.length))
            {
                throw new RangeError(`lending: ${length} bytes at ${at} of a lend of`
                    + ` ${words[s + LENGTH]}, into ${target.length} at ${offset}`);
            }
            if ((word & STATE_BITS) === READING_STASHED)
            {
                asked.at = at;
                asked.end = at + length;
                asked.target = target;
                asked.to = offset;
                try
                {
                    eachPiece(s, asked.piece);
                }
                finally
                {
                    asked.target = NO_BYTES;
                }
                return true;
            }
            const from = addressOf(words, s) + at;
            for (let done = 0; done < length;)
            {
                const where = pieceOf(from + done, from + length, words[s + EPOCH]);
                const run = lastPiece.length;
                copyFrom(lastPiece.bytes, where, run, target, offset + done);
                done += run;
            }
            return true;
        },
        /**
         * Lend `lend` read: done, and a claim waiting on it woken; its slot and
         * room the lender's to give back, whatever lends before it are still out.
         *
         * @param {number} lend
         */
        done(lend){
            doneFrom(lend, BEING_READ);
        },
        /**
         * Lend `lend` given back unread, as a borrower said gone leaves its lends: done
         * from whichever state it is out in - not begun (lent, or stashed by a claim, as
         * it may be meanwhile), or begun by a read not finished - a claim waiting on it
         * woken, and its slot, room and pin the lender's to give back as for a lend
         * read; off the index of the lends told. What a borrower does with a lend told
         * (`expect`) it will not read. Whether it was out: false where it was
         * withdrawn, done, or its slot is another lend's now.
         *
         * @param {number} lend
         */
        release(lend){
            return doneFrom(lend, OUT);
        },
        /**
         * Lend `lend`'s bytes handed to `use` where they lie - the memory, the
         * offset and length of each piece (one, but for a frame space whose
         * pages do not follow one another), and where in the lend it begins -
         * then done. False where it is not lent. `use` keeps nothing past its
         * call; made once, it makes the borrow make nothing.
         *
         * @param {number} lend
         * @param {(bytes: Uint8Array, offset: number, length: number, at: number) => void} use
         */
        borrow(lend, use){
            const where = self.begin(lend);
            if (where === -1)
            {
                return false;
            }
            try
            {
                const s = slotOfLend(lend);
                const length = words[s + LENGTH];
                if (where >= 0)
                {
                    use(bytesNow(where + length), where, length, 0);
                }
                else if (where === IN_PIECES)
                {
                    walk.use = use;
                    eachPiece(s, walk.piece);
                }
                else if (space === null)
                {
                    // Plain memory: one piece where it was lent.
                    const address = addressOf(words, s);
                    const from = pieceOf(address, address + length);
                    use(lastPiece.bytes, from, length, 0);
                }
                else
                {
                    const from = addressOf(words, s);
                    // Its length read before `use`, which may read through this side again.
                    for (let at = 0; at < length;)
                    {
                        const piece = pieceOf(from + at, from + length, words[s + EPOCH]);
                        const run = lastPiece.length;
                        use(lastPiece.bytes, piece, run, at);
                        at += run;
                    }
                }
            }
            finally
            {
                self.done(lend);
            }
            return true;
        },
        /**
         * Lend `lend`'s bytes copied into `target` from `offset`, whole and in order
         * however they lie - in place, stashed, in pieces - then done: what a reader that
         * takes one buffer (an upload of one range) reads by. False where it is not lent.
         *
         * @param {number} lend @param {Uint8Array} target @param {number} [offset]
         */
        copyInto(lend, target, offset = 0){
            walk.target = target;
            walk.to = offset;
            try
            {
                return self.borrow(lend, walk.copy);
            }
            finally
            {
                // Nothing of the caller's kept past the call.
                walk.target = NO_BYTES;
            }
        },
        /**
         * Lend `lend` of a range, sent and not begun, told to this borrower: entered in
         * its index of the lends told (`createLendIndex`), for `over`, `readInto` and
         * `viewOf`; a lend told before in its slot, not lent now, leaves it. False, nothing
         * indexed, where it is not lent now. (A lend of bytes of the lender's own names
         * no range: it is read by `borrow`.)
         *
         * @param {number} lend
         */
        expect(lend){
            check();
            const s = slotOfLend(lend);
            const number = numberOf(lend);
            // Its range read between two loads of its state word, each its lend's and
            // not begun: a slot withdrawn or lent again meanwhile is found so, a claim
            // that stashed it meanwhile (its range unchanged) is not, and an acquire
            // orders the range after the lend. One being read is one this borrower
            // began - only a borrower begins, and one that ends finishes its reads -
            // so it is told before it is read, never after.
            const first = Atomics.load(words, s + STATE);
            const address = addressOf(words, s);
            const length = words[s + LENGTH];
            if (!isIn(first, number, NOT_READ)
                || !isIn(Atomics.load(words, s + STATE), number, NOT_READ))
            {
                return false;
            }
            const slot = lend & (sides.slots - 1);
            const entry = toldIn[slot] ??= { lend: -1, address: 0, length: 0, order: 0,
                where: NOT_BEGUN, met: 0 };
            if (entry.lend >= 0 && entry.lend !== lend)
            {
                // A lend before in the slot, not lent now: its slot is this one's.
                forget(entry);
            }
            if (entry.lend < 0)
            {
                entry.lend = lend;
                entry.address = address;
                entry.length = length;
                entry.order = told++;
                entry.where = NOT_BEGUN;
                toldIndex.index(slot, address, length);
                toldCount++;
            }
            return true;
        },
        /**
         * The lends told (`expect`) and not done that cross `[address, address +
         * length)`, newest first, begun or not, found through the index: `into` filled
         * with three numbers a lend - the lend, its address and its length, as its read
         * finds them - and their count answered; numbers past them are an earlier call's.
         * The caller's array, as `readInto` takes the caller's target: kept from call to
         * call it grows to the most lends a range meets and then makes nothing - never
         * cut, as `length = 0` would let its room go; numbers, as a lend and an address
         * are safe integers past 32 bits.
         *
         * @param {number} address @param {number} length @param {number[]} into
         */
        over(address, length, into){
            check();
            if (!Array.isArray(into))
            {
                throw new TypeError('lending: over fills an array of numbers, the caller\'s');
            }
            meet(address, length, false, byOrder);
            for (let k = metCount - 1, at = 0; k >= 0; k--, at += 3)
            {
                const entry = met[k];
                into[at] = entry.lend;
                into[at + 1] = entry.address;
                into[at + 2] = entry.length;
            }
            return metCount;
        },
        /**
         * `[address, address + length)` as a reader sees it, copied into `target` from
         * `offset`: each byte from the newest lend told that holds it, wherever its
         * bytes lie (in place, stashed, in pieces), else from the memory. Each lend the
         * range reaches is begun, and stays so until `finish` (or `done`).
         *
         * @param {number} address @param {number} length @param {Uint8Array} target
         * @param {number} [offset]
         */
        readInto(address, length, target, offset = 0){
            check();
            meet(address, length, true, byAddress);
            fill(address, address + length, target, offset - address);
        },
        /**
         * `[address, address + length)` as `readInto` would copy it, each run of it handed to
         * `use` where it lies: the bytes it lies in, where in them it begins, its length, and
         * where in the range it is; in order. No view is made of a run, and with `use` made once
         * nothing at all. `use` keeps nothing past its call and reads nothing through this side.
         * The lends reached are begun, as by `readInto`.
         *
         * @param {number} address @param {number} length
         * @param {(bytes: Uint8Array, from: number, length: number, at: number) => void} use
         */
        readRuns(address, length, use){
            check();
            if (handing !== null)
            {
                throw new Error('lending: a read inside the runs of another');
            }
            meet(address, length, true, byAddress);
            handing = use;
            try
            {
                fill(address, address + length, NO_BYTES, -address);
            }
            finally
            {
                handing = null;
            }
        },
        /**
         * `[address, address + length)` read where it lies, as `readInto` would copy it:
         * a view of the newest lend told over it where that holds all of it as one run
         * (in place, whole in the stash, or within one of its pieces), or of the memory
         * where no lend reaches it; else null, and the reader copies
         * (`readInto`). The lends reached are begun, as by `readInto`.
         *
         * @param {number} address @param {number} length
         */
        viewOf(address, length){
            check();
            meet(address, length, true, byOrder);
            const newest = metCount === 0 ? null : met[metCount - 1];
            return newest !== null && !holdsAll(newest, address, address + length) ? null
                : runOf(newest, address, length);
        },
        /** Every lend the reads began (`readInto`, `viewOf`) done: the call that read them is over. */
        finish(){
            if (begunCount > 0)
            {
                check();
            }
            for (let k = 0; k < begunCount; k++)
            {
                // Still told, and begun: one done meanwhile may be told again since.
                const entry = begun[k];
                if (entry.lend >= 0 && entry.where !== NOT_BEGUN)
                {
                    moveFrom(slotOfTold(entry), numberOf(entry.lend), BEING_READ, DONE);
                    forget(entry);
                }
            }
            begunCount = 0;
        },
        /**
         * This side ends of its own, and never refuses: the lends it is reading
         * done (a claim waiting on one woken), its repair dropped and the side
         * given up for the next borrower. Lends not begun stay lent. Calls after
         * it throw.
         */
        close(){
            check();
            sides.finish(BEING_READ);
            sides.end();
            for (const entry of toldIn)
            {
                if (entry !== null && entry.lend >= 0)
                {
                    forget(entry);
                }
            }
            // Cut, not counted: a side closed keeps none of the entries.
            begun.length = 0;
            begunCount = 0;
        },
        gone: sides.gone,
        figures: ()=>sides.figures(toldIndex.walked()),
    };
    return self;
}
