/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A thread of `kernel-tape.test.js`: a writer of a tape, or its reader, by the crate alone. */

import { parentPort, workerData } from 'node:worker_threads';
import { gateOver } from './kernel-ring.fixture.js';

const { role, memory, at, who, count, ahead, stop, bytes, lags } = workerData;
const gate = gateOver(memory);
/** @type {Record<string, () => number>} */
const ROLES = {
    writer: ()=>gate.gate_tape_writer(at, who, count),
    reader: ()=>gate.gate_tape_reader(at, count, ahead, stop),
    'far writer': ()=>gate.gate_far_writer(at, who, count, bytes),
    hand: ()=>gate.gate_far_hand(at, count, bytes),
    'far reader': ()=>gate.gate_far_reader(at, count, bytes, lags),
};
parentPort?.postMessage(ROLES[role]());
