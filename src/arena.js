/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * arena - one memory every thread maps, ranges of it taken and given back.
 *
 * Everything the cache holds lies in one `WebAssembly.Memory`: its segments,
 * its records and names, its scratch. A thread is handed the memory once and
 * reads any range of it where it lies; nothing else is ever handed over. A
 * memory a host gives (a machine's RAM) comes with the host's own `take` and
 * `give`, its kernel deciding where ranges lie; without one, the arena makes
 * a shared memory of its own and places ranges in it first fit, growing it
 * a page at a time up to its most and giving nothing back to the engine, as
 * a wasm memory never does: a range given back is placed again.
 *
 * A memory's buffer is of a fixed length, so a view of it is one every host
 * API takes (`VideoFrame.copyTo`, `GPUQueue.writeTexture`, OPFS); it is a new
 * buffer after the memory grows, and a thread holding a view of the old one
 * makes it again (`bytesOf`) once a range lies past it.
 */

import { canShare } from './shared.js';
import { newMemory } from './memory64.js';

/** A wasm page: what a memory grows by. */
export const WASM_PAGE = 65536;
/** What a range is aligned to and rounded up to unless asked otherwise. */
export const RANGE_UNIT = 4096;

/**
 * A memory with what places ranges in it: `take(bytes, align)` answers where
 * a range of `bytes` lies (a multiple of `align`), or -1 where there is no
 * room; `give(offset, bytes)` takes back a range `take` answered, or, where it
 * has `extend`, the end of one (a keeper's segment held to fewer pages); `room`, where
 * larger than `bytes`, what the range may grow to by `extend` (`stays`: a range its user
 * never moves), which an arena that can
 * places it where that much is free after it, as far as it can. `holds`: the
 * unit a range holds memory in from its take, whole (a machine's 64 KiB pages: a
 * 4 KiB range holds one); absent or 0, a range holds its pages as they are written,
 * as a fresh memory's do. `extend(offset, from, to)`, where an arena that holds ranges
 * from their take has it, holds `[offset + from, offset + to)` more (zeroed, unless
 * `asIs`: for a user that writes them before it reads; into `zeroAt` then where those lie that
 * are zero all the same, nobody having had them) right after a
 * range it took, where those bytes are free (false where another holds one); `takesZero`: a range
 * `take` answers is all zero. So a
 * keeper's segment holds the pages its bodies reach, not the whole of it, and is
 * given back by what it holds. `ask(bytes)`, where an arena shares its memory's room with
 * others who can give it back (the spaces of frames), asks for a range `take` refused,
 * not waited for, so a take after finds it made: null while asked, the refusal in words
 * once those it asked refused it. `wanted()`, where those others may want pages back of
 * it (the run's memory's demand and run asked: `pages.js`), how many; `gave(pages)` says
 * that many given for it; `spare(pages)` how many its user may give the next time, `step()`
 * that it wrote a part of what it gives, so those that wait know it works still;
 * `taken(offset)` whether anyone holds the page there; `stretchOf(length, pages, most, into)`
 * where `length` pages lie one after another, each free or in `pages` (where, and what it costs)
 * and together of the least cost, `most` at most, with the longest stretch of no cost and of
 * `most`; `wantedRun()` the run asked that nobody
 * makes yet, `runOver(length, ranges, into)` where one
 * lies among pages free and ranges its user can give back, `keeperRun(generation, says)` that
 * its user makes it or can make none, and `chooseRun(generation, offset)` that it lies there;
 * `overFloor()` how many pages its user holds past those it keeps whatever is wanted, and
 * `forCache()` the arena whose ranges count to those, which a keeper asks for as it opens;
 * `onWanted(answer, inWait)` runs `answer` on its user's thread's event loop each time that
 * want rises, and `inWait` in that thread's own waits for room, and `wantsAt()` is the word
 * that moves then, for a wait of that thread to watch; `wants()` which want it is by now, and
 * `answered(want)` that all up to it are answered, whether anything was given or not.
 *
 * @typedef {Object} Arena
 * @property {WebAssembly.Memory} memory
 * @property {(bytes: number, align?: number, room?: number, stays?: boolean) => number} take
 * @property {(offset: number, bytes: number) => void} give
 * @property {number} [holds]
 * @property {(offset: number, from: number, to: number, asIs?: boolean,
 *     zeroAt?: number[]) => boolean} [extend]
 * @property {(bytes: number) => string | null} [ask]
 * @property {() => number} [wanted]
 * @property {(pages: number) => void} [gave]
 * @property {(pages: number, storage?: number, memoryHeld?: number,
 *     stays?: number) => void} [spare]
 * @property {boolean} [takesZero]  {@internal}
 * @property {() => void} [step]  {@internal}
 * @property {() => number} [wants]  {@internal}
 * @property {(want: number) => void} [answered]  {@internal}
 * @property {() => { length: number, generation: number, toKeeper?: boolean } | null}
 *     [wantedRun]  {@internal}
 * @property {() => void} [putOutChosen]  {@internal}
 * @property {(length: number, ranges: number[], into: Set<number>,
 *     frames?: boolean) => number} [runOver]  {@internal}
 * @property {(offset: number) => boolean} [taken]  {@internal}
 * @property {(length: number, pages: number[], most: number,
 *     into: { at: number, free: number, most: number }) => void} [stretchOf]  {@internal}
 * @property {(bytes: number) => boolean} [lowRoom]  {@internal} whether a range of `bytes` lies
 *     free below a program's homes, or there are none
 * @property {() => ({ at: number, bytes: number } | null)} [lowShort]  {@internal} a range below
 *     the program's homes to move bodies out of, where little is free there for what never moves
 * @property {() => ({ at: number, bytes: number } | null)} [homesAhead]  {@internal}
 * @property {(length: number) => number} [clearable]  {@internal}
 * @property {() => number} [overFloor]  {@internal}
 * @property {() => Arena} [forCache]  {@internal}
 * @property {number} [homesFrom]  {@internal}
 * @property {(bytes: number) => boolean} [beside]  {@internal}
 * @property {() => number} [homesEnd]  {@internal}
 * @property {() => number} [placeWanted]  {@internal}
 * @property {(word: number) => number} [placeAt]  {@internal}
 * @property {(word: number) => number} [placeBytes]  {@internal}
 * @property {(word: number) => void} [placeCleared]  {@internal}
 * @property {(generation: number, says: 'making' | 'none' | 'done', free?: number,
 *     most?: number) => void} [keeperRun]  {@internal}
 * @property {(generation: number, offset: number) => boolean} [chooseRun]  {@internal}
 * @property {(answer: () => void, inWait?: () => void) => () => void} [onWanted]  {@internal}
 * @property {() => import('./bell.js').DoorbellMemory} [wantsAt]  {@internal}
 */

/** @param {number} bytes @param {number} unit */
const roundUp = (bytes, unit)=>Math.ceil(bytes / unit) * unit;

/**
 * An arena of a memory of its own, `bytes` at first and `most` at the most,
 * shared where this host can share memory between threads.
 *
 * @param {{ bytes?: number, most: number }} options
 * @returns {Arena}
 */
export function createArena({ bytes = WASM_PAGE, most }){
    // A memory that cannot hold one range is no memory to place ranges in.
    if (!(Number.isInteger(most) && most >= RANGE_UNIT && most <= 2 ** 32))
    {
        throw new RangeError(`arena: a memory of at most ${most} bytes, ${RANGE_UNIT} at least`);
    }
    if (!(Number.isInteger(bytes) && bytes >= 0 && bytes <= most))
    {
        throw new RangeError(`arena: ${bytes} bytes at first, of at most ${most}`);
    }
    const { memory } = newMemory({ bytes: roundUp(bytes, WASM_PAGE), most: roundUp(most, WASM_PAGE),
        shared: canShare() });
    /**
     * The most ranges reach, whole units of `most`: one bound however the
     * memory's pages round it, at its making as when it grows.
     */
    const limit = Math.floor(most / RANGE_UNIT) * RANGE_UNIT;
    /** Where ranges may lie now: the memory as far as the limit. */
    const reach = ()=>Math.min(memory.buffer.byteLength, limit);
    /**
     * The free ranges, in order of their offsets, as offset and length one
     * after the other: each pair apart from its neighbours, two that touch
     * made one. A list walked from the start: the keeper's own workloads keep
     * 5 to 10 ranges free at most (the cache bench, the concurrency, moving and
     * pager gates, the workloads bench), so no tree pays. What it costs where a
     * host's ranges cut the memory up: 2 000 takes and gives of 8 KiB, 1.8 ms
     * with 256 ranges free, 45 ms with 8 192 (an outside audit, 2026-12-07).
     *
     * @type {number[]}
     */
    const free = [];
    /**
     * Where a pair starting at `offset` goes in `free`: the first one past it.
     *
     * @param {number} offset
     */
    const placeOf = offset=>{
        let at = 0;
        while (at < free.length && free[at] < offset)
        {
            at += 2;
        }
        return at;
    };
    // The list edited in place: a splice makes the array of what it removed,
    // and a take or give makes nothing.
    /** A pair `offset`, `length` put in at `at`. @param {number} at @param {number} offset @param {number} length */
    const insertPair = (at, offset, length)=>{
        free.push(0, 0);
        for (let i = free.length - 1; i >= at + 2; i--)
        {
            free[i] = free[i - 2];
        }
        free[at] = offset;
        free[at + 1] = length;
    };
    /** The pair at `at` taken out. @param {number} at */
    const removePair = at=>{
        for (let i = at; i < free.length - 2; i++)
        {
            free[i] = free[i + 2];
        }
        free.pop();
        free.pop();
    };
    /**
     * `length` bytes at `offset` free, put in at `at` (`placeOf`), made one
     * with a neighbour each touches.
     *
     * @param {number} offset @param {number} length @param {number} at
     */
    const release = (offset, length, at)=>{
        const before = at > 0 && free[at - 2] + free[at - 1] === offset;
        const after = at < free.length && offset + length === free[at];
        if (before && after)
        {
            free[at - 1] += length + free[at + 1];
            removePair(at);
        }
        else if (before)
        {
            free[at - 1] += length;
        }
        else if (after)
        {
            free[at] = offset;
            free[at + 1] += length;
        }
        else
        {
            insertPair(at, offset, length);
        }
    };
    if (reach() > 0)
    {
        release(0, reach(), 0);
    }
    /**
     * The first free range that holds `length` bytes from a multiple of
     * `align`: where they lie, what is left either side free still; -1 where
     * none does.
     *
     * @param {number} length @param {number} align @returns {number}
     */
    const firstFit = (length, align)=>{
        for (let at = 0; at < free.length; at += 2)
        {
            const from = free[at];
            const end = from + free[at + 1];
            const start = roundUp(from, align);
            if (start + length <= end)
            {
                // What is left either side stays free, in the pair's place.
                const before = start > from;
                const after = end > start + length;
                if (before)
                {
                    free[at + 1] = start - from;
                    if (after)
                    {
                        insertPair(at + 2, start + length, end - start - length);
                    }
                }
                else if (after)
                {
                    free[at] = start + length;
                    free[at + 1] = end - start - length;
                }
                else
                {
                    removePair(at);
                }
                return start;
            }
        }
        return -1;
    };
    return {
        memory,
        take(wanted, align = RANGE_UNIT){
            // A power of two read in doubles: a 32-bit test would drop the high bits.
            if (!(Number.isInteger(wanted) && wanted > 0 && wanted <= 2 ** 32)
                || !(Number.isInteger(align) && align > 0 && align <= 2 ** 32
                && Number.isInteger(Math.log2(align))))
            {
                throw new RangeError(`arena: a range of ${wanted} bytes aligned to ${align}`);
            }
            const length = roundUp(wanted, RANGE_UNIT);
            let found = firstFit(length, align);
            if (found >= 0)
            {
                return found;
            }
            // Grown by what the range needs past the free range at the end,
            // within the limit; the pages it lies in are the memory's.
            const end = reach();
            const tail = free.length - 2;
            const last = tail >= 0 && free[tail] + free[tail + 1] === end ? free[tail] : end;
            if (roundUp(last, align) + length > limit)
            {
                return -1;
            }
            const pages = Math.ceil((roundUp(last, align) + length - memory.buffer.byteLength)
                / WASM_PAGE);
            if (pages > 0)
            {
                try
                {
                    memory.grow(pages);
                }
                catch {
                    return -1;
                }
            }
            if (reach() > end)
            {
                release(end, reach() - end, free.length);
            }
            found = firstFit(length, align);
            return found;
        },
        give(offset, given){
            const length = roundUp(given, RANGE_UNIT);
            if (!(Number.isInteger(given) && given > 0 && Number.isInteger(offset) && offset >= 0
                && offset % RANGE_UNIT === 0 && offset + length <= reach()))
            {
                throw new RangeError(`arena: ${given} bytes at ${offset} given back`);
            }
            // Free already in part: the list is in order, so its neighbours tell;
            // where it goes found once, for the check and the release.
            const at = placeOf(offset);
            if ((at < free.length && free[at] < offset + length)
                || (at > 0 && free[at - 2] + free[at - 1] > offset))
            {
                throw new RangeError(`arena: ${given} bytes at ${offset} given back, free already`);
            }
            release(offset, length, at);
        },
    };
}

/**
 * Bytes of `memory` as they are now: the view made again where the memory
 * grew past `view` (or there is none yet), else `view` itself.
 *
 * @param {WebAssembly.Memory} memory @param {Uint8Array | null} view
 * @returns {Uint8Array}
 */
export const bytesOf = (memory, view)=>(view !== null && view.buffer === memory.buffer
    ? view : new Uint8Array(memory.buffer));
