/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Takes pages, looks at those that came as never given, writes all and gives them back. */

import { parentPort, workerData } from 'node:worker_threads';
import { openMemory } from './memory.js';
import { PAGE_BYTES } from './pages.js';

const { memory, stop, seed } = /** @type {{ memory: WebAssembly.Memory, stop: Int32Array,
 *     seed: number }} */ (workerData);
const run = openMemory(memory);
const said = { torn: 0, clean: 0, refused: 0 };
/** @type {number[]} */
const held = [];
let at = seed;
while (Atomics.load(stop, 0) === 0)
{
    at = Math.imul(at, 1103515245) + 12345 >>> 0;
    for (let k = (at >>> 8) % 12; k >= 0; k--)
    {
        const one = run.pages.take();
        if (one === null)
        {
            said.refused++;
            continue;
        }
        const words = new Int32Array(memory.buffer, one.page * PAGE_BYTES, PAGE_BYTES / 4);
        if (!one.given)
        {
            said.clean++;
            said.torn += words.every(word=>word === 0) ? 0 : 1;
        }
        words.fill(seed);
        // Zeroed while it is held, it is nobody's word any more.
        said.torn += words.every(word=>word === seed) ? 0 : 1;
        held.push(one.page);
    }
    while (held.length > (at >>> 20) % 40)
    {
        run.pages.give(/** @type {number} */ (held.shift()));
    }
}
held.forEach(page=>run.pages.give(page));
run.close();
parentPort?.postMessage(said);
