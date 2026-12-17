/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An arena (`arena.js`'s `Arena`) over a region of a memory another thread's arena
 * gave: each thread of a test places in its own, as a run's threads take pages of one
 * account. It counts what it holds, so a test sees every range given back.
 */

/**
 * @param {WebAssembly.Memory} memory @param {number} from @param {number} bytes
 * @returns {import('./arena.js').Arena & { held: () => number, takes: () => number }}
 */
export function regionArena(memory, from, bytes){
    /** The ranges held, by offset: their bytes as taken. @type {Map<number, number>} */
    const ranges = new Map();
    let next = from;
    let taken = 0;
    return {
        memory,
        take(length, align = 8){
            const at = Math.ceil(next / align) * align;
            if (at + length > from + bytes)
            {
                return -1;
            }
            next = at + length;
            ranges.set(at, length);
            taken++;
            return at;
        },
        give(at, length){
            if (ranges.get(at) !== length)
            {
                throw new RangeError(`region: ${length} bytes at ${at} given back, not taken so`);
            }
            ranges.delete(at);
            // Placed from the start again once all is back: a test's ranges come and go.
            if (ranges.size === 0)
            {
                next = from;
            }
        },
        held: ()=>[...ranges.values()].reduce((sum, length)=>sum + length, 0),
        takes: ()=>taken,
    };
}
