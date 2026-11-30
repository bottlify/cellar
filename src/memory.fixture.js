/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A memory as a host would give it: a `WebAssembly.Memory` with a kernel of
 * the host's own placing ranges, not the arena's. It places from the top of
 * what it has down, and a range the host took for itself lies first, so no
 * range of the keeper's starts where the arena would put it: a test passing
 * over both reads every place from the memory, never from an assumption of
 * where the arena puts things.
 *
 * `CELLAR_MEMORY=host` gives one to every keeper a test opens without a
 * memory of its own (`npm run test:memory`).
 */

import { RANGE_UNIT, WASM_PAGE } from './arena.js';

/** Whether the tests run over a host's memory. */
// A browser running the same cases has no process to ask.
export const OVER_HOST_MEMORY = typeof process === 'object'
    && process.env?.CELLAR_MEMORY === 'host';

/** @param {number} bytes @param {number} unit */
const roundUp = (bytes, unit)=>Math.ceil(bytes / unit) * unit;

/**
 * @param {{ most?: number }} [options]
 * @returns {import('./arena.js').Arena}
 */
export function hostMemory({ most = 2 ** 31 } = {}){
    const memory = new WebAssembly.Memory({ initial: 1, maximum: most / WASM_PAGE,
        shared: typeof SharedArrayBuffer === 'function' });
    /** Free ranges by offset, as offset and length pairs, apart from each other. @type {number[]} */
    const free = [];
    /** @param {number} offset @param {number} length */
    const release = (offset, length)=>{
        let at = 0;
        while (at < free.length && free[at] < offset)
        {
            at += 2;
        }
        free.splice(at, 0, offset, length);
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
    // The host's own first: 12 KiB the keeper never has.
    release(3 * RANGE_UNIT, WASM_PAGE - 3 * RANGE_UNIT);
    /** The highest place `length` fits at, a multiple of `align`, taken; or -1. @param {number} length @param {number} align */
    const lastFit = (length, align)=>{
        for (let at = free.length - 2; at >= 0; at -= 2)
        {
            const from = free[at];
            const end = from + free[at + 1];
            const start = Math.floor((end - length) / align) * align;
            if (start >= from)
            {
                free.splice(at, 2);
                if (start > from)
                {
                    release(from, start - from);
                }
                if (end > start + length)
                {
                    release(start + length, end - start - length);
                }
                return start;
            }
        }
        return -1;
    };
    return {
        memory,
        take(wanted, align = RANGE_UNIT){
            const length = roundUp(wanted, RANGE_UNIT);
            let found = lastFit(length, align);
            if (found < 0)
            {
                const size = memory.buffer.byteLength;
                const pages = Math.ceil((length + align) / WASM_PAGE);
                if (size + pages * WASM_PAGE > most)
                {
                    return -1;
                }
                memory.grow(pages);
                release(size, pages * WASM_PAGE);
                found = lastFit(length, align);
            }
            return found;
        },
        give(offset, given){
            const length = roundUp(given, RANGE_UNIT);
            for (let at = 0; at < free.length; at += 2)
            {
                if (offset < free[at] + free[at + 1] && free[at] < offset + length)
                {
                    throw new RangeError(
                        `host memory: ${given} bytes at ${offset} given back twice`);
                }
            }
            release(offset, length);
        },
    };
}
