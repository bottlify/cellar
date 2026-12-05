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

/** A wasm page: what a memory grows by. */
export const WASM_PAGE = 65536;
/** What a range is aligned to and rounded up to unless asked otherwise. */
export const RANGE_UNIT = 4096;

/**
 * A memory with what places ranges in it: `take(bytes, align)` answers where
 * a range of `bytes` lies (a multiple of `align`), or -1 where there is no
 * room; `give(offset, bytes)` takes back a range `take` answered. `holds`: the
 * unit a range holds memory in from its take, whole (a machine's 64 KiB pages: a
 * 4 KiB range holds one); absent or 0, a range holds its pages as they are written,
 * as a fresh memory's do.
 *
 * @typedef {{ memory: WebAssembly.Memory, take: (bytes: number, align?: number) => number,
 *     give: (offset: number, bytes: number) => void, holds?: number }} Arena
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
    const memory = new WebAssembly.Memory({ initial: Math.ceil(bytes / WASM_PAGE),
        maximum: Math.ceil(most / WASM_PAGE), shared: canShare() });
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
     * made one.
     *
     * @type {number[]}
     */
    const free = [];
    /** @param {number} offset @param {number} length */
    const release = (offset, length)=>{
        let at = 0;
        while (at < free.length && free[at] < offset)
        {
            at += 2;
        }
        free.splice(at, 0, offset, length);
        // With the one after, then with the one before.
        if (at + 2 < free.length && free[at] + free[at + 1] === free[at + 2])
        {
            free[at + 1] += free[at + 3];
            free.splice(at + 2, 2);
        }
        if (at > 0 && free[at - 2] + free[at - 1] === free[at])
        {
            free[at - 1] += free[at + 1];
            free.splice(at, 2);
        }
    };
    if (reach() > 0)
    {
        release(0, reach());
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
                /** @type {number[]} */
                const left = [];
                if (start > from)
                {
                    left.push(from, start - from);
                }
                if (end > start + length)
                {
                    left.push(start + length, end - start - length);
                }
                free.splice(at, 2, ...left);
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
                release(end, reach() - end);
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
            // Free already in part: the list is in order, so its neighbours tell.
            let at = 0;
            while (at < free.length && free[at] < offset)
            {
                at += 2;
            }
            if ((at < free.length && free[at] < offset + length)
                || (at > 0 && free[at - 2] + free[at - 1] > offset))
            {
                throw new RangeError(`arena: ${given} bytes at ${offset} given back, free already`);
            }
            release(offset, length);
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
