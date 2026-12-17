/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One thread of the spans' gate (`spans.itest.js`): places spans of sizes by its
 * seed, half of them small values packed in grains, fills each with a byte of its
 * own, keeps up to 16, and before each give checks every byte is still its own - a
 * span or a slot placed twice, or over another, is found there. Posts its count,
 * or what it found. `hold`: places and posts, then waits to be terminated with its
 * spans held.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { PACKED_MOST, openSpans } from './spans.js';
import { openIdentities } from './identity.js';

const { memory, ids, seed, rounds, hold } = workerData;
const identity = openIdentities(ids).join();
const spans = openSpans(memory, { identity });
const bytes = new Uint8Array(memory.memory);
const mark = (identity.id * 31 + 7) & 0xff || 1;
let state = seed >>> 0 || 1;
const next = ()=>{
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
};
/** @type {[number, number][]} */
const held = [];
let placed = 0;
let refused = 0;
/** @type {string | null} */
let failed = null;
/** @param {number} at @param {number} length */
const check = (at, length)=>{
    for (let k = 0; k < length; k++)
    {
        if (bytes[at + k] !== mark)
        {
            return `byte ${k} of the span at ${at} is ${bytes[at + k]}, not ${mark}`;
        }
    }
    return null;
};
for (let round = 0; round < rounds && failed === null; round++)
{
    if (held.length < 16 && (next() & 1) === 0)
    {
        // Half the places small values, packed in grains other places' values share.
        const length = 1 + next() % ((next() & 2) === 0 ? PACKED_MOST : 24 * 1024);
        const at = spans.placeIfRoom(length);
        if (at < 0)
        {
            refused++;
            continue;
        }
        if (spans.ownerOf(at) !== identity.id)
        {
            failed = `the span at ${at} placed here says ${spans.ownerOf(at)}`;
        }
        bytes.fill(mark, at, at + length);
        held.push([at, length]);
        placed++;
    }
    else if (held.length > 0)
    {
        const [at, length] = held.splice(next() % held.length, 1)[0];
        failed = check(at, length);
        spans.give(at);
    }
}
for (const [at, length] of held)
{
    failed ??= check(at, length);
    if (!hold)
    {
        spans.give(at);
    }
}
parentPort?.postMessage({ id: identity.id, placed, refused, failed, held: held.length });
