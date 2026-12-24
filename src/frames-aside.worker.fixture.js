/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program's thread (`frames-aside.itest.js`): it adds to its word of frames chosen by `seed`,
 * each found by the frame table once a section and written through all of it, as translated code
 * does in a loop, until told to stop; then says how much it added to each and which frame did
 * not hold its number.
 */

import { parentPort, workerData } from 'node:worker_threads';

import { FRAME_CHECK, deltaOf } from './frame-table.js';
import { openFrames } from './frames.js';
import { openMemory } from './memory.js';
import { openQuiet } from './quiet.js';

const F = 65536;
const { memory, frames, tableAt, quietAt, spaceAt, nullFrame, left, word, seed } = workerData;
/** @type {Int32Array} */
const stop = workerData.stop;
const run = openMemory(memory);
const table = new Uint32Array(memory.buffer, tableAt, frames);
const quiet = openQuiet({ memory, at: quietAt, slots: 8, identity: run.identity });
const space = openFrames({ memory, table, nullFrame, pages: run.pages, quiet, at: spaceAt,
    pageFile: null });
const slot = quiet.join();
const added = new Map(left.map((/** @type {number} */ frame)=>[frame, 0]));
/** @type {[number, number][]} */
const wrong = [];
let faults = 0;
let state = seed;
parentPort?.postMessage('begun');
while (Atomics.load(stop, 0) === 0)
{
    quiet.enter(slot);
    let faulted = -1;
    /** The frames of this section and where each lies: looked up once, as a loop's are. */
    const chosen = [];
    for (let k = 0; k < 8 && faulted < 0; k++)
    {
        state = Math.imul(state, 1103515245) + 12345 | 0;
        const frame = left[(state >>> 8) % left.length];
        const entry = Atomics.load(table, frame);
        if ((entry & FRAME_CHECK) !== 0)
        {
            faulted = frame;
            continue;
        }
        chosen.push([frame, (frame * F + deltaOf(entry) >>> 0) / 4]);
    }
    const words = new Uint32Array(memory.buffer);
    for (let turn = 0; turn < 500; turn++)
    {
        for (const [frame, at] of chosen)
        {
            words[at] !== frame && wrong.length < 5 && wrong.push([frame, words[at]]);
            words[at + word]++;
        }
    }
    chosen.forEach(([frame])=>added.set(frame, added.get(frame) + 500));
    quiet.leave(slot);
    if (faulted >= 0)
    {
        faults++;
        space.fault(faulted);
        space.settle();
    }
}
quiet.part?.(slot);
parentPort?.postMessage({ added: [...added], wrong, faults });
