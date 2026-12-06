/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * pages - one memory's 64 KiB pages handed out to every thread from one account
 * kept in the memory itself, the memory as long as the highest page given.
 *
 * The account is a lock word, its count of pages and two bit sets at a place of
 * the memory the host names: the pages given now, and the pages given once. Any
 * thread that holds the memory opens the same account and takes from it with
 * Atomics, so two
 * threads never take one page. Pages are taken from the bottom, single or in
 * runs, and a page past the memory's length grows the memory to it first: what
 * the memory holds, and what the system counts of it, is what was given, never
 * the most it may hold. A thread's views of the memory made before it grew are
 * made again once it reaches past them (`buffer` says the memory's now).
 *
 * A page given before comes back with `given` set: its bytes are whoever held it
 * last, and the taker zeroes it where that matters. A memory just made is zero,
 * so a new account needs no writing; one reused is zeroed by whoever reuses it
 * (`pagesAccountBytes` says how much).
 *
 * A thread can end at any point - a worker terminated, between any two of its
 * stores - so nothing it holds is left nobody's. Each page has a word that is
 * the truth of it, changed in one atomic step at a time: 0 free, a taker's
 * opening id while taken and not placed, PLACED once its taker placed it
 * somewhere of its own (`placed`). The bit set of pages taken is a hint for
 * finding free ones fast, set after the word and mended by whoever finds it
 * stale; the counts are kept beside. An opening's id is its thread's identity
 * (`identity.js`), and every call that changes the account checks its fence
 * first. Whoever owns a thread that is finished says it gone (`gone(id)`, or
 * the identity's `gone`, which runs this): fenced, the grow lock it held
 * waited for a bounded time and then broken (a grow is one call, so nothing
 * is left half done), the pages it took and had not placed given back, and
 * the hints and counts made again from the words.
 */

import { sharedOnly, whole } from './bell.js';
import { bufferReaching, lengthOf, reaches, zero } from './bytes.js';

/** A page: what a wasm memory grows by, and what the account hands out. */
export const PAGE_BYTES = 65536;

/**
 * The account's words before its bit sets and its takers: the lock its growing is
 * taken under (its taker's id), its count, a word not used, the locks broken, the
 * pages given back for takers gone and the pages taken and not placed.
 */
const H_LOCK = 0;
const H_COUNT = 1;
const H_BROKEN = 3;
const H_RECLAIMED = 4;
/** The pages taken and not placed now, kept as they are: `figures` reads, never counts. */
const H_UNPLACED = 5;
const HEAD_WORDS = 6;
/** A page's word once its taker placed it. */
const PLACED = -1;

/**
 * The bytes the account of `count` pages takes: its head, two bit sets of whole
 * words, and a word a page (free, its taker's, or placed).
 *
 * @param {number} count
 */
export const pagesAccountBytes = count=>(HEAD_WORDS + 2 * Math.ceil(count / 32) + count) * 4;

/**
 * @typedef {Object} Pages
 * @property {() => ({ page: number, given: boolean } | null)} take
 *     the lowest free page; null where none is, or the memory would not grow to it
 * @property {(length: number) => ({ page: number, given: number[] } | null)} takeRun
 *     `length` pages one after another, the lowest such run free: its first page and
 *     those of it given before; null where none is, or the memory would not grow to it
 * @property {(page: number, length: number) => ({ page: number, given: number[] } | null)}
 *     takeAt  the `length` pages from `page`, where all are free: as `takeRun` answers;
 *     null where one is taken, they lie outside the account, or the memory would not grow
 * @property {(page: number) => void} give  a page taken, back; throws for one not taken
 * @property {(page: number, length?: number) => void} placed  the `length` pages from
 *     `page`, taken by this opening, placed where its owner keeps them: no longer given
 *     back if this opening is said gone; throws for one this opening did not take
 * @property {(id: number, recorded?: (page: number) => boolean) => number} gone  another
 *     opening's thread ended: the grow lock it held broken, and the pages it took and had
 *     not placed given back (how many) - but those `recorded` says the account's owner
 *     keeps somewhere of its own, placed now
 * @property {(page: number) => number} takerOf  the opening that took `page` and has not
 *     placed it; 0 for a page placed or free
 * @property {(page: number) => boolean} taken
 * @property {() => number} free  how many pages are free
 * @property {() => { lockedBy: number, locksBroken: number, reclaimed: number,
 *     unplaced: number }} figures  the grow lock's holder (0 for none), the locks broken
 *     and pages given back for openings gone, and the pages taken and not placed now -
 *     a count `gone` makes again while others may take pages, so off by the takes made
 *     meanwhile until the next `gone`
 * @property {number} id  this opening's id, its thread's identity's: what the host says gone
 * @property {import('./identity.js').Identity} identity  its thread's identity, which the
 *     primitives built on the pages (the frames) check and say gone through
 * @property {WebAssembly.Memory} memory  the memory the pages and their account are of
 * @property {number} at  the account's byte in the memory (`pagesAccountBytes(count)` long)
 * @property {number} first  the first page handed out, a page number of the memory
 * @property {number} count  how many are handed out at most
 */

/**
 * Opens the account of pages `[first, first + count)` of `memory`, kept at byte
 * `at` (`pagesAccountBytes(count)` long, outside those pages, in what the memory
 * holds already). The memory may hold fewer pages than that: it grows as pages
 * past it are given, up to its maximum.
 *
 * @param {{ memory: WebAssembly.Memory, at: number, first?: number, count: number,
 *     identity: import('./identity.js').Identity }} where  `identity`: this thread's, whose
 *     fence every change checks
 * @returns {Pages}
 */
export function openPages({ memory, at, first = 0, count, identity }){
    if (typeof identity?.check !== 'function')
    {
        throw new TypeError('pages: opened with no identity (identity.js\'s join)');
    }
    if (!(Number.isInteger(count) && count > 0 && Number.isInteger(first) && first >= 0
        && Number.isInteger(at) && at >= 0 && at % 4 === 0))
    {
        throw new RangeError(`pages: ${count} pages from ${first}, their account at ${at}`);
    }
    sharedOnly(memory.buffer, 'pages');
    const words = Math.ceil(count / 32);
    const accountEnd = at + pagesAccountBytes(count);
    if (!reaches(memory, accountEnd))
    {
        throw new RangeError('pages: the memory does not hold the account');
    }
    if (at < (first + count) * PAGE_BYTES && accountEnd > first * PAGE_BYTES)
    {
        throw new RangeError('pages: the account lies in the pages it hands out');
    }
    const head = new Int32Array(memory.buffer, at, HEAD_WORDS);
    // The account says how many pages it is of: one opened by another thread with
    // another count would read the bits of other pages.
    const said = Atomics.compareExchange(head, H_COUNT, 0, count);
    if (said !== 0 && said !== count)
    {
        throw new RangeError(`pages: the account at ${at} is of ${said} pages, not ${count}`);
    }
    const used = new Int32Array(memory.buffer, at + HEAD_WORDS * 4, words);
    const once = new Int32Array(memory.buffer, at + (HEAD_WORDS + words) * 4, words);
    /** Each page's word: 0 free, its taker's id while not placed, PLACED. */
    const takers = new Int32Array(memory.buffer, at + (HEAD_WORDS + 2 * words) * 4, count);
    const id = identity.id;
    const check = identity.check;
    /** @param {number} index */
    const setBit = index=>{
        Atomics.or(used, index >>> 5, 1 << (index & 31));
    };
    /** @param {number} index */
    const clearBit = index=>{
        Atomics.and(used, index >>> 5, ~(1 << (index & 31)));
    };
    /**
     * The hint of page `index` set by one that did not take it in its word's step
     * - a taker that lost the page, a rebuild after `gone`: the word looked at
     * again after, and the bit cleared where it is free. A bit wrongly clear only
     * costs a look (whoever claims it loses its word's step and mends it); a bit
     * wrongly set hides a free page for good, so only the winner of a word's step
     * sets one without looking again.
     *
     * @param {number} index
     */
    const mend = index=>{
        setBit(index);
        if (Atomics.load(takers, index) === 0)
        {
            clearBit(index);
        }
    };
    /**
     * Takes page `index` (from `first`) where it is free, this opening its taker, in
     * its word's one step: whether it was. Its bit set after; where the page was
     * taken already and its bit said free, mended by this look.
     *
     * @param {number} index
     */
    const claim = index=>{
        if (Atomics.compareExchange(takers, index, 0, id) !== 0)
        {
            mend(index);
            return false;
        }
        setBit(index);
        Atomics.add(head, H_UNPLACED, 1);
        return true;
    };
    /** A page this opening claimed, free again. @param {number} index */
    const unclaim = index=>{
        if (Atomics.compareExchange(takers, index, id, 0) === id)
        {
            Atomics.sub(head, H_UNPLACED, 1);
            clearBit(index);
        }
    };
    /** Marks `index` given once: whether it was before. @param {number} index */
    const givenOnce = index=>{
        const bit = 1 << (index & 31);
        return (Atomics.or(once, index >>> 5, bit) & bit) !== 0;
    };
    /**
     * The memory made to hold pages up to index `end` (exclusive), grown under the
     * account's lock so two threads growing at once grow it once: whether it holds them.
     *
     * @param {number} end
     */
    const holding = end=>{
        const bytes = (first + end) * PAGE_BYTES;
        if (reaches(memory, bytes))
        {
            return true;
        }
        // Held around one grow, by its taker's id: a taker gone holding it is broken
        // free by `gone`.
        while (Atomics.compareExchange(head, H_LOCK, 0, id) !== 0)
        {
            // Spun: the holder only grows the memory.
        }
        try
        {
            // Its length asked anew: a stale one would grow it more than it needs.
            const short = bytes - lengthOf(memory);
            if (short > 0)
            {
                memory.grow(Math.ceil(short / PAGE_BYTES));
            }
            return true;
        }
        catch {
            return false;
        }
        finally
        {
            Atomics.store(head, H_LOCK, 0);
        }
    };
    /**
     * The `length` pages from index `start` claimed whole, the memory grown to them: the
     * run; null where one was taken (another thread's, meanwhile), false where the memory
     * would not grow, those claimed given back either way.
     *
     * @param {number} start @param {number} length
     */
    const claimRun = (start, length)=>{
        let claimed = 0;
        while (claimed < length && claim(start + claimed))
        {
            claimed++;
        }
        if (claimed === length && holding(start + length))
        {
            /** @type {number[]} */
            const given = [];
            for (let index = start; index < start + length; index++)
            {
                if (givenOnce(index))
                {
                    given.push(first + index);
                }
            }
            return { page: first + start, given };
        }
        for (let index = start; index < start + claimed; index++)
        {
            unclaim(index);
        }
        return claimed === length ? false : null;
    };
    /** @type {Pages} */
    const self = {
        id,
        identity,
        memory,
        at,
        first,
        count,
        take(){
            check();
            for (let word = 0; word < words; word++)
            {
                for (let value = Atomics.load(used, word); value !== -1;
                    value = Atomics.load(used, word))
                {
                    // The word's lowest clear bit: ~w & (w + 1) keeps it alone.
                    const free = word * 32 + 31 - Math.clz32(~value & (value + 1));
                    if (free >= count)
                    {
                        return null;
                    }
                    if (claim(free))
                    {
                        if (!holding(free + 1))
                        {
                            unclaim(free);
                            return null;
                        }
                        return { page: first + free, given: givenOnce(free) };
                    }
                }
            }
            return null;
        },
        takeAt(page, length){
            check();
            const start = whole('pages', 'a page', page) - first;
            whole('pages', 'a run of', length, 1);
            if (!(start >= 0 && start + length <= count))
            {
                return null;
            }
            return claimRun(start, length) || null;
        },
        takeRun(length){
            check();
            if (!(Number.isInteger(length) && length > 0))
            {
                throw new RangeError(`pages: a run of ${length}`);
            }
            // The lowest run the hints say free, a hint word read once for the 32
            // pages it holds: a word all free or all taken is passed whole.
            // `[start, index)` is free so far.
            let start = 0;
            let index = 0;
            while (start + length <= count)
            {
                if (index - start >= length)
                {
                    const run = claimRun(start, length);
                    if (run !== null)
                    {
                        return run || null;
                    }
                    // Taken meanwhile: its hint is mended, look again from the next.
                    start++;
                    index = start;
                    continue;
                }
                const word = index >>> 5;
                const value = Atomics.load(used, word);
                const end = Math.min(count, (word + 1) << 5);
                if (value === 0)
                {
                    index = Math.min(end, start + length);
                }
                else if (value === -1)
                {
                    index = end;
                    start = end;
                }
                else
                {
                    for (; index < end && index - start < length; index++)
                    {
                        if ((value & (1 << (index & 31))) !== 0)
                        {
                            start = index + 1;
                        }
                    }
                }
            }
            return null;
        },
        give(page){
            check();
            const index = whole('pages', 'a page', page) - first;
            const was = index >= 0 && index < count ? Atomics.exchange(takers, index, 0) : 0;
            if (was === 0)
            {
                // A repair may have given it back while this thread was fenced.
                check();
                throw new Error(`pages: 0x${page.toString(16)} is not taken`);
            }
            if (was > 0)
            {
                Atomics.sub(head, H_UNPLACED, 1);
            }
            clearBit(index);
        },
        placed(page, length = 1){
            check();
            whole('pages', 'a page', page);
            whole('pages', 'a run of', length, 1);
            for (let index = page - first; index < page - first + length; index++)
            {
                if (!(index >= 0 && index < count)
                    || Atomics.compareExchange(takers, index, id, PLACED) !== id)
                {
                    check();
                    throw new Error(`pages: 0x${(first + index).toString(16)} was not taken`
                        + ` by opening ${id}, or was placed`);
                }
                Atomics.sub(head, H_UNPLACED, 1);
            }
        },
        takerOf: page=>{
            const word = page >= first && page < first + count
                ? Atomics.load(takers, page - first) : 0;
            return word > 0 ? word : 0;
        },
        gone(opening, recorded = ()=>false){
            check();
            if (opening === id || !(Number.isInteger(opening) && opening > 0))
            {
                throw new RangeError(`pages: opening ${opening} is not another's`);
            }
            // Fenced first: from its next call on it changes nothing; inside one,
            // it is waited for while it holds the grow lock (a grow).
            identity.identities.fence(opening);
            identity.identities.left(()=>Atomics.load(head, H_LOCK) === opening);
            if (Atomics.compareExchange(head, H_LOCK, opening, 0) === opening)
            {
                Atomics.add(head, H_BROKEN, 1);
            }
            let reclaimed = 0;
            let unplaced = 0;
            for (let index = 0; index < count; index++)
            {
                const word = Atomics.load(takers, index);
                if (word === opening)
                {
                    const kept = recorded(first + index);
                    if (Atomics.compareExchange(takers, index, opening, kept ? PLACED : 0)
                        === opening && !kept)
                    {
                        reclaimed++;
                    }
                }
                // The hint and the count made again from the words.
                const now = Atomics.load(takers, index);
                if (now === 0)
                {
                    clearBit(index);
                }
                else
                {
                    mend(index);
                }
                unplaced += now > 0 ? 1 : 0;
            }
            Atomics.store(head, H_UNPLACED, unplaced);
            Atomics.add(head, H_RECLAIMED, reclaimed);
            return reclaimed;
        },
        figures: ()=>({ lockedBy: Atomics.load(head, H_LOCK),
            locksBroken: Atomics.load(head, H_BROKEN),
            reclaimed: Atomics.load(head, H_RECLAIMED),
            unplaced: Atomics.load(head, H_UNPLACED) }),
        taken: page=>page >= first && page < first + count
            && Atomics.load(takers, page - first) !== 0,
        free(){
            let taken = 0;
            for (let word = 0; word < words; word++)
            {
                let value = Atomics.load(used, word);
                while (value !== 0)
                {
                    value &= value - 1;
                    taken++;
                }
            }
            return count - taken;
        },
    };
    // Said gone through this thread's table, the pages' repair runs too.
    identity.identities.onGone(id, opening=>{
        if (opening !== id)
        {
            self.gone(opening);
        }
    });
    return self;
}

/**
 * An arena (`arena.js`'s `Arena`) whose ranges are runs of pages of `pages`: what a
 * keeper opened on it (`openKeeper`'s `memory`) holds lies in the pages every other
 * taker of the memory takes from, under one account, the memory as long as what is
 * given. A range is whole pages; one of a page given before is zeroed as it is taken.
 *
 * @param {WebAssembly.Memory} memory  the memory the pages are of
 * @param {Pages} pages
 * @returns {import('./arena.js').Arena}
 */
// ponytail: a range smaller than a page takes a whole one; a placer inside pages if a
// keeper's small ranges are found to weigh.
export function pageArena(memory, pages){
    return {
        memory,
        // Its pages are the account's from the take: a range holds them all.
        holds: PAGE_BYTES,
        take(bytes, align = PAGE_BYTES){
            if (!(Number.isInteger(bytes) && bytes > 0 && Number.isInteger(Math.log2(align))))
            {
                return -1;
            }
            const length = Math.ceil(bytes / PAGE_BYTES);
            // A coarser alignment than a page: a run long enough to start on one.
            const unit = Math.max(align, PAGE_BYTES) / PAGE_BYTES;
            const run = pages.takeRun(length + unit - 1);
            if (run === null)
            {
                return -1;
            }
            const start = Math.ceil(run.page / unit) * unit;
            for (let page = run.page; page < run.page + length + unit - 1; page++)
            {
                if (page < start || page >= start + length)
                {
                    pages.give(page);
                }
            }
            for (const page of run.given)
            {
                if (page >= start && page < start + length)
                {
                    zero(bufferReaching(memory, (page + 1) * PAGE_BYTES), page * PAGE_BYTES,
                        PAGE_BYTES);
                }
            }
            // The keeper records the range as this answers, on the thread that took it:
            // a thread gone there is the keeper gone, and its cache with it.
            pages.placed(start, length);
            return start * PAGE_BYTES;
        },
        give(offset, bytes){
            for (let page = offset / PAGE_BYTES; page < (offset + bytes) / PAGE_BYTES; page++)
            {
                pages.give(page);
            }
        },
    };
}
