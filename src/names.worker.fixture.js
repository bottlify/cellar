/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread walking the names under a prefix (`names.itest.js`) while the
 * keeper's thread puts and drops long names under another and packs the
 * names together: every walk must answer the names kept, no more, no fewer.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { createReader } from './reader.js';

const { shared, words, kept, once } = workerData;
const control = new Int32Array(words);
const STOP = 0;
const WALKS = 1;

/** The walk asks the keeper nothing. */
const refuse = ()=>{
    throw new Error('names race: the walk asks the keeper nothing');
};
const reader = createReader({ shared, keeper: { ownThread: false, reserve: refuse, raise: refuse,
    raiseLater: refuse, drop: refuse } });
if (once)
{
    // One walk, answered when it is done.
    parentPort?.postMessage({ names: reader.names('kept/').sort() });
    process.exit(0);
}
const expected = JSON.stringify(kept);
/** @type {string[]} */
const failures = [];
let walks = 0;
while (Atomics.load(control, STOP) === 0)
{
    const count = reader.countNames('kept/');
    if (count !== kept.length && failures.length < 5)
    {
        failures.push(`counted ${count}`);
    }
    const said = JSON.stringify(reader.names('kept/').sort());
    if (said !== expected && failures.length < 5)
    {
        failures.push(said);
    }
    Atomics.store(control, WALKS, ++walks);
}
parentPort?.postMessage({ walks, failures });
