/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread of the long holds' gate (`entered.itest.js`): joins the identities,
 * holds two bodies until promises that never settle, keeps a third, then reads
 * a fourth synchronously and stays inside it until it is terminated.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openIdentities } from './identity.js';
import { createReader } from './reader.js';

const { shared, table, count, control } = workerData;
const identity = openIdentities({ memory: table, at: 0, count }).join();
const refuse = ()=>{
    throw new Error('long holds gate: the worker asks the keeper nothing');
};
const reader = createReader({ shared, identity, keeper: {
    ownThread: false, reserve: refuse, raise: refuse,
    raiseLater: ()=>{}, drop: refuse } });
for (const name of ['held/1', 'held/2'])
{
    reader.with(name, ()=>new Promise(()=>{}));
}
if (!reader.keep('kept'))
{
    throw new Error('long holds gate: kept not kept');
}
const words = new Int32Array(control);
parentPort?.postMessage({ id: identity.id });
reader.with('read', ()=>{
    Atomics.store(words, 0, 1);
    Atomics.notify(words, 0);
    // Inside until terminated.
    Atomics.wait(words, 1, 0);
});
