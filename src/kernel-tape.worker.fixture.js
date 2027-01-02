/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A thread of `kernel-tape.test.js`: a writer of a tape, or its reader, by the crate alone. */

import { parentPort, workerData } from 'node:worker_threads';
import { gateOver } from './kernel-ring.fixture.js';

const { role, memory, at, who, count, ahead, stop } = workerData;
const gate = gateOver(memory);
parentPort?.postMessage(role === 'writer' ? gate.gate_tape_writer(at, who, count)
    : gate.gate_tape_reader(at, count, ahead, stop));
