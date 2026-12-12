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
 * After the pages the account may have address room (`room`), which no take reaches:
 * a range reserved there (`reserveRun`) holds addresses and nothing of the account,
 * and its owner charges it a page of the account as each of its pages is reached
 * (`charge`), as a system with virtual memory commits a page of a reservation. A
 * room page's word after the pages' names its charge, so a give finds the charges
 * of its range there and a repair the one a thread stopped placing. A room page's
 * bit of the second set says it was charged: a reservation zeroes those as it
 * takes them, and the rest, never written, are zero and held by nothing.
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

import { deadlineOf, mayBlock, sharedOnly, waitFor, wake, whole } from './bell.js';
import { lengthOf, reaches, viewReaching, zero } from './bytes.js';
import { growMemory } from './memory64.js';
import { breakOwned, lockOwned, unlockOwned } from './identity.js';

/** A page: what a wasm memory grows by, and what the account hands out. */
export const PAGE_BYTES = 65536;

/**
 * The account's words before its bit sets and its takers: the lock its growing is
 * taken under (its taker's id), its count, how many spaces of frames it has words
 * for, the locks broken, the pages given back for takers gone and the pages taken
 * and not placed.
 */
const H_LOCK = 0;
const H_COUNT = 1;
const H_SPACES = 2;
const H_BROKEN = 3;
const H_RECLAIMED = 4;
/**
 * Of the demand, the part takers that are no space want (`withRoom`: a place, a
 * reach): a space gives for it past its share, as the run's own pages come before
 * any frame. Never more than the demand, so a taker that ended with its want in it
 * is met with the demand.
 */
const H_TAKERS = 5;
/**
 * The spaces of frames on the account (`openFrames`): the pages they want and
 * did not find, summed; the bell rung as a space gives pages for the demand,
 * with its sleepers; then a word a space (as many as the account was made for), 0 where none, else
 * one more than the pages its frames hold - the one record of them, which only
 * that space moves (and its repair makes again), so no two words disagree. While
 * its head is being made, the word is its maker's id, negated (`joinSpace`), so
 * one stopped before its head records it is found and the word freed (`unjoin`).
 */
const H_DEMAND = 6;
const H_ROOM = 7;
const H_ROOM_SLEEPS = 8;
/**
 * The commit charge, as a system with a page file keeps it: the frames backed in
 * every space - mapped or given a source, resident or on the disk - each one page
 * of the hot memory or of the page file. Its words: one a space, after the spaces'
 * words, the one record of that space's charge, which its repair makes again; the
 * account's charge is their sum, never a word of its own (word 9 unused), so a
 * charge given back is one step on its space's word. After the charges, an epoch a
 * space's word, moved on as each space joins it, which names a space with the word's
 * place (`joinSpace`). Then the limit it may not pass (the hot memory and the page
 * file's room), 0 for none.
 */
const H_COMMIT_LIMIT = 10;
/**
 * The pages of address room after the account's pages (`room`): ranges reserved
 * there are charged a page of the account as each of their pages is reached.
 */
const H_ROOM_PAGES = 11;
const H_SPACE_AT = 12;
/** The spaces of frames an account has words for unless it is told: a process each. */
const SPACES = 64;
/** A page's word once its taker placed it. */
const PLACED = -1;
/** How long a taker that is no space waits for the spaces of frames to give it pages. */
const ROOM_MS = 1000;

/**
 * The bytes the account of `count` pages and `room` pages of address room after
 * them takes: its head with a word for each of `spaces` spaces of frames (a process
 * each; 64 by default), two bit sets of whole words, a word a page (free, its
 * taker's, or placed), and a word a page of the room (the page of the account that
 * pays for it, once it is reached).
 *
 * @param {number} count @param {number} [spaces] @param {number} [room]
 */
export const pagesAccountBytes = (count, spaces = SPACES, room = 0)=>(H_SPACE_AT + 3 * spaces
    + 2 * Math.ceil((count + room) / 32) + count + 2 * room) * 4;

/**
 * The first index from `index` on whose page (`first + index`) is a multiple of
 * `unit`: a function of its own, so a search makes no closure.
 *
 * @param {number} index @param {number} unit @param {number} first
 */
const aligned = (index, unit, first)=>(unit === 1 ? index
    : Math.ceil((first + index) / unit) * unit - first);

/**
 * @typedef {Object} Pages
 * @property {() => ({ page: number, given: boolean } | null)} take
 *     the lowest free page; null where none is, or the memory would not grow to it
 * @property {(length: number, unit?: number) => ({ page: number, given: number[] } | null)}
 *     takeRun  `length` pages one after another from a page whose number is a multiple of
 *     `unit` (1 by default), the lowest such run free: its first page and those of it given
 *     before; null where none is, or the memory would not grow to it
 * @property {(page: number, length: number) => ({ page: number, given: number[] } | null)}
 *     takeAt  the `length` pages from `page`, where all are free: as `takeRun` answers;
 *     null where one is taken, they lie outside the account, or the memory would not grow
 * @property {(length: number) => (number | null)} reserveRun  `length` pages of the room
 *     one after another, the lowest such run free, taken as `takeRun` takes (to be
 *     `placed`) and charged nothing: its first page, its pages zeros; null where none is,
 *     or the memory would not grow to it
 * @property {(page: number) => (boolean | null)} charge  page `page` of a range reserved
 *     in the room and placed, charged a page of the account, placed with the range's
 *     mark: true; false where it was charged already (by another meanwhile too); null
 *     where it is not and no page of the account is free; throws for a page of no such
 *     range. A page charged is zeroed by the next reservation of it
 * @property {(page: number) => boolean} charged  whether room page `page` is charged
 * @property {(page: number) => number} uncharge  room page `page`'s charge given back, as
 *     its range is: 1; 0 where it has none; -1 where its charge was not placed with the
 *     range's mark any more (given by a host by hand), left as it is and its record cleared
 * @property {() => { free: number, frames: number, placed: number, marks: Map<number, number>,
 *     taken: Map<number, number> }} holders  who holds the account's pages now, one walk of
 *     the words read as they are - a figure, for a taker refused to say whom it waits for
 *     (an urgent reserve's `'held'`): the pages free; those every space's frames hold; those
 *     placed with no mark (the frames' among them); by mark, those placed with one (a
 *     memory's run, an arena of its own mark); by opening, those taken and not placed yet
 * @property {(page: number) => number} markOf  the mark page `page` is placed with (-2 or
 *     less), 0 for a page free, taken, or placed with none
 * @property {(mark: number) => number[]} marked  the account's pages placed with `mark` (-2
 *     or less), the room's not looked at: one walk of the words, read as they are
 * @property {number} room  the pages of address room after the account's pages
 * @property {(page: number) => void} give  a page taken, back; throws for one not taken
 * @property {(page: number, length?: number, mark?: number) => void} placed  the `length`
 *     pages from `page`, taken by this opening, placed where its owner keeps them: no
 *     longer given back if this opening is said gone; throws for one this opening did not
 *     take. `mark` (-2 or less) names whose placed pages they are, where an owner gives
 *     them back by it (`retake`): a memory's run its slot's; the rest -1, placed
 * @property {(page: number, mark?: number) => boolean} retake  page `page`, placed with
 *     `mark`, taken again by this opening, as its giving back begins: a thread that ends
 *     before it gives it leaves it its own, which its `gone` gives back; false, nothing
 *     changed, for one not placed with that mark - another owner's. With no mark, a page
 *     placed with none, for an owner whose own record says the page is its (a space's
 *     state page, by its page word)
 * @property {(id: number, recorded?: (page: number) => boolean) => number} gone  another
 *     opening's thread ended: the grow lock it held broken, and the pages it took and had
 *     not placed given back (how many) - but those `recorded` says the account's owner
 *     keeps somewhere of its own, placed now
 * @property {() => void} close  this opening ends of its own: the pages it took and never
 *     placed given back, its repair taken off its identity's table; calls after it throw
 * @property {() => number} demand  the pages spaces of frames want and did not find: one
 *     load, every space's slow path reads it
 * @property {(pages: number) => void} want  a space adds the pages it did not find
 * @property {(pages: number) => number} met  pages taken off the demand, never past 0:
 *     how many
 * @property {() => number} takersDemand  of the demand, what takers that are no space want
 *     (`withRoom`), which a space gives for past its share
 * @property {<T>(wanted: number, take: () => (T | null), refused: () => string) => T}
 *     withRoom  `take()`'s answer, the one way a taker that is no space takes pages (a
 *     place, a reach): where it answers null and a space's frames hold pages, the
 *     `wanted` pages the account lacks added to the demand once, and on a thread that
 *     may wait, `take` made again each time the room bell rings, a second at most; the
 *     demand taken off after. Throws a RangeError, `refused()` and why, where it is
 *     still null
 * @property {() => number} joinSpace  a space being made: its word taken as this opening's
 *     (its id, negated), or throws where every space the account has words for
 *     (`openPages`'s `spaces`) is taken. The space: its word's place and the word's epoch,
 *     moved on, which every call naming it checks - a space ended names no word again
 * @property {(space: number) => void} joined  space `space`'s word, being made by any
 *     opening, made a space's that holds nothing: its maker recorded it in its head,
 *     whoever finishes the making
 * @property {(opening: number) => number} unjoin  every word `opening` took as a space
 *     being made freed (how many): what a maker stopped before it recorded its space
 *     left
 * @property {number} spaces  how many spaces of frames the account has words for
 * @property {(space: number) => void} endSpace  a space ended: its word free again; nothing
 *     for a space ended already, whoever holds its word since
 * @property {(space: number, delta: number) => void} hold  the pages space `space`'s frames
 *     hold moved by `delta`
 * @property {(space: number, held: number) => void} holdNow  the pages space `space`'s frames
 *     hold, said again (its repair, from its words)
 * @property {(space: number, frames: number) => boolean} commit  `frames` frames of space
 *     `space` charged, where the charge stays within the limit; false, nothing charged,
 *     where it would pass it or the space has ended
 * @property {(space: number, frames: number) => void} uncommit  `frames` frames' charge
 *     given back: one step on the space's word, never a wait nor a lock; nothing where
 *     the space ended
 * @property {(space: number, frames: number) => void} commitNow  space `space`'s charge,
 *     said again (its repair, from its words)
 * @property {number} limit  the most frames every space may back at once, the hot pages
 *     and the page file's room, in pages; 0 for none
 * @property {(limit: number) => void} setLimit  the commit limit set, in pages (its maker's,
 *     `createMemory`); 0 for none
 * @property {(space: number) => number} heldBy  the pages space `space`'s frames hold
 * @property {(space: number) => number} heldByOthers  the pages every other space's frames
 *     hold: a walk of the spaces' words, on a slow path only
 * @property {() => number} share  the account's pages over the spaces open now, rounded down
 * @property {() => number} roomSeen  the room bell's count, before a wait on it
 * @property {(seen: number, timeoutMs: number) => void} waitRoom  waits until the room bell
 *     moves from `seen` (a space gave pages for the demand) or `timeoutMs` passed; serves
 *     meanwhile, as every wait of Cellar does
 * @property {() => void} ringRoom  pages were given for the demand: its sleepers woken
 * @property {(page: number) => number} takerOf  the opening that took `page` and has not
 *     placed it; 0 for a page placed or free
 * @property {(page: number) => boolean} taken
 * @property {() => number} free  how many pages are free, the room's not counted
 * @property {() => { lockedBy: number, locksBroken: number, reclaimed: number,
 *     unplaced: number, demand: number, spaces: number, held: number, committed: number,
 *     limit: number }} figures  the grow
 *     lock's holder (0 for none), the locks broken and pages given back for openings gone,
 *     and the pages taken and not placed now - a count `gone` makes again while others may
 *     take pages, so off by the takes made meanwhile until the next `gone`; the spaces'
 *     demand, how many are open and the pages their frames hold; the frames charged and
 *     the limit
 * @property {number} id  this opening's id, its thread's identity's: what the host says gone
 * @property {import('./identity.js').Identity} identity  its thread's identity, which the
 *     primitives built on the pages (the frames) check and say gone through
 * @property {WebAssembly.Memory} memory  the memory the pages and their account are of
 * @property {number} at  the account's byte in the memory (`pagesAccountBytes(count)` long)
 * @property {number} first  the first page handed out, a page number of the memory
 * @property {number} count  how many are handed out at most, the room's not counted
 */

/**
 * Opens the account of pages `[first, first + count)` of `memory` and the `room`
 * pages after them, kept at byte `at` (`pagesAccountBytes(count, spaces, room)`
 * long, outside those pages, in what the memory holds already). The memory may hold
 * fewer pages than that: it grows as pages past it are given, up to its maximum.
 *
 * @param {{ memory: WebAssembly.Memory, at: number, first?: number, count: number,
 *     identity: import('./identity.js').Identity, spaces?: number, room?: number }} where
 *     `identity`: this thread's, whose fence every change checks; `spaces`: the spaces of
 *     frames (a process each) it keeps a word for, 64 by default, `room`: the pages of
 *     address room after its pages (0 by default), both chosen when it is made - every
 *     opening of it says the same
 * @returns {Pages}
 */
export function openPages({ memory, at, first = 0, count, identity, spaces = SPACES, room = 0 }){
    if (typeof identity?.check !== 'function')
    {
        throw new TypeError('pages: opened with no identity (identity.js\'s join)');
    }
    if (!(Number.isInteger(count) && count > 0 && Number.isInteger(first) && first >= 0
        && Number.isInteger(at) && at >= 0 && at % 4 === 0
        && Number.isInteger(spaces) && spaces >= 1 && spaces <= 1 << 16
        && Number.isInteger(room) && room >= 0 && count + room < 2 ** 31))
    {
        throw new RangeError(`pages: ${count} pages from ${first} and ${room} of room, their`
            + ` account at ${at}, ${spaces} spaces`);
    }
    sharedOnly(memory.buffer, 'pages');
    // The pages and the room after them, one word and two bits each.
    const total = count + room;
    const words = Math.ceil(total / 32);
    const accountEnd = at + pagesAccountBytes(count, spaces, room);
    const HEAD_WORDS = H_SPACE_AT + 3 * spaces;
    /**
     * The epochs a word of a space goes by before they come round: a space is its word's
     * place and the epoch that word had as the space joined it (`epoch * spaces + place`),
     * so a call for a space ended - an end resumed, a repair late - never reaches the
     * space that joined the word next. Kept to an int32 with one more (a frames' head
     * records it so).
     */
    const epochs = Math.floor((2 ** 31 - 1) / spaces);
    /** Space `space`'s charge, after the spaces' words. @param {number} space */
    const chargeOf = space=>spaceWord(space) + spaces;
    /** Space `space`'s word's epoch, after the charges. @param {number} space */
    const epochOf = space=>spaceWord(space) + 2 * spaces;
    /**
     * Whether space `space` has ended (`endSpace`): its word free, or another space's
     * since (its epoch moved on) - the one guard of every call that charges or holds it,
     * so none opens it again with a charge or a count, nor reaches the word's next space.
     *
     * @param {number} space
     */
    const ended = space=>Atomics.load(head, epochOf(space)) !== Math.floor(space / spaces)
        || Atomics.load(head, spaceWord(space)) === 0;
    /**
     * Space `space`'s count of pages held moved by `value` (or, `absolute`, its word
     * made `value`), unless it has ended: one compare-exchange against an end.
     *
     * @param {number} space @param {number} value @param {boolean} absolute
     */
    const holdSpace = (space, value, absolute)=>{
        // A count is an int32: a fraction or Infinity would be cut by the word.
        whole('pages', 'a count of pages held', value, -(2 ** 31), 2 ** 31 - 1);
        const word = spaceWord(space);
        for (let was = Atomics.load(head, word); !ended(space); was = Atomics.load(head, word))
        {
            const next = absolute ? value : was + value;
            // Only endSpace ends a space: a word of 1 is one that holds nothing.
            if (!(next >= 1 && next <= 2 ** 31 - 1))
            {
                throw new RangeError(`pages: space ${space} holds ${was - 1} pages, not`
                    + ` ${next - 1}: ${next < 1 ? 'more let go of than it held'
                        : 'past an int32'}`);
            }
            if (Atomics.compareExchange(head, word, was, next) === was)
            {
                return;
            }
        }
    };
    /** The account's charge: every space's, summed, one load a space. */
    const committed = ()=>{
        let sum = 0;
        for (let space = 0; space < spaces; space++)
        {
            sum += Atomics.load(head, H_SPACE_AT + spaces + space);
        }
        return sum;
    };
    /** A count of frames charged, checked an int32 of 0 or more. @param {number} frames */
    const framesWhole = frames=>whole('pages', 'a count of frames', frames, 0, 2 ** 31 - 1);
    /**
     * `mark`, a placed page's word for whose it is (`placed`, `retake`), checked an
     * int32 of -2 or less: past that it would wrap to a taker's id in the word.
     *
     * @param {number} mark
     */
    const markWord = mark=>-whole('pages', 'a mark\'s size', -mark, 2, 2 ** 31);
    /**
     * Space `space`'s word, the space checked whole and one of this account's: one
     * past them would write into the bit sets and the takers.
     *
     * @param {number} space
     */
    const spaceWord = space=>H_SPACE_AT
        + whole('pages', 'a space', space, 0, epochs * spaces - 1) % spaces;
    if (!reaches(memory, accountEnd))
    {
        throw new RangeError('pages: the memory does not hold the account');
    }
    if (at < (first + total) * PAGE_BYTES && accountEnd > first * PAGE_BYTES)
    {
        throw new RangeError('pages: the account lies in the pages it hands out');
    }
    const head = new Int32Array(memory.buffer, at, HEAD_WORDS);
    // The account says how many pages it is of: one opened by another thread with
    // another count would read the bits of other pages.
    const said = Atomics.compareExchange(head, H_COUNT, 0, count);
    const saidSpaces = Atomics.compareExchange(head, H_SPACES, 0, spaces);
    // The room 1 more, so an account of none says so too.
    const saidRoom = Atomics.compareExchange(head, H_ROOM_PAGES, 0, room + 1);
    if (saidSpaces !== 0 && saidSpaces !== spaces)
    {
        throw new RangeError(`pages: the account at ${at} has words for ${saidSpaces} spaces,`
            + ` not ${spaces}`);
    }
    if (said !== 0 && said !== count)
    {
        throw new RangeError(`pages: the account at ${at} is of ${said} pages, not ${count}`);
    }
    if (saidRoom !== 0 && saidRoom !== room + 1)
    {
        throw new RangeError(`pages: the account at ${at} has ${saidRoom - 1} pages of room,`
            + ` not ${room}`);
    }
    const used = new Int32Array(memory.buffer, at + HEAD_WORDS * 4, words);
    const once = new Int32Array(memory.buffer, at + (HEAD_WORDS + words) * 4, words);
    /**
     * Each page's word: 0 free, its taker's id while not placed, PLACED (-1) or an
     * owner's mark (-2 or less: whose placed page it is) once placed.
     */
    const takers = new Int32Array(memory.buffer, at + (HEAD_WORDS + 2 * words) * 4, total);
    /**
     * Each room page's charge: 0 none, else 1 more than the index of the page of the
     * account that pays for it, placed with the room page's own word (its range's
     * mark). Written before that page is placed, so a repair that finds the page
     * still its taker's knows whose it is.
     */
    const charges = new Int32Array(memory.buffer, at + (HEAD_WORDS + 2 * words + total) * 4,
        room);
    const id = identity.id;
    let closed = false;
    /**
     * Head word `word` lowered by `by`, never past 0: how much.
     *
     * @param {number} word @param {number} by
     */
    const lower = (word, by)=>{
        if (!(by > 0))
        {
            return 0;
        }
        for (let was = Atomics.load(head, word); was > 0; was = Atomics.load(head, word))
        {
            const taken = Math.min(was, by);
            if (Atomics.compareExchange(head, word, was, was - taken) === was)
            {
                return taken;
            }
        }
        return 0;
    };
    /** Its fence, then whether this opening was closed: every call's first. */
    const check = ()=>{
        identity.check();
        if (closed)
        {
            throw new Error('pages: this opening is closed');
        }
    };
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
        return true;
    };
    /** A page this opening claimed, free again. @param {number} index */
    const unclaim = index=>{
        if (Atomics.compareExchange(takers, index, id, 0) === id)
        {
            clearBit(index);
        }
    };
    /** Marks `index` given once (charged, in the room): whether it was before. @param {number} index */
    const givenOnce = index=>{
        const bit = 1 << (index & 31);
        return (Atomics.or(once, index >>> 5, bit) & bit) !== 0;
    };
    /** Whether `index` was given once (charged, in the room). @param {number} index */
    const wasGiven = index=>(Atomics.load(once, index >>> 5) & 1 << (index & 31)) !== 0;
    /** The memory's bytes as far as a reservation last zeroed (`viewReaching`). */
    let memoryBytes = new Uint8Array(memory.buffer);
    /**
     * The account's lock, where `opening` holds it, broken: fenced first, and waited
     * for while inside (a grow). The commit charge it may leave half moved is made
     * again by its frames' `gone` (`commitNow`), which alone knows the pages they
     * record: so no page is reclaimed here.
     *
     * @param {number} opening
     */
    const breakLock = opening=>{
        identity.identities.fence(opening);
        if (breakOwned(head, H_LOCK, opening, identity.identities))
        {
            Atomics.add(head, H_BROKEN, 1);
        }
    };
    /**
     * The account's lock taken, its holder's id in it: around a grow, or a change of
     * the commit charge, whose two words (the account's and a space's) move together.
     * A holder fenced or gone is broken free on the way (`breakLock`); no closure,
     * so a take makes nothing.
     */
    const lockAccount = ()=>{
        lockOwned(head, H_LOCK, identity, breakLock, 'pages');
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
        lockAccount();
        try
        {
            // Its length asked anew: a stale one would grow it more than it needs.
            const short = bytes - lengthOf(memory);
            if (short > 0)
            {
                growMemory(memory, Math.ceil(short / PAGE_BYTES));
            }
            return true;
        }
        catch {
            return false;
        }
        finally
        {
            unlockOwned(head, H_LOCK, identity);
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
        /**
         * The run answered: until then every page claimed goes back, whatever throws (a
         * grow lock held, `LockHeld`), so a refused take holds none.
         *
         * @type {{ page: number, given: number[] } | null}
         */
        let run = null;
        try
        {
            while (claimed < length && claim(start + claimed))
            {
                claimed++;
            }
            if (!(claimed === length && holding(start + length)))
            {
                return claimed === length ? false : null;
            }
            /** @type {number[]} */
            const given = [];
            for (let index = start; index < start + length; index++)
            {
                if (index < count)
                {
                    if (givenOnce(index))
                    {
                        given.push(first + index);
                    }
                }
                // A room page charged under a reservation before: zeroed, then its bit
                // cleared, so one this stops between is zeroed by the next.
                else if (wasGiven(index))
                {
                    const byte = (first + index) * PAGE_BYTES;
                    memoryBytes = viewReaching(memoryBytes, memory, byte + PAGE_BYTES);
                    zero(memoryBytes, byte, PAGE_BYTES);
                    Atomics.and(once, index >>> 5, ~(1 << (index & 31)));
                }
            }
            run = { page: first + start, given };
            return run;
        }
        finally
        {
            if (run === null)
            {
                for (let index = start; index < start + claimed; index++)
                {
                    unclaim(index);
                }
            }
        }
    };
    /**
     * The pages `opening` took and never placed given back, but those
     * `recorded` keeps (placed for it), and those a room page's charge names
     * (placed with its range's mark, as `charge` would have); the hints made again
     * from the words. How many went back.
     *
     * @param {number} opening @param {(page: number) => boolean} recorded
     */
    const reclaim = (opening, recorded)=>{
        // A charge recorded and not placed yet, by `charge` or taken back by
        // `uncharge`: the room page's again. Its range's word is a mark while the
        // record is set: a give clears the record before it takes the page back.
        for (let slot = 0; slot < room; slot++)
        {
            const charge = Atomics.load(charges, slot) - 1;
            if (charge >= 0 && Atomics.load(takers, charge) === opening)
            {
                const mark = Atomics.load(takers, count + slot);
                if (mark < 0)
                {
                    Atomics.compareExchange(takers, charge, opening, mark);
                }
                // A record no range holds: let go of, its page given back below.
                else
                {
                    Atomics.compareExchange(charges, slot, charge + 1, 0);
                }
            }
        }
        let reclaimed = 0;
        for (let index = 0; index < total; index++)
        {
            const word = Atomics.load(takers, index);
            if (word === opening)
            {
                const kept = recorded(first + index);
                if (Atomics.compareExchange(takers, index, opening, kept ? PLACED : 0)
                    === opening)
                {
                    reclaimed += kept ? 0 : 1;
                }
            }
            // The hint made again from the word.
            const now = Atomics.load(takers, index);
            if (now === 0)
            {
                clearBit(index);
            }
            else
            {
                mend(index);
            }
        }
        Atomics.add(head, H_RECLAIMED, reclaimed);
        return reclaimed;
    };
    /**
     * The lowest run of `length` free pages of index `[lo, hi)` whose first page is
     * a multiple of `unit`, claimed whole (`claimRun`); null where none is, or the
     * memory would not grow to it. A hint word is read once for the 32 pages it
     * holds: a word all free or all taken is passed whole.
     *
     * @param {number} lo @param {number} hi @param {number} length @param {number} unit
     */
    const lowestRun = (lo, hi, length, unit)=>{
        if (!(Number.isInteger(length) && length > 0))
        {
            throw new RangeError(`pages: a run of ${length}`);
        }
        // `[start, index)` is free so far; a run starts only where it is aligned.
        let start = aligned(lo, unit, first);
        let index = start;
        while (start + length <= hi)
        {
            index = Math.max(index, start);
            if (index - start >= length)
            {
                const run = claimRun(start, length);
                if (run !== null)
                {
                    return run || null;
                }
                // Taken meanwhile: its hint is mended, look again from the next.
                start = aligned(start + 1, unit, first);
                index = start;
                continue;
            }
            const word = index >>> 5;
            const value = Atomics.load(used, word);
            const end = Math.min(hi, (word + 1) << 5);
            if (value === 0)
            {
                index = Math.min(end, start + length);
            }
            else if (value === -1)
            {
                index = end;
                start = aligned(end, unit, first);
            }
            else
            {
                for (; index < end && index - start < length; index++)
                {
                    if ((value & (1 << (index & 31))) !== 0)
                    {
                        start = aligned(index + 1, unit, first);
                    }
                }
            }
        }
        return null;
    };
    /** @type {Pages} */
    const self = {
        id,
        identity,
        memory,
        at,
        first,
        count,
        spaces,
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
                        // Given back however the grow ends, a throw included.
                        let held = false;
                        try
                        {
                            held = holding(free + 1);
                        }
                        finally
                        {
                            if (!held)
                            {
                                unclaim(free);
                            }
                        }
                        return held ? { page: first + free, given: givenOnce(free) } : null;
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
        takeRun(length, unit = 1){
            check();
            if (!(Number.isInteger(unit) && unit > 0))
            {
                throw new RangeError(`pages: runs aligned to ${unit} pages`);
            }
            return lowestRun(0, count, length, unit);
        },
        reserveRun(length){
            check();
            return lowestRun(count, total, length, 1)?.page ?? null;
        },
        charge(page){
            check();
            const index = whole('pages', 'a page', page) - first;
            const mark = index >= count && index < total ? Atomics.load(takers, index) : 0;
            if (!(mark < 0))
            {
                throw new RangeError(`pages: 0x${page.toString(16)} is no page of a range`
                    + ' reserved in the room and placed');
            }
            const slot = index - count;
            if (Atomics.load(charges, slot) !== 0)
            {
                return false;
            }
            const taken = self.take();
            if (taken === null)
            {
                // Charged by another meanwhile, it took the last free page: not refused.
                return Atomics.load(charges, slot) !== 0 ? false : null;
            }
            // Written from the record on: zeroed by the next reservation of it. Marked
            // before the record, so no page another may write lacks it; a charge
            // refused marks none.
            givenOnce(index);
            // Recorded before it is placed: a repair that finds it still this
            // opening's places it for the room page (`reclaim`).
            const charge = taken.page - first;
            if (Atomics.compareExchange(charges, slot, 0, charge + 1) !== 0)
            {
                self.give(taken.page);
                return false;
            }
            const was = Atomics.compareExchange(takers, charge, id, mark);
            // Neither this opening's nor placed for the page: a repair gave it back
            // while this thread, fenced, was in here - so is the record.
            if (was !== id && was !== mark)
            {
                Atomics.compareExchange(charges, slot, charge + 1, 0);
                check();
            }
            return true;
        },
        charged: page=>page >= first + count && page < first + total
            && Atomics.load(charges, page - first - count) !== 0,
        uncharge(page){
            check();
            const index = whole('pages', 'a page', page) - first;
            const mark = index >= count && index < total ? Atomics.load(takers, index) : 0;
            const slot = index - count;
            const charge = mark < 0 ? Atomics.load(charges, slot) - 1 : -1;
            if (charge < 0)
            {
                return 0;
            }
            // Taken again before its record is cleared: one that ends between leaves
            // it the room page's again (`reclaim`), after, its own to give back.
            const ours = Atomics.compareExchange(takers, charge, mark, id) === mark;
            Atomics.store(charges, slot, 0);
            if (!ours)
            {
                return -1;
            }
            self.give(first + charge);
            return 1;
        },
        marked(mark){
            markWord(mark);
            /** @type {number[]} */
            const found = [];
            // A plain read of each word, the one walk: whoever gives one back takes it
            // again by its mark first (`retake`), which a stale read loses.
            for (let index = 0; index < count; index++)
            {
                if (takers[index] === mark)
                {
                    found.push(first + index);
                }
            }
            return found;
        },
        holders(){
            /** @type {Map<number, number>} */
            const marks = new Map();
            /** @type {Map<number, number>} */
            const taken = new Map();
            let placed = 0;
            let free = 0;
            // Plain reads, one walk: a figure of now, as `marked` is.
            for (let index = 0; index < count; index++)
            {
                const word = takers[index];
                if (word === 0)
                {
                    free++;
                }
                else if (word === PLACED)
                {
                    placed++;
                }
                else if (word < PLACED)
                {
                    marks.set(word, (marks.get(word) ?? 0) + 1);
                }
                else
                {
                    taken.set(word, (taken.get(word) ?? 0) + 1);
                }
            }
            return { free, frames: self.heldByOthers(-1), placed, marks, taken };
        },
        markOf: page=>{
            const word = page >= first && page < first + total
                ? Atomics.load(takers, page - first) : 0;
            return word < PLACED ? word : 0;
        },
        get room(){
            return room;
        },
        give(page){
            check();
            const index = whole('pages', 'a page', page) - first;
            const was = index >= 0 && index < total ? Atomics.exchange(takers, index, 0) : 0;
            if (was === 0)
            {
                // A repair may have given it back while this thread was fenced.
                check();
                throw new Error(`pages: 0x${page.toString(16)} is not taken`);
            }
            clearBit(index);
        },
        placed(page, length = 1, mark = PLACED){
            check();
            whole('pages', 'a page', page);
            whole('pages', 'a run of', length, 1);
            if (mark !== PLACED)
            {
                markWord(mark);
            }
            for (let index = page - first; index < page - first + length; index++)
            {
                if (!(index >= 0 && index < total)
                    || Atomics.compareExchange(takers, index, id, mark) !== id)
                {
                    check();
                    throw new Error(`pages: 0x${(first + index).toString(16)} was not taken`
                        + ` by opening ${id}, or was placed`);
                }
            }
        },
        retake(page, mark){
            check();
            // No mark given: a page placed with none (an owner's own record says whose);
            // -1 named as a mark is no mark's size, refused.
            const was = mark === undefined ? PLACED : markWord(mark);
            const index = whole('pages', 'a page', page) - first;
            if (!(index >= 0 && index < total)
                || Atomics.compareExchange(takers, index, was, id) !== was)
            {
                return false;
            }
            return true;
        },
        takerOf: page=>{
            const word = page >= first && page < first + total
                ? Atomics.load(takers, page - first) : 0;
            return word > 0 ? word : 0;
        },
        gone(opening, recorded = ()=>false){
            check();
            if (opening === id || !(Number.isInteger(opening) && opening > 0))
            {
                throw new RangeError(`pages: opening ${opening} is not another's`);
            }
            breakLock(opening);
            return reclaim(opening, recorded);
        },
        /**
         * This opening ends of its own: the pages it took and never placed given
         * back, as for one said gone, and its repair taken off the identity's
         * table. Pages placed are the memory's, as they were. Calls after it throw.
         * Never refuses: a thread fenced changes nothing (its gone gave its pages
         * back), and a second close does nothing.
         */
        close(){
            if (closed)
            {
                return;
            }
            if (!identity.fenced())
            {
                reclaim(id, ()=>false);
            }
            unrepair();
            closed = true;
        },
        demand: ()=>Atomics.load(head, H_DEMAND),
        want: wanted=>{
            Atomics.add(head, H_DEMAND, wanted);
        },
        met: given=>{
            const taken = lower(H_DEMAND, given);
            lower(H_TAKERS, Atomics.load(head, H_TAKERS) - Atomics.load(head, H_DEMAND));
            return taken;
        },
        takersDemand: ()=>Atomics.load(head, H_TAKERS),
        withRoom(wanted, take, refused){
            check();
            const got = take();
            if (got !== null)
            {
                return got;
            }
            // Asked only where a space could give and this thread waits for it: a demand
            // nobody takes would have the spaces evict for nothing.
            if (self.heldByOthers(-1) === 0)
            {
                throw new RangeError(`${refused()}; no space of frames holds a page to give`);
            }
            if (!mayBlock())
            {
                throw new RangeError(`${refused()}; this thread may not wait for the spaces`
                    + ' of frames to give pages');
            }
            // A run not found among enough pages free asks its whole length: pages
            // given may make one.
            const free = self.free();
            const asked = wanted > free ? wanted - free : wanted;
            Atomics.add(head, H_DEMAND, asked);
            Atomics.add(head, H_TAKERS, asked);
            const deadline = deadlineOf(ROOM_MS);
            try
            {
                // The bell read before each take: pages given between are seen by it.
                // Taken once more past the deadline: a page given back with no ring (a
                // give of another range) is free all the same.
                let late = false;
                for (;;)
                {
                    const seen = Atomics.load(head, H_ROOM);
                    const again = take();
                    if (again !== null)
                    {
                        return again;
                    }
                    if (late)
                    {
                        break;
                    }
                    late = waitFor(head, H_ROOM, seen, H_ROOM_SLEEPS, deadline) === 'timed-out';
                }
            }
            finally
            {
                lower(H_TAKERS, asked);
                self.met(asked);
            }
            throw new RangeError(`${refused()}; ${asked} pages asked of the spaces of frames,`
                + ` none given in ${ROOM_MS} ms`);
        },
        joinSpace: ()=>{
            check();
            // Under the lock, as an end: the word's epoch moved on before the word is
            // taken, so an end of the word's space before - resumed, late - finds it moved
            // and does nothing, whatever the word holds after.
            let space = -1;
            lockAccount();
            for (let place = 0; place < spaces && space < 0; place++)
            {
                if (Atomics.load(head, H_SPACE_AT + place) === 0)
                {
                    const word = H_SPACE_AT + 2 * spaces + place;
                    // A bounded word: it holds an epoch below `epochs`, never past 2^31 - 1.
                    const epoch = (Atomics.load(head, word) + 1) % epochs;
                    Atomics.store(head, word, epoch);
                    Atomics.store(head, H_SPACE_AT + place, -id);
                    space = epoch * spaces + place;
                }
            }
            unlockOwned(head, H_LOCK, identity);
            if (space < 0)
            {
                throw new RangeError(`pages: all ${spaces} spaces of frames the account has`
                    + ' words for are open');
            }
            return space;
        },
        joined: space=>{
            check();
            const word = spaceWord(space);
            const was = Atomics.load(head, word);
            if (was < 0 && !ended(space))
            {
                Atomics.compareExchange(head, word, was, 1);
            }
        },
        unjoin: opening=>{
            whole('pages', 'an opening', opening, 1, 2 ** 31 - 1);
            let freed = 0;
            for (let space = 0; space < spaces; space++)
            {
                freed += Atomics.compareExchange(head, H_SPACE_AT + space, -opening, 0)
                    === -opening ? 1 : 0;
            }
            return freed;
        },
        endSpace: space=>{
            const charge = chargeOf(space);
            // Under the lock, the charge off before the word is freed: a commit sees
            // the space open with its charge or ended with none, and a space that
            // joins the word next finds no charge of the last. A give back meanwhile
            // finds its word moved, looks again and finds the space ended. Only an open
            // space of this epoch: an end again - resumed, or of an opening that saw it
            // under way - does nothing, the word free or another's.
            lockAccount();
            if (!ended(space))
            {
                Atomics.store(head, charge, 0);
                Atomics.store(head, spaceWord(space), 0);
            }
            unlockOwned(head, H_LOCK, identity);
        },
        commit: (space, frames)=>{
            // The space and the count checked before the lock is taken: a throw inside
            // would keep it.
            const charge = chargeOf(space);
            framesWhole(frames);
            lockAccount();
            const most = Atomics.load(head, H_COMMIT_LIMIT);
            // The commits one at a time, under the lock; a give back meanwhile only
            // lowers a space's word, so a sum read before it is high, never low: the
            // limit is never passed.
            const was = committed();
            // A space ended is charged nothing: refused as past the limit is, under
            // the lock its frames may hold too (no throw inside it).
            const within = (most === 0 || was + frames <= most) && !ended(space);
            if (within)
            {
                Atomics.add(head, charge, frames);
            }
            unlockOwned(head, H_LOCK, identity);
            return within;
        },
        uncommit: (space, frames)=>{
            check();
            const charge = chargeOf(space);
            framesWhole(frames);
            // One step on the space's word, no lock: lowering a charge never passes the
            // limit, so it never waits and never meets a lock held. Its space ended
            // meanwhile (its word set to 0): nothing to give back.
            for (let was = Atomics.load(head, charge); !ended(space);
                was = Atomics.load(head, charge))
            {
                if (was < frames)
                {
                    throw new RangeError(`pages: space ${space} is charged ${was} frames, not`
                        + ` ${frames} to give back`);
                }
                if (Atomics.compareExchange(head, charge, was, was - frames) === was)
                {
                    return;
                }
            }
        },
        commitNow: (space, frames)=>{
            const charge = chargeOf(space);
            framesWhole(frames);
            // The space's charge from its words, under the account's lock as a commit
            // adds to it; its give backs are its frames', which its repair holds the
            // frames' lock against. An ended space keeps none, and its word is not its.
            lockAccount();
            if (!ended(space))
            {
                Atomics.store(head, charge, frames);
            }
            unlockOwned(head, H_LOCK, identity);
        },
        get limit(){
            return Atomics.load(head, H_COMMIT_LIMIT);
        },
        setLimit: limitNow=>{
            whole('pages', 'a commit limit', limitNow, 0, 2 ** 31 - 1);
            Atomics.store(head, H_COMMIT_LIMIT, limitNow);
        },
        hold: (space, delta)=>{
            holdSpace(space, delta, false);
        },
        holdNow: (space, held)=>{
            holdSpace(space, held + 1, true);
        },
        heldBy: space=>(ended(space) ? 0 : Math.max(0, Atomics.load(head, spaceWord(space)) - 1)),
        heldByOthers: space=>{
            let held = 0;
            // -1: no space's, a taker's that is none.
            const own = space < 0 ? -1 : spaceWord(space);
            for (let other = H_SPACE_AT; other < H_SPACE_AT + spaces; other++)
            {
                const word = Atomics.load(head, other);
                held += other !== own && word > 0 ? word - 1 : 0;
            }
            return held;
        },
        share: ()=>{
            let open = 0;
            for (let space = 0; space < spaces; space++)
            {
                open += Atomics.load(head, H_SPACE_AT + space) > 0 ? 1 : 0;
            }
            return Math.floor(count / Math.max(1, open));
        },
        roomSeen: ()=>Atomics.load(head, H_ROOM),
        waitRoom: (seen, timeoutMs)=>{
            waitFor(head, H_ROOM, seen, H_ROOM_SLEEPS, deadlineOf(timeoutMs));
        },
        ringRoom: ()=>{
            Atomics.add(head, H_ROOM, 1);
            wake(head, H_ROOM, H_ROOM_SLEEPS);
        },
        figures: ()=>{
            // The words are the truth of it: a count beside them would be another
            // record a repair makes again, over what other threads did meanwhile.
            let unplacedNow = 0;
            for (let index = 0; index < total; index++)
            {
                unplacedNow += takers[index] > 0 ? 1 : 0;
            }
            let open = 0;
            let held = 0;
            for (let space = 0; space < spaces; space++)
            {
                const word = Atomics.load(head, H_SPACE_AT + space);
                open += word > 0 ? 1 : 0;
                held += word > 0 ? word - 1 : 0;
            }
            return { lockedBy: Atomics.load(head, H_LOCK),
                locksBroken: Atomics.load(head, H_BROKEN),
                reclaimed: Atomics.load(head, H_RECLAIMED),
                unplaced: unplacedNow, demand: Atomics.load(head, H_DEMAND),
                spaces: open, held, committed: committed(),
                limit: Atomics.load(head, H_COMMIT_LIMIT) };
        },
        taken: page=>page >= first && page < first + total
            && Atomics.load(takers, page - first) !== 0,
        free(){
            let taken = 0;
            // The pages' words only: the room after them is no take's.
            for (let word = 0; word << 5 < count; word++)
            {
                const past = count - (word << 5);
                let value = Atomics.load(used, word) & (past >= 32 ? -1 : (1 << past) - 1);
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
    const unrepair = identity.identities.onGone(id, opening=>{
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
 * @param {number} [mark]  what its pages are placed with (`placed`): -2 or less, an
 *     owner's own, where `end` is to find them; -1 (placed, no one's) by default
 * @returns {import('./arena.js').Arena & { end: () => void,
 *     extend: (offset: number, from: number, to: number) => boolean }}
 */
// ponytail: a range smaller than a page takes a whole one; a placer inside pages if a
// keeper's small ranges are found to weigh.
export function pageArena(memory, pages, mark = PLACED){
    // Checked here, not at the first take: a take refused after its pages were taken
    // would hold them.
    if (mark !== PLACED)
    {
        whole('pages', 'an arena\'s mark\'s size', -mark, 2, 2 ** 31);
    }
    /** The memory's bytes, as far as a take last needed them (`viewReaching`). */
    let memoryBytes = new Uint8Array(memory.buffer);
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
            // A coarser alignment than a page: a run that starts on one.
            const run = pages.takeRun(length, Math.max(align, PAGE_BYTES) / PAGE_BYTES);
            if (run === null)
            {
                return -1;
            }
            const start = run.page;
            // Indexed: an iterator of the array is an object a take makes where the
            // engine does not elide it (Node 26).
            const given = run.given;
            for (let i = 0; i < given.length; i++)
            {
                const page = given[i];
                if (page >= start && page < start + length)
                {
                    memoryBytes = viewReaching(memoryBytes, memory, (page + 1) * PAGE_BYTES);
                    zero(memoryBytes, page * PAGE_BYTES, PAGE_BYTES);
                }
            }
            // The keeper records the range as this answers, on the thread that took it:
            // a thread gone there is the keeper gone, and its cache with it.
            pages.placed(start, length, mark);
            return start * PAGE_BYTES;
        },
        extend(offset, from, to){
            const page = (offset + from) / PAGE_BYTES;
            const length = (to - from) / PAGE_BYTES;
            if (!(Number.isInteger(page) && Number.isInteger(length) && length > 0))
            {
                throw new RangeError(`pages: an arena's range extended from ${from} to ${to}`
                    + ` bytes of ${offset}: whole pages`);
            }
            const run = pages.takeAt(page, length);
            if (run === null)
            {
                return false;
            }
            // Given back where it cannot be placed: a page taken here is no one's else.
            try
            {
                const given = run.given;
                for (let i = 0; i < given.length; i++)
                {
                    memoryBytes = viewReaching(memoryBytes, memory, (given[i] + 1) * PAGE_BYTES);
                    zero(memoryBytes, given[i] * PAGE_BYTES, PAGE_BYTES);
                }
                pages.placed(page, length, mark);
            }
            catch (e){
                for (let k = 0; k < length; k++)
                {
                    pages.give(page + k);
                }
                throw e;
            }
            return true;
        },
        give(offset, bytes){
            for (let page = offset / PAGE_BYTES; page < (offset + bytes) / PAGE_BYTES; page++)
            {
                pages.give(page);
            }
        },
        /**
         * Gives back every page placed with this arena's mark: what its user held,
         * once it is closed and nothing reaches its memory any more (a keeper's
         * index, its tables and segments). The page words say whose a page is, so
         * a take keeps no list: one walk of the account at the end. Each page taken
         * again first (`retake`), so a thread that ends inside leaves it its own.
         */
        end(){
            if (!(mark < PLACED))
            {
                throw new RangeError('pages: an arena with no mark of its own has no pages'
                    + ' to find at its end');
            }
            for (const page of pages.marked(mark))
            {
                if (pages.retake(page, mark))
                {
                    pages.give(page);
                }
            }
        },
    };
}
