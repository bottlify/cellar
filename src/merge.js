/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Does either view cover a byte of the other?
 *
 * @param {Uint8Array} a @param {Uint8Array} b
 */
const overlaps = (a, b)=>a.buffer === b.buffer
    && a.byteOffset < b.byteOffset + b.length && b.byteOffset < a.byteOffset + a.length;

/**
 * Apply only the bytes that changed since this writer's last observation.
 * Other writers' changes in the target survive, even in the same word.
 * Advances the caller's private previous image in place. No view is kept.
 *
 * The three ranges must be disjoint, equally long and stable during the call.
 * The caller orders writers and supplies any synchronization for shared memory.
 *
 * @param {Uint8Array} target
 * @param {Uint8Array} previous
 * @param {Uint8Array} current
 * @returns {boolean} Whether this writer changed any byte.
 */
export function mergeByteChanges(target, previous, current){
    return mergeCounted(target, previous, current);
}

/**
 * Section histories also track whether each version became empty.
 * Only changed bytes affect either count.
 * @param {Uint8Array} target @param {Uint8Array} previous @param {Uint8Array} current
 * @param {{nonzero: number}} [published] @param {{nonzero: number}} [observed]
 */
export function mergeCounted(target, previous, current, published, observed){
    if (!(target instanceof Uint8Array && previous instanceof Uint8Array
        && current instanceof Uint8Array))
    {
        throw new TypeError('mergeByteChanges needs three Uint8Array views');
    }
    const length = previous.length;
    if (target.length !== length || current.length !== length
        || overlaps(target, previous) || overlaps(target, current) || overlaps(previous, current))
    {
        throw new RangeError('mergeByteChanges needs disjoint ranges of equal size');
    }

    let changed = false;
    let at = 0;
    // Skip equal words when aligned. A changed word still merges byte by byte.
    if (((previous.byteOffset | current.byteOffset) & 3) === 0)
    {
        const words = Math.floor(length / 4);
        const before = new Uint32Array(previous.buffer, previous.byteOffset, words);
        const now = new Uint32Array(current.buffer, current.byteOffset, words);
        for (let word = 0; word < words; word++)
        {
            if (before[word] !== now[word])
            {
                for (let i = word * 4; i < word * 4 + 4; i++)
                {
                    const value = current[i];
                    if (value !== previous[i])
                    {
                        if (published && observed)
                        {
                            published.nonzero += +(value !== 0) - +(target[i] !== 0);
                            observed.nonzero += +(value !== 0) - +(previous[i] !== 0);
                        }
                        target[i] = value;
                        previous[i] = value;
                        changed = true;
                    }
                }
            }
        }
        at = words * 4;
    }
    for (; at < length; at++)
    {
        const value = current[at];
        if (value !== previous[at])
        {
            if (published && observed)
            {
                published.nonzero += +(value !== 0) - +(target[at] !== 0);
                observed.nonzero += +(value !== 0) - +(previous[at] !== 0);
            }
            target[at] = value;
            previous[at] = value;
            changed = true;
        }
    }
    return changed;
}
