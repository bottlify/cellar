/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { serveWhileWaiting } from './bell.js';
import { parentPort, workerData } from 'node:worker_threads';
import { fileSource, openSpace } from './frames-space.fixture.js';

const { memory, frames, ram } = workerData;
const flags = new Int32Array(workerData.flags);
const { space } = openSpace(memory, frames, ram, null);
const { source } = fileSource();
/** @param {number} frame @param {Uint8Array} bytes */
const fill = (frame, bytes)=>{
    Atomics.store(flags, 0, 1);
    Atomics.notify(flags, 0);
    Atomics.wait(flags, 0, 1);
    return source.fill(frame, bytes);
};
space.source(0, 65536, { ...source, fill });
const remove = serveWhileWaiting(()=>{
    Atomics.store(flags, 0, 3);
    Atomics.notify(flags, 0);
});
parentPort?.postMessage(space.fault(0));
remove();
