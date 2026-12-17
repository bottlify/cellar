/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread of `frames-lent.itest.js`: opens the space with a reader of the keeper on
 * the main thread as its cache, gives frames `[0, 2)` a source over body `file`, reads
 * a byte of each and sends the parent a separate loan to return after this thread ends.
 * The frame holds belong to the space.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openClient } from './channel.js';
import { FRAME_BYTES as F } from './frame-table.js';
import { openSpace, readByte, remoteFile } from './frames-space.fixture.js';
import { openKeeperClient } from './remote.js';
import { createReader } from './reader.js';

const { memory, frames, ram, channel, shared } = workerData;
const client = openKeeperClient(openClient(channel));
const reader = createReader({ shared, keeper: client.keeper });
const { table, space } = openSpace(memory, frames, ram, remoteFile(client), { cache: reader });
/** @type {import('./frames.js').FrameSource} */
const source = {
    fill: ()=>false,
    writable: ()=>false,
    body: frame=>({ name: 'file', offset: frame * F }),
};
const bytes = space.source(0, 2 * F, source) === 'ok'
    ? [readByte(memory, table, space, 3), readByte(memory, table, space, F + 3)] : [];
const loan = reader.lend('other');
parentPort?.postMessage({ hold: loan?.hold, opening: space.id, bytes,
    lentNow: space.figures().lentNow });
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
