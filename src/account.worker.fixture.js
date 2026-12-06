/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A taker the account refuses, over and over, until told to stop
 * (`account.itest.js`): its take fits its kind's ceiling and not the limit.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openAccount } from './account.js';

const { memory, stop, bytes, kind } = workerData;
const account = openAccount(memory);
const words = new Int32Array(stop);
let refused = 0;
Atomics.store(words, 1, 1);
while (Atomics.load(words, 0) === 0)
{
    if (account.take(bytes, kind))
    {
        throw new Error('account gate: a take past the limit was granted');
    }
    refused++;
}
parentPort?.postMessage({ refused });
