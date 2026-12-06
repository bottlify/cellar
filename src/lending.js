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
 * slots, and the stash. The lends are a ring of `slots` slots in lend order;
 * the stash's rooms are taken in the same order, each whole, a room that would
 * run past the stash's end starting it again. A lend is given back - its slot,
 * and its room with every room before it - by the sweep, once it and every
 * lend before it are done: a lend left out long holds what was lent after it.
 * The stash keeps no counts of its own: the lender, its one writer, knows
 * where its next room goes, and the oldest lend still out says where the
 * rooms in use begin.
 *
 * A slot's state moves LENT -> READING -> DONE on the borrower's side, or
 * LENT -> STASHED -> READING_STASHED -> DONE when the lender claims first; one
 * compareExchange on each side decides which. Why a borrower that finds a lend
 * stashed reads whole bytes: the lender copies them into the stash first and
 * then moves the state by its compareExchange, a store-release at least; the
 * borrower moves it by its own, a load-acquire at least, before it reads the
 * stash. Why a lender that finds a lend done may write the range: the borrower
 * reads before it stores DONE, a store-release; the lender loads DONE, a
 * load-acquire, before it lets anything write. Why a stash room is not reused
 * under a read: the lender takes room only past the room of the oldest lend
 * the sweep has not given back, and the sweep gives one back only once done.
 * Atomics a cycle in place: the lender's stores of the state and the head,
 * the borrower's compareExchange and store, the sweep's lock, state and tail;
 * a claim's loads. A wake only where a claim sleeps.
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
 * lend not being read done. Then the slots and the stash are given back as
 * they are. A sweep the borrower died in is taken up again where it is: each
 * of its steps is one a second sweep makes the same. A lend the lender died
 * making before it counted it is none. A pin it took and had not recorded is
 * the frames' to report (`pinsAtGone`), as every pin a thread ends with.
 *
 * A side that ends of its own closes (`close`), and never refuses: a lender's
 * lends not begun are withdrawn (nobody will read them), those being read
 * waited out, serving meanwhile - or taken back at once where the borrower's
 * thread is said gone - and every pin let go of; a borrower's reads are done.
 *
 * Nothing fails quietly: a lend refused (no slot, no stash room, no pin)
 * answers -1 and is counted, and the caller copies; a claim that waited past
 * its limit throws `LendTimedOut` and is counted, its range not to be written;
 * a begin of a lend that is not there answers -1 and is counted.
 */

import { deadlineOf, waitFor, wake, whole } from './bell.js';
import { alignUp, placeIn, viewReaching } from './bytes.js';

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
/** Lends whose pins the lender looked at: past them, all are let go of. */
const PINS = 6;
/** Where the lender's next stash room goes, an offset of the stash. */
const STASH_NEXT = 7;
const STASH_BYTES = 8;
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
/** Lends a lender's close withdrew before they were begun. */
const WITHDRAWN = 17;
const HEAD_WORDS = 20;
const LENDING_LAYOUT = 0x4c454e45;

/**
 * A slot's words: its state, the range (its address in two words, low and high:
 * a frame space reaches 64 GiB; its length in one, a lend no longer than the
 * stash), its room in the stash, where the stash's rooms in use begin while it
 * is the oldest lend out (its room's start, or the end of the room before where
 * its own starts the stash again), whether pinned.
 */
const STATE = 0;
const ADDRESS = 1;
const LENGTH = 2;
const STASH_AT = 3;
const STASH_FROM = 4;
const PINNED = 5;
const ADDRESS_HIGH = 6;
const SLOT_WORDS = 8;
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
const addressOf = (words, s)=>(words[s + ADDRESS] >>> 0) + words[s + ADDRESS_HIGH] * 2 ** 32;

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

/** @param {number} stash */
const checkStash = stash=>whole('lending', 'a stash', stash, 64, 2 ** 30);

/**
 * The bytes a lending of `slots` lends and `stash` bytes of stash takes: what
 * a host takes from its arena (or a keeper's reservation) for it. A stash as
 * long as the most bytes outstanding at once that should be claimable without
 * a copy at the lend: a lend that finds no room is refused and copied.
 *
 * @param {{ slots?: number, stash?: number }} [sizes]
 */
export const lendingBytes = ({ slots = 4096, stash = 1 << 24 } = {})=>
    slotsBytes(checkSlots(slots)) + alignUp(checkStash(stash), 64);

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
 * `at` (a multiple of 64), zeroed when made.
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
    // Placed as every primitive is (`placeIn`), its range zeroed; always in a
    // memory, as what it lends lies there.
    const { buffer } = placeIn('lending', { memory, at }, lendingBytes({ slots, stash }));
    const words = new Int32Array(buffer, at, HEAD_WORDS);
    words[SLOTS] = slots;
    words[STASH_BYTES] = stash;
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
 * sweep, `gone`, `close`'s end and the figures.
 *
 * @param {LendingMemory} lending @param {LendSource} source
 * @param {import('./identity.js').Identity} identity
 */
function openSides(lending, source, identity){
    if (typeof identity?.check !== 'function')
    {
        throw new TypeError('lending: opened with no identity (identity.js\'s join)');
    }
    // A zombie opening a side changes nothing and leaves no repair: its fence
    // first, as every entry point that writes the lending's words.
    identity.check();
    let closed = false;
    /** Its fence, then whether this side was closed: every call's first. */
    const check = ()=>{
        identity.check();
        if (closed)
        {
            throw new Error('lending: this side is closed');
        }
    };
    const { memory, at, slots } = lending;
    const words = new Int32Array(memory.buffer, at, HEAD_WORDS + slots * SLOT_WORDS);
    if (words[LAYOUT] !== LENDING_LAYOUT || words[SLOTS] !== slots
        || words[STASH_BYTES] !== lending.stash)
    {
        throw new Error('lending: the memory is not a lending of this layout');
    }
    const stashAt = at + slotsBytes(slots);
    const stash = lending.stash;
    const mask = slots - 1;
    const space = source.space ?? null;
    const base = source.base ?? 0;
    /** The memory as far as it was last needed: the view kept (`viewReaching`). */
    let bytes = new Uint8Array(memory.buffer);
    /**
     * The memory's bytes as far as `end` at least: the view kept, made again
     * only where it falls short (`viewReaching`), never over the buffer this
     * thread saw before another grew it, whose copies would be cut at the old end.
     *
     * @param {number} end
     */
    const bytesNow = end=>(bytes = viewReaching(bytes, memory, end));
    /** Slot `n`'s first word. @param {number} n */
    const slotOf = n=>HEAD_WORDS + (n & mask) * SLOT_WORDS;
    // Where a piece of a range lies, left here by `pieceOf`: no pair made.
    let pieceLength = 0;
    /**
     * Where the bytes from `address` lie in the memory, as one piece, `end` at
     * most: its length left in `pieceLength`. A frame space's run of pages
     * that follow one another; plain memory is one piece, read without this.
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
     * the tail moved past them, their slots and stash rooms the lender's again.
     * The lender's alone, at its lend and its close: one writer of the tail,
     * no lock, one store for every lend it passes. A lend done waits there
     * until then, and `figures` counts it given back. A zombie lender still in
     * its last lend after its `gone` may store a tail behind the next lender's:
     * the lends between are done, and given back again by the next lend.
     */
    const sweep = ()=>{
        const tail = Atomics.load(words, TAIL);
        const head = words[HEAD];
        let n = tail;
        while (n !== head && Atomics.load(words, slotOf(n) + STATE) === DONE)
        {
            n = (n + 1) | 0;
        }
        if (n !== tail)
        {
            Atomics.store(words, TAIL, n);
        }
    };
    /**
     * Moves every outstanding lend in one of `from` to DONE, waking a claim on
     * it; counts those it moved under `counted` where one is given.
     *
     * @param {number[]} from @param {number} [counted]
     */
    const finish = (from, counted = -1)=>{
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
                    if (counted >= 0)
                    {
                        Atomics.add(words, counted, 1);
                    }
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
        take, words, stash, stashAt, space, base, slotOf, sweep, finish, bytesNow, pieceOf,
        check, identities,
        get pieceLength(){
            return pieceLength;
        },
        /** @type {(word: number) => void} */
        end: ()=>{},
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
                finish([LENT, READING, STASHED, READING_STASHED]);
            }
            else
            {
                identities.left(()=>Atomics.load(words, COPYING) !== 0);
                Atomics.store(words, COPYING, 0);
                finish([LENT, STASHED]);
            }
            return true;
        },
        /** The lends out, and what was lent, refused, stashed, waited for, lost and withdrawn. */
        figures: ()=>{
            const head = Atomics.load(words, HEAD);
            // Done and not swept yet is given back: the lender's next lend sweeps it.
            let tail = Atomics.load(words, TAIL);
            while (tail !== head && Atomics.load(words, slotOf(tail) + STATE) === DONE)
            {
                tail = (tail + 1) | 0;
            }
            const next = Atomics.load(words, STASH_NEXT);
            const from = tail === head ? next : words[slotOf(tail) + STASH_FROM];
            return { outstanding: (head - tail) >>> 0, lent: head >>> 0,
                refused: Atomics.load(words, REFUSED) >>> 0,
                stashed: Atomics.load(words, STASHED_COUNT) >>> 0,
                waited: Atomics.load(words, WAITED) >>> 0,
                timedOut: Atomics.load(words, TIMED_OUT) >>> 0,
                lostBegins: Atomics.load(words, LOST_BEGINS) >>> 0,
                withdrawn: Atomics.load(words, WITHDRAWN) >>> 0,
                stashFree: tail === head ? stash : (from - next + stash) % stash };
        },
    };
    const unrepair = identities.onGone(identity.id, id=>{
        sides.gone(id);
    });
    /**
     * This side ended of its own: its repair taken off the identity's table and
     * side `word` (LENDER or BORROWER) given up, so the next opening takes it
     * and the lending's range may go back to its memory's owner.
     *
     * @param {number} word
     */
    sides.end = word=>{
        closed = true;
        unrepair();
        Atomics.compareExchange(words, word, identity.id, 0);
    };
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
    const { words, stash, stashAt, space, slotOf, sweep, pieceOf, bytesNow, check } = sides;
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
            space?.release(addressOf(words, s), words[s + LENGTH]);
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
    /**
     * Where a room of `length` bytes goes in the stash, rooms in use from
     * `from` and the next at `next` (`some` whether any is in use): its offset,
     * or -1 where none is free. Whole: one that would run past the end starts
     * the stash again.
     *
     * @param {number} from @param {number} next @param {boolean} some @param {number} length
     */
    const roomFor = (from, next, some, length)=>{
        if (!some)
        {
            return length <= stash ? (next + length <= stash ? next : 0) : -1;
        }
        if (next > from)
        {
            if (next + length <= stash)
            {
                return next;
            }
            return length <= from ? 0 : -1;
        }
        return next + length <= from ? next : -1;
    };
    const self = {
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
            whole('lending', 'a length', length, 1, stash);
            endWithin(address, length);
            sweep();
            const tail = Atomics.load(words, TAIL);
            if (space !== null)
            {
                letGoBefore(tail);
            }
            const head = words[HEAD];
            if (((head - tail) >>> 0) >= slots)
            {
                return refuse();
            }
            const some = tail !== head;
            const next = words[STASH_NEXT];
            const from = some ? words[slotOf(tail) + STASH_FROM] : next;
            const room = roomFor(from, next, some, length);
            if (room < 0)
            {
                return refuse();
            }
            if (space !== null && space.pin(address, length) !== 'ok')
            {
                return refuse();
            }
            const s = slotOf(head);
            words[s + ADDRESS] = address;
            // No division below 4 GiB: its quotient, not whole, is a number made.
            words[s + ADDRESS_HIGH] = address > 0xffffffff ? Math.floor(address / 2 ** 32) : 0;
            words[s + LENGTH] = length;
            words[s + STASH_AT] = room;
            // Its room's start, or the end of the room before where its own starts
            // the stash again: the rooms in use begin there while it is the oldest.
            words[s + STASH_FROM] = some ? next : room;
            words[s + PINNED] = space !== null ? 1 : 0;
            words[STASH_NEXT] = room + length;
            Atomics.store(words, s + STATE, LENT);
            Atomics.store(words, HEAD, (head + 1) | 0);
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
            whole('lending', 'a length', length, 0, 0xffffffff);
            endWithin(address, length);
            const head = words[HEAD];
            for (let n = Atomics.load(words, TAIL); n !== head; n = (n + 1) | 0)
            {
                const s = slotOf(n);
                let state = Atomics.load(words, s + STATE);
                const from = addressOf(words, s);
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
        /**
         * Whether the borrower is finished with lend `slot`: read and done, or
         * given back. One load: no claim, no copy, nothing waited for - what a
         * lender asks before each write it would otherwise claim for. A slot is
         * a lend's until the lender's next lend may take it again.
         *
         * @param {number} slot
         */
        settled(slot){
            check();
            const state = Atomics.load(words, slotOf(whole('lending', 'a slot', slot, 0,
                slots - 1)) + STATE);
            return state === DONE || state === FREE;
        },
        /**
         * This side ends of its own, and never refuses: each lend still out
         * withdrawn where not begun (nobody will read it: a borrower's begin
         * finds it lost), waited out where being read - serving meanwhile, as
         * every wait of Cellar does - or taken back at once where the
         * borrower's thread is said gone; every pin let go of; what is done
         * given back; its repair dropped and the side given up. The caller may
         * reuse what it lent once this returns. Calls after it throw.
         */
        close(){
            check();
            sides.finish([LENT, STASHED], WITHDRAWN);
            const head = words[HEAD];
            for (let n = Atomics.load(words, TAIL); n !== head; n = (n + 1) | 0)
            {
                const s = slotOf(n);
                for (let state = Atomics.load(words, s + STATE);
                    state === READING || state === READING_STASHED;
                    state = Atomics.load(words, s + STATE))
                {
                    const borrower = Atomics.load(words, BORROWER);
                    if (borrower === 0 || !sides.identities.live(borrower))
                    {
                        sides.finish([READING, READING_STASHED]);
                        break;
                    }
                    // A slice at a time: a borrower said gone meanwhile is seen.
                    waitFor(words, s + STATE, state, SLEEPS, deadlineOf(50));
                }
                letGo(s);
            }
            sweep();
            Atomics.store(words, PINS, Atomics.load(words, TAIL));
            sides.end(LENDER);
        },
        gone: sides.gone,
        figures: sides.figures,
    };
    return self;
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
    const { words, stashAt, space, base, slotOf, pieceOf, bytesNow, check } = sides;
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
                else if (space === null)
                {
                    // Plain memory: one piece where it was lent.
                    const from = addressOf(words, s) - base;
                    use(bytesNow(from + length), from, length, 0);
                }
                else
                {
                    const from = addressOf(words, s);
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
        /**
         * This side ends of its own, and never refuses: the lends it is reading
         * done (a claim waiting on one woken), what is done given back, its
         * repair dropped and the side given up for the next borrower. Lends not
         * begun stay lent. Calls after it throw.
         */
        close(){
            check();
            sides.finish([READING, READING_STASHED]);
            sides.end(BORROWER);
        },
        gone: sides.gone,
        figures: sides.figures,
    };
    return self;
}
