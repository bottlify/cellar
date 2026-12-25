/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * stamps - which 4 KiB pages of a space were written since a watcher last
 * looked: a stamp per page, per 64 KiB block and per 4 MiB top, read in place
 * as a frame table is, any thread marking and any thread watching.
 *
 * The stamp source is a clock in the head that only a look moves: a `take`
 * adds one to it and lists the pages whose stamp is at or past where its
 * watcher's last take left the clock, from the tops down - a top or a block
 * behind passes every page under it by. A mark reads the clock, raises the
 * top, block and page words it touches to it, coarsest first, then loads the
 * clock again and, where a take moved it meanwhile, marks again with the newer
 * stamp - writers on many threads share a line they only read. That second
 * load and the take's look at its tops are the two that must be sequentially
 * consistent, as they order the mark against the take's add: a mark whose
 * second load found the clock unmoved raised its words before any take moved
 * it past its stamp, so each take after that sees them; one that found it
 * moved raises them to the newer stamp, which the next take lists. A mark done
 * before a take begins is listed by it, one racing it by it or by the next: a
 * page may be listed twice, never missed.
 *
 * The rest is read plainly. A mark's first read of the clock, as a stale stamp
 * is caught by the second load. A word before its raise, as a word only rises:
 * a plain load answers at most what it holds, so one at or past the stamp is,
 * and one behind is raised by a compare-exchange, the real check; and pages all
 * at the stamp already raise nothing more, as whoever raised them had raised
 * the tops and blocks over them first. A take's blocks and pages, as each is
 * read after the atomic load of its top, which no machine lets a later load
 * pass. A word that went back - a mark that read the clock before a take moved
 * it, storing after a later mark - would put the page, or a word that leads a
 * take to it, behind that mark's stamp, and the take after it would pass the
 * page by.
 *
 * Wrap: a stamp is 0 for never, and the clock skips 0. Two stamps compare by
 * their difference as an int32, true while they lie within 2^31 of each other:
 * the take that moves the clock onto a multiple of 2^29 raises every stamp more
 * than 2^29 behind it to just past that, so none is ever much past 2^30 behind, and a
 * watcher that has not looked for 2^29 takes lists every page of its range.
 * Both can only list a page again, never hide one.
 */

import { WrongLayout, bufferTo, placeIn, viewsTo } from './bytes.js';
import { sharedOnly, whole } from './bell.js';

/** What the words mean (`STAMPS_LAYOUT`): memory of another primitive is refused. */
const LAYOUT = 0;
/** The pages the stamps cover, from address 0. */
const PAGES = 1;
/** The clock: what a mark stamps, moved by each take; never 0. */
const CLOCK = 2;
/** Window maintenance passes since creation. */
const WINDOWS = 4;
const HEAD_WORDS = 16;
/** The levels packed on cache lines after the head. */
const STAMPS_LAYOUT = 0x53544d05;
/** A stamp's page: 4 KiB. */
const PAGE_SHIFT = 12;
/** A block, the pages one word of the middle level covers: 64 KiB. */
const BLOCK_SHIFT = 4;
/** A top, the pages one word of the top level covers: 4 MiB, 64 blocks. */
const TOP_SHIFT = 10;
/** The levels, pages first: the pages one word of each covers, as a shift. */
const SHIFT = [0, BLOCK_SHIFT, TOP_SHIFT];
const TOP = 2;
/** The take that moves the clock onto a multiple of this raises every stamp older. */
const WINDOW = 2 ** 29;
/** The most pages the stamps cover: 2^24, a 64 GiB space. */
const MOST_PAGES = 2 ** 24;
/** The clock's word, for a test that moves it to a wrap. */
export const STAMPS_CLOCK_WORD = CLOCK;

/**
 * Where a range of stamps lies: byte `at` of a shared memory. A plain value: posted
 * to another thread as it is, which opens it there with its own `reach`.
 *
 * @typedef {{ memory: WebAssembly.Memory | SharedArrayBuffer, at: number }} StampsMemory
 */

/**
 * Whether stamp `stamp` is at or past `since`: written since a watcher's look that left
 * the clock at `since`. 0 is never.
 *
 * @param {number} stamp @param {number} since
 */
const fresh = (stamp, since)=>stamp !== 0 && ((stamp - since) | 0) >= 0;

/** `n` rounded up to a multiple of `to`. @param {number} n @param {number} to */
const upTo = (n, to)=>Math.ceil(n / to) * to;

/**
 * The words of stamps over `pages` pages: the head, then the tops', the blocks' and the
 * pages', each level on a cache line of its own.
 *
 * @param {number} pages
 */
const shapeOf = pages=>{
    const blocks = Math.ceil(pages / (1 << BLOCK_SHIFT));
    const tops = Math.ceil(pages / (1 << TOP_SHIFT));
    const topsAt = HEAD_WORDS;
    const blocksAt = upTo(topsAt + tops, 16);
    const pagesAt = upTo(blocksAt + blocks, 16);
    return { blocks, tops, topsAt, blocksAt, pagesAt, words: pagesAt + upTo(pages, 16) };
};

/**
 * The bytes stamps over `pages` 4 KiB pages take where they are placed: 4 a page, 4 a
 * 64 KiB block and 4 a 4 MiB top, and a head.
 *
 * @param {{ pages: number }} options
 */
export const stampsTableBytes = ({ pages })=>4 * shapeOf(
    whole('stamps', 'a count of pages', pages, 1, MOST_PAGES)).words;

/**
 * Checks `memory` holds `bytes` at `at`, its buffer shared, and answers the buffer.
 *
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number} at
 * @param {number} bytes
 */
const bufferOf = (memory, at, bytes)=>{
    whole('stamps', 'a place', at, 0, Number.MAX_SAFE_INTEGER);
    if (at % 64 !== 0)
    {
        throw new RangeError(`stamps: a place of ${at}, not a multiple of 64`);
    }
    const buffer = bufferTo(memory, at + bytes);
    if (buffer.byteLength < at + bytes)
    {
        throw new RangeError(`stamps: ${bytes} bytes at ${at} lie past the memory`);
    }
    return sharedOnly(buffer, 'stamps');
};

/**
 * New stamps over `pages` 4 KiB pages, every page never marked: at byte `at` of
 * `memory`, placed whole.
 *
 * @param {{ pages: number, memory: WebAssembly.Memory | SharedArrayBuffer, at: number }}
 *     options
 * @returns {StampsMemory}
 */
export function createStampsTable({ pages, memory, at }){
    const bytes = stampsTableBytes({ pages });
    placeIn('stamps', { memory, at }, bytes);
    const head = new Int32Array(bufferOf(memory, at, bytes), at, HEAD_WORDS);
    head[PAGES] = pages;
    head[CLOCK] = 1;
    Atomics.store(head, LAYOUT, STAMPS_LAYOUT);
    return { memory, at };
}

/**
 * The words of stamps as one opening reads them: the memory's (`viewsTo`; a view of its own would
 * hold a buffer for each table laid as the memory grew), where its head begins in them, and
 * where each level's words start and how many it has, pages first.
 *
 * @typedef {{ views: import('./bytes.js').Views, base: number, at: number[],
 *     counts: number[] }} Levels
 */

/**
 * Word `index` of `words`, a page's, a block's or a top's, raised to stamp `stamp`
 * where it is behind: it never goes back, and a word at the stamp already is not
 * written.
 *
 * @param {Int32Array} words @param {number} index @param {number} stamp
 */
const raise = (words, index, stamp)=>{
    // Read plainly first: a word only rises, so a plain load answers at most what it
    // holds - at or past the stamp, it is; behind, the compare-exchange is the check,
    // and its answer the next value looked at.
    for (let was = words[index]; !fresh(was, stamp);)
    {
        const found = Atomics.compareExchange(words, index, was, stamp);
        if (found === was)
        {
            return;
        }
        was = found;
    }
};

/**
 * The words of a level - starting at word `start`, each over 2^`shift` pages - over
 * pages `[first, last]` raised to stamp `stamp`.
 *
 * @param {Int32Array} words @param {number} start @param {number} shift
 * @param {number} first @param {number} last @param {number} stamp
 */
const raiseLevel = (words, start, shift, first, last, stamp)=>{
    for (let word = first >>> shift; word <= last >>> shift; word++)
    {
        raise(words, start + word, stamp);
    }
};

/**
 * The pages of `[from, to]` under word `word` of level `level` whose words at every
 * level under it are at or past stamp `since` - every one where `all` - written into
 * `into` from `n` on: the count then. Read plainly: a take looks at a word here only
 * after the top's atomic load over it, which no machine lets a later load pass.
 *
 * @param {Levels} levels @param {number} level @param {number} word @param {number} from
 * @param {number} to @param {number} since @param {boolean} all
 * @param {Uint32Array | Int32Array | number[]} into @param {number} n
 * @returns {number}
 */
const scanUnder = (levels, level, word, from, to, since, all, into, n)=>{
    const shift = SHIFT[level - 1];
    const fan = SHIFT[level] - shift;
    const start = levels.at[level - 1];
    const end = Math.min(to >>> shift, ((word + 1) << fan) - 1);
    for (let child = Math.max(from >>> shift, word << fan); child <= end; child++)
    {
        if (all || fresh(levels.views.ints[start + child], since))
        {
            if (level === 1)
            {
                into[n++] = child;
            }
            else
            {
                n = scanUnder(levels, level - 1, child, from, to, since, all, into, n);
            }
        }
    }
    return n;
};

/**
 * Every stamp more than `WINDOW` behind clock `now` raised to one more behind it:
 * the take that moved the clock onto a multiple of it. A never (0) stays, and the
 * words under a word never marked are not looked at.
 *
 * @param {Levels} levels @param {number} now
 */
const keepWindow = (levels, now)=>{
    const { base, at, counts } = levels;
    // A watcher that slept through a whole turn cannot tell from CLOCK alone.
    // Count before touching stamps, including when another take races this walk.
    Atomics.add(levels.views.ints, base + WINDOWS, 1);
    // One past the window: a watcher that looked at its edge lists none of them.
    const floor = (now - WINDOW - 1) | 0;
    /** @param {number} level @param {number} word */
    const keep = (level, word)=>{
        const was = Atomics.load(levels.views.ints, at[level] + word);
        if (was === 0)
        {
            return;
        }
        // Signed, as every two stamps compare: a word a racing take and mark raised past
        // this clock is ahead of it, not a window behind, and is not lowered.
        if (((now - was) | 0) > WINDOW)
        {
            Atomics.compareExchange(levels.views.ints, at[level] + word, was,
                floor);
        }
        if (level > 0)
        {
            const fan = SHIFT[level] - SHIFT[level - 1];
            const end = Math.min(counts[level - 1], (word + 1) << fan);
            for (let child = word << fan; child < end; child++)
            {
                keep(level - 1, child);
            }
        }
    };
    for (let top = 0; top < counts[TOP]; top++)
    {
        keep(TOP, top);
    }
};

/**
 * Moves the clock: the stamp it was. A clock moved onto 0 is moved again.
 *
 * @param {Levels} levels
 */
const tick = levels=>{
    let was = Atomics.add(levels.views.ints, levels.base + CLOCK, 1);
    while (((was + 1) | 0) === 0)
    {
        was = Atomics.add(levels.views.ints, levels.base + CLOCK, 1);
    }
    const now = (was + 1) | 0;
    if ((now & (WINDOW - 1)) === 0)
    {
        keepWindow(levels, now);
    }
    return was | 0;
};

/**
 * The pages of bytes `[address, address + length)` of stamps over `count` pages, the
 * first, checked.
 *
 * @param {string} what @param {number} count @param {number} address @param {number} length
 */
const pagesOf = (what, count, address, length)=>{
    if (!(Number.isInteger(address) && Number.isInteger(length) && address >= 0
        && length >= 0 && address + length <= count * 2 ** PAGE_SHIFT))
    {
        throw new RangeError(`stamps: a ${what} of ${length} bytes at ${address}, past`
            + ` the ${count} pages they cover`);
    }
    return Math.floor(address / 2 ** PAGE_SHIFT);
};

// Internal access for the sparse, single-owner index below.
const history = Symbol('stamps history');

/**
 * Stamps opened on a thread (`openStampsTable`). Its state in fields, not in a closure: one
 * thread may open several, and code made for one closure's context would not serve
 * the next.
 */
class Opening {
    /** @type {Levels} */
    #levels;
    #pageWords;
    #blocks;
    #tops;

    /**
     * @param {StampsMemory} where @param {number} count @param {ReturnType<typeof shapeOf>} shape
     */
    constructor(where, count, shape){
        /** Where they lie, to post to another thread. */
        this.memory = where;
        /** The pages they cover, from address 0. */
        this.pages = count;
        const base = where.at / 4;
        this.#pageWords = base + shape.pagesAt;
        this.#blocks = base + shape.blocksAt;
        this.#tops = base + shape.topsAt;
        this.#levels = { views: viewsTo(where.memory, where.at + 4 * shape.words), base,
            at: [this.#pageWords, this.#blocks, this.#tops],
            counts: [count, shape.blocks, shape.tops] };
    }

    /**
     * Stamps every page bytes `[address, address + length)` touch, as written now:
     * listed by every watcher's next take that covers them.
     *
     * @param {number} address @param {number} length
     */
    mark(address, length){
        const first = pagesOf('mark', this.pages, address, length);
        if (length === 0)
        {
            return;
        }
        const last = Math.floor((address + length - 1) / 2 ** PAGE_SHIFT);
        const words = this.#levels.views.ints;
        const clock = this.#levels.base + CLOCK;
        // The clock read plainly: a stale stamp is caught by the look after the
        // stores, the one load that orders a mark against a take's add, and so the
        // one sequentially consistent; its answer is the next stamp tried.
        for (let stamp = words[clock]; ;)
        {
            // The instant a take moves the clock through 0: no stamp, looked again.
            if (stamp !== 0)
            {
                // The pages at the stamp already, read plainly: their tops and blocks
                // are too, as each word is raised after the coarser ones over it.
                let page = first;
                while (page <= last && fresh(words[this.#pageWords + page], stamp))
                {
                    page++;
                }
                if (page <= last)
                {
                    raiseLevel(words, this.#tops, TOP_SHIFT, first, last, stamp);
                    raiseLevel(words, this.#blocks, BLOCK_SHIFT, first, last, stamp);
                    raiseLevel(words, this.#pageWords, 0, page, last, stamp);
                }
            }
            const now = Atomics.load(words, clock);
            if (now === stamp && stamp !== 0)
            {
                return;
            }
            stamp = now;
        }
    }

    [history](){
        return new PartialWatch(this.#levels, this.pages);
    }

    /**
     * A watcher of bytes `[from, from + length)`: its `take(into)` lists the pages
     * of them marked since its last take - since `watch`, at its first. Its last look
     * is a number it holds: any number of watchers, each at its own point.
     *
     * @param {number} from @param {number} length
     */
    watch(from, length){
        const first = pagesOf('watch', this.pages, from, length);
        if (length === 0)
        {
            throw new RangeError('stamps: a watch of no bytes');
        }
        return new Watcher(this.#levels, first,
            Math.floor((from + length - 1) / 2 ** PAGE_SHIFT));
    }
}

/** A watcher of a range of pages (`watch`): its last look is the stamp it holds. */
class Watcher {
    /** @type {Levels} */
    #levels;
    #first;
    #last;
    /** The first stamp this watcher's next take lists. */
    #since;
    /** Window count sampled before the clock at the last look. */
    #windows;

    /** @param {Levels} levels @param {number} first @param {number} last */
    constructor(levels, first, last){
        this.#levels = levels;
        this.#first = first;
        this.#last = last;
        this.#windows = Atomics.load(levels.views.ints, levels.base + WINDOWS);
        this.#since = Atomics.load(levels.views.ints, levels.base + CLOCK) || 1;
        /** The pages it watches: what `take` lists at most. */
        this.pages = last - first + 1;
    }

    /**
     * Writes the numbers of the pages (address >>> 12) marked since this watcher's last
     * take into `into`, ascending, and answers how many. A mark that raced it is listed
     * by it or by the next take, never lost; a page may be listed twice. `into` holds
     * `pages` at least.
     *
     * @param {Uint32Array | Int32Array | number[]} into
     */
    take(into){
        if (!(into?.length >= this.pages))
        {
            throw new RangeError(`stamps: a take of up to ${this.pages} pages into`
                + ` ${into?.length}`);
        }
        const levels = this.#levels;
        const first = this.#first;
        const last = this.#last;
        const since = this.#since;
        // Bracket the tick: a thread paused on either side of it must not
        // advance its baseline past a concurrent window change it missed.
        const windows = Atomics.load(levels.views.ints, levels.base + WINDOWS);
        const was = tick(levels);
        // Seven maintenance passes a turn (the clock skips zero). A short
        // interval may straddle a boundary at either sample, but not three.
        // Both samples of each bounded word are ordered and only advance.
        const all = ((was - since) >>> 0) >= WINDOW
            // A bounded word: maintenance only increments this count.
            || ((Atomics.load(levels.views.ints, levels.base + WINDOWS)
                - this.#windows) >>> 0) >= 3;
        let n = 0;
        for (let top = first >>> TOP_SHIFT; top <= last >>> TOP_SHIFT; top++)
        {
            // The tops by atomic loads: the one look a take must make after its add on
            // the clock, as the mark's look again at the clock after its raises - each
            // orders the other.
            if (all || fresh(Atomics.load(levels.views.ints, levels.at[TOP] + top), since))
            {
                n = scanUnder(levels, TOP, top, first, last, since, all, into, n);
            }
        }
        this.#windows = windows;
        this.#since = ((was + 1) | 0) || 1;
        return n;
    }
}

/**
 * Opens stamps on any thread, from their memory as made or posted.
 *
 * @param {StampsMemory} options
 */
export function openStampsTable({ memory, at }){
    const probe = new Int32Array(bufferOf(memory, at, 4 * HEAD_WORDS), at, HEAD_WORDS);
    const count = Atomics.load(probe, PAGES);
    const layout = Atomics.load(probe, LAYOUT);
    if (layout !== STAMPS_LAYOUT || !(count >= 1 && count <= MOST_PAGES))
    {
        throw new WrongLayout('stamps', { at });
    }
    const shape = shapeOf(count);
    bufferOf(memory, at, 4 * shape.words);
    return new Opening({ memory, at }, count, shape);
}

/** @typedef {Opening} StampsTable */
/** @typedef {Watcher} StampsWatcher */

/**
 * A graphics reader can take a subrange without consuming its neighbours.
 * Each interval holds one cursor, regardless of the number of pages in it.
 * Adjacent ranges coalesce on a covering take. The first look includes
 * writes predating the watch, from the table's initial clock of one.
 *
 * @typedef {{first: number, last: number, since: number, windows: number}} Interval
 */
/**
 * @param {Interval} one @param {number} first @param {number} last @param {number} since
 * @param {number} windows
 */
const set = (one, first, last, since, windows)=>{
    one.first = first;
    one.last = last;
    one.since = since;
    one.windows = windows;
};
class PartialWatch {
    /** @param {Levels} levels @param {number} pages */
    constructor(levels, pages){
        this.levels = levels;
        this.parts = [{ first: 0, last: pages - 1, since: 1, windows: 0 }];
        /** Intervals not in use, taken again before one is made. @type {Interval[]} */
        this.spare = [];
    }

    /**
     * Writes the pages of `[first, last]` marked since this part's last look into `into`
     * from `n` on, and answers the count then.
     *
     * @param {number} first @param {number} last @param {number[]} into @param {number} n
     * @returns {number}
     */
    take(first, last, into, n){
        const { parts, levels } = this;
        const windows = Atomics.load(levels.views.ints, levels.base + WINDOWS);
        const was = tick(levels);
        // As for a full watch, compare after the tick and save the earlier
        // sample so a concurrent clock turn cannot disappear.
        const after = Atomics.load(levels.views.ints, levels.base + WINDOWS);
        let start = 0;
        while (parts[start].last < first)
        {
            start++;
        }
        let end = start;
        while (end < parts.length && parts[end].first <= last)
        {
            const part = parts[end++];
            const low = Math.max(first, part.first);
            const high = Math.min(last, part.last);
            const since = part.since;
            const all = ((was - since) >>> 0) >= WINDOW
                // A bounded word: the owner only advances the maintenance count.
                || ((after - part.windows) >>> 0) >= 3;
            for (let top = low >>> TOP_SHIFT; top <= high >>> TOP_SHIFT; top++)
            {
                if (all || fresh(Atomics.load(levels.views.ints, levels.at[TOP] + top), since))
                {
                    n = scanUnder(levels, TOP, top, low, high, since, all, into, n);
                }
            }
        }
        this.#seen(start, end, first, last, ((was + 1) | 0) || 1, windows);
        return n;
    }

    /**
     * The intervals `[start, end)`, which `[first, last]` meets, made one of it looked at
     * `since`, and what is left of the outer two on either side. In place: a take is made
     * for every draw, and makes nothing but an interval never had before.
     *
     * @param {number} start @param {number} end @param {number} first @param {number} last
     * @param {number} since @param {number} windows
     */
    #seen(start, end, first, last, since, windows){
        const { parts, spare } = this;
        const left = parts[start];
        const right = parts[end - 1];
        const before = left.first < first ? 1 : 0;
        const after = right.last > last ? 1 : 0;
        const { first: leftFirst, since: leftSince, windows: leftWindows } = left;
        const { last: rightLast, since: rightSince, windows: rightWindows } = right;
        const more = before + 1 + after - (end - start);
        for (let k = more; k < 0; k++)
        {
            spare.push(parts[start - k - 1]);
        }
        if (more > 0)
        {
            const length = parts.length;
            for (let k = 0; k < more; k++)
            {
                parts.push(spare.pop() ?? { first: 0, last: 0, since: 0, windows: 0 });
            }
            // Those past them moved up, the ones just had put in their place.
            for (let at = length - 1; at >= end; at--)
            {
                const moved = parts[at];
                parts[at] = parts[at + more];
                parts[at + more] = moved;
            }
        }
        else if (more < 0)
        {
            for (let at = start - more; at < parts.length; at++)
            {
                parts[at + more] = parts[at];
            }
            parts.length += more;
        }
        if (before)
        {
            set(parts[start], leftFirst, first - 1, leftSince, leftWindows);
        }
        set(parts[start + before], first, last, since, windows);
        if (after)
        {
            set(parts[start + before + 1], last + 1, rightLast, rightSince, rightWindows);
        }
    }
}

/** @param {number} a @param {number} b */
const ascending = (a, b)=>a - b;

const REGION_PAGES = 256;
const REGION_BYTES = REGION_PAGES * 4096;
const REGION_STORAGE = stampsTableBytes({ pages: REGION_PAGES });

/**
 * Stamps over a space of any width for the one thread that marks and watches
 * them: a 1 MiB region of the space gets a table of its own at its first mark,
 * and a watch places nothing (docs/stamps.md).
 *
 * @param {Pick<import('./memory.js').MemoryHandle, 'place' | 'give' | 'memory'>} run
 */
export function createStamps(run){
    /** @type {Map<number, Opening>} */
    const regions = new Map();
    let closed = false;
    const live = ()=>{
        if (closed)
        {
            throw new Error('stamps: sparse index closed');
        }
    };
    /** @param {number} address @param {number} length */
    const check = (address, length)=>{
        live();
        if (!Number.isSafeInteger(address) || address < 0 || !Number.isSafeInteger(length)
            || length < 0 || !Number.isSafeInteger(address + length))
        {
            throw new RangeError('stamps: invalid sparse address range');
        }
    };
    /** @param {number} key */
    const ensure = key=>{
        let region = regions.get(key);
        if (!region)
        {
            const at = run.place(REGION_STORAGE);
            try
            {
                region = openStampsTable(createStampsTable({ memory: run.memory, at,
                    pages: REGION_PAGES }));
                regions.set(key, region);
            }
            catch (e){
                run.give(at);
                throw e;
            }
        }
        return region;
    };
    return {
        /** @param {number} address @param {number} length */
        mark(address, length){
            check(address, length);
            const end = address + length;
            const first = Math.floor(address / REGION_BYTES);
            if (length === 0)
            {
                return;
            }
            if (end <= (first + 1) * REGION_BYTES)
            {
                ensure(first).mark(address % REGION_BYTES, length);
                return;
            }
            // Only a multi-region mark needs rollback on placement failure.
            const added = [];
            try
            {
                for (let key = first; key * REGION_BYTES < end; key++)
                {
                    if (!regions.has(key))
                    {
                        ensure(key);
                        added.push(key);
                    }
                }
            }
            catch (e){
                for (const key of added)
                {
                    run.give(/** @type {Opening} */ (regions.get(key)).memory.at);
                    regions.delete(key);
                }
                throw e;
            }
            for (let at = address; at < end;)
            {
                const key = Math.floor(at / REGION_BYTES);
                const next = Math.min(end, (key + 1) * REGION_BYTES);
                ensure(key).mark(at % REGION_BYTES, next - at);
                at = next;
            }
        },

        /** @param {number} address @param {number} length */
        watch(address, length){
            check(address, length);
            const low = Math.floor(address / 4096);
            const high = Math.floor((address + Math.max(length, 1) - 1) / 4096);
            /** @type {Map<number, PartialWatch>} */
            const watches = new Map();
            /** @param {number} key @param {Opening} region @param {number} first
             * @param {number} last @param {number[]} out @param {number} n @returns {number} */
            const visit = (key, region, first, last, out, n)=>{
                let watch = watches.get(key);
                if (!watch)
                {
                    watch = region[history]();
                    watches.set(key, watch);
                }
                const base = key * REGION_PAGES;
                const end = watch.take(Math.max(0, first - base), Math.min(REGION_PAGES - 1,
                    last - base), out, n);
                for (let i = n; i < end; i++)
                {
                    out[i] += base;
                }
                return end;
            };
            /**
             * The pages of `[from, from + bytes)` marked since their last take, written
             * into `out` from 0: the count. Walked by the regions held where fewer than the
             * range spans, so out of order then (`unordered`).
             * @param {number} from @param {number} bytes @param {number[]} out
             * @returns {number}
             */
            const takeInto = (from, bytes, out)=>{
                check(from, bytes);
                const first = Math.max(low, Math.floor(from / 4096));
                const last = Math.min(high, Math.floor((from + Math.max(bytes, 1) - 1) / 4096));
                if (last < first)
                {
                    return 0;
                }
                const begin = Math.floor(first / REGION_PAGES);
                const end = Math.floor(last / REGION_PAGES);
                let n = 0;
                if (end - begin > regions.size)
                {
                    for (const [key, region] of regions)
                    {
                        if (key >= begin && key <= end)
                        {
                            n = visit(key, region, first, last, out, n);
                        }
                    }
                    unordered = true;
                    return n;
                }
                for (let key = begin; key <= end; key++)
                {
                    const region = regions.get(key);
                    if (region)
                    {
                        n = visit(key, region, first, last, out, n);
                    }
                }
                return n;
            };
            /** The pages a `changed` lists, its own and written over each time. @type {number[]} */
            const seen = [];
            let unordered = false;
            return {
                /**
                 * The pages written, as a list of its own. With `into`, an array the caller
                 * keeps, they are written into it from 0 and the answer is how many: past
                 * them it holds what it held, so a take a draw makes no list.
                 *
                 * @template {number[] | undefined} [T=undefined]
                 * @param {number} from @param {number} bytes @param {T} [into]
                 * @returns {T extends number[] ? number : number[]}
                 */
                take(from, bytes, into){
                    /** @type {number[]} */
                    const out = into ?? [];
                    unordered = false;
                    const n = takeInto(from, bytes, out);
                    if (unordered && n > 1)
                    {
                        // Cut to them for the sort: only a range wider than the regions held.
                        out.length = n;
                        out.sort(ascending);
                    }
                    return /** @type {any} */ (into === undefined ? out : n);
                },
                /**
                 * What `take` does, answering only how many pages it listed: a caller that
                 * asks whether the bytes were written makes nothing a call.
                 * @param {number} from @param {number} bytes
                 */
                changed(from, bytes){
                    return takeInto(from, bytes, seen);
                },
            };
        },

        close(){
            closed = true;
            for (const [key, region] of regions)
            {
                run.give(region.memory.at);
                regions.delete(key);
            }
        },
    };
}
