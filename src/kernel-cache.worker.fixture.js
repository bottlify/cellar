/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A thread of `kernel-cache.test.js`: it reads bodies by the crate alone, until it is stopped. */

import { parentPort, workerData } from 'node:worker_threads';
import { gateOver } from './kernel-ring.fixture.js';

const { memory, root, at, names, words, length, stop } = workerData;
const gate = gateOver(memory);
const all = new Int32Array(memory.buffer);
let read = 0;
while (read >= 0 && Atomics.load(all, stop) === 0)
{
    const more = gate.gate_bodies(root / 4, at / 4, names, words, length, 1000);
    read = more < 0 ? more : read + more;
}
parentPort?.postMessage(read);
