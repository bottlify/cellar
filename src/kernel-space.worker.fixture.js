/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A thread of `kernel-space.test.js`: it holds frames by the crate alone. */

import { parentPort, workerData } from 'node:worker_threads';
import { TOLD_BYTES } from './frames.js';
import { gateOver } from './kernel-ring.fixture.js';

const { role, memory, told, turn, lockAs, fence, stop, spread } = workerData;
const gate = gateOver(memory);
if (role === 'across')
{
    parentPort?.postMessage(gate.gate_hold_across(told, 0, turn, -1n));
}
else
{
    // The same space, told as this thread's: `tell` of an opening here would write the same.
    const words = new Int32Array(memory.buffer);
    const own = told + 32;
    words.copyWithin(own, told, told + TOLD_BYTES / 4);
    words.set([lockAs, fence.word, fence.mine], own + 8);
    let held = 0;
    // Till it is told to stop, and not before it held enough: it may begin after all was put out.
    while (held >= 0 && (held <= 1000 || Atomics.load(words, stop) === 0))
    {
        const more = gate.gate_holder(own, 1000, spread, 2);
        held = more < 0 ? more : held + more;
    }
    parentPort?.postMessage(held);
}
