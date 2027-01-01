/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A thread of `kernel-cache.test.js`: it reads bodies by the crate alone, until it is stopped. */

import { parentPort, workerData } from 'node:worker_threads';
import { gateOver } from './kernel-ring.fixture.js';

const { memory, root, at, names, words, length, steady, looks = 20_000, stop } = workerData;
const gate = gateOver(memory);
const all = new Int32Array(memory.buffer);
let read = 0;
while (read >= 0 && Atomics.load(all, stop) === 0)
{
    const more = gate.gate_bodies(root / 4, at / 4, names, words, length, 200);
    const found = gate.gate_names(root / 4, at / 4, steady, words, length, looks);
    read = Math.min(more, found) < 0 ? Math.min(more, found) : read + more;
}
parentPort?.postMessage(read);
