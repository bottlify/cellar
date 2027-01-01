/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A body of the cache entered to be read where it lies, and left: by the crate where it reaches. */

import { plainEntering } from './cache-plain.js';
import { kernelOver } from './kernel.js';

/**
 * @typedef {Object} Entering
 * @property {(id: number, nameAt: number, length: number, epoch: number) => number} enter  holds
 *     the body of record `id` where it is still the name's that was found there, its use stamped:
 *     `DONE`, or why not (`cache-codes.js`)
 * @property {(id: number) => void} leave  lets go of it
 */

/**
 * @param {import('./shared.js').SharedIndex} shared
 * @param {import('./shared.js').IndexView} index  over it
 * @returns {Entering}
 */
export function enteringOf(shared, index){
    const kernel = kernelOver(shared.memory);
    const root = shared.root / 4;
    return kernel === null ? plainEntering(index) : {
        enter: (id, nameAt, length, epoch)=>kernel.cache_enter(root, id, nameAt, length, epoch),
        leave: id=>kernel.cache_leave(root, id),
    };
}
