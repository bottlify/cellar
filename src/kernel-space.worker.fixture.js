/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A thread of `kernel-space.test.js`: it holds frames by the crate alone. */

import { parentPort, workerData } from 'node:worker_threads';
import { gateOver } from './kernel-ring.fixture.js';

const { role, memory, told, turn, lockAs, fence, count, spread } = workerData;
const gate = gateOver(memory);
if (role === 'across')
{
    parentPort?.postMessage(gate.gate_hold_across(told, 0, turn, -1n));
}
else
{
    // The same space, told as this thread's: `tell` of an opening here would write the same.
    const words = new Int32Array(memory.buffer);
    const own = told + 16;
    words.copyWithin(own, told, told + 11);
    words.set([lockAs, fence.word, fence.mine], own + 8);
    parentPort?.postMessage(gate.gate_holder(own, count, spread, 2));
}
