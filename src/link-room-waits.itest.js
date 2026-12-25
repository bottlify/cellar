/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread that answers another which computes and reads nothing meanwhile: how long its event
 * loop stood for room, and that `figures()` says it.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from './memory.js';
import { test } from './test.fixture.js';

/** How long the asker computes with no look at its link. */
const COMPUTES_MS = 200;
/** It asks, computes, then reads what came. */
const ASKER = `const { workerData } = require('node:worker_threads');
import(workerData.at + 'memory.js').then(async({ joined })=>{
    const { parent } = await joined();
    const asked = [];
    for (let n = 0; n < workerData.asks; n++)
    {
        asked.push(parent.call('t', 'read', []));
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${COMPUTES_MS});
    const all = Promise.all(asked);
    parent.serve().catch(()=>{});
    await all;
    await parent.call('t', 'done', []);
});`;

/**
 * The longest this thread's loop stood while it answered `asks` reads of `bytes`, and what its
 * link says of it.
 *
 * @param {number} asks @param {number} bytes
 */
const answered = async(asks, bytes)=>{
    const run = await createMemory({ memory: { hot: 16 << 20 }, threads: 4 });
    const worker = new Worker(ASKER, { eval: true,
        workerData: { asks, at: new URL('./', import.meta.url).href } });
    const asker = { over: false };
    const { link } = await run.attach(worker, { handlers: { t: {
        read: ()=>new Uint8Array(bytes), done(){
            asker.over = true;
        } } } });
    let stood = 0;
    let last = performance.now();
    link.serve().catch(()=>{});
    while (!asker.over)
    {
        await new Promise(resolve=>setTimeout(resolve, 1));
        const now = performance.now();
        stood = Math.max(stood, now - last);
        last = now;
    }
    const { roomWaits, roomWaitedMs, roomWaitedMsPeak } = link.figures();
    await worker.terminate();
    run.close();
    return { stood, roomWaits, roomWaitedMs, roomWaitedMsPeak };
};

test('answers that find room hold nobody, and no wait for room is counted', async()=>{
    const got = await answered(2, 1000);
    assert.deepEqual([got.roomWaits, got.roomWaitedMs, got.roomWaitedMsPeak], [0, 0, 0]);
});

test('the longest wait for room is what the event loop of the thread that answers stood', async()=>{
    const got = await answered(2, 200_000);
    assert.ok(Math.abs(got.stood - got.roomWaitedMsPeak) < 50, JSON.stringify(got));
    assert.ok(got.roomWaitedMs >= got.roomWaitedMsPeak, JSON.stringify(got));
    assert.equal(got.roomWaits > 0, got.roomWaitedMsPeak > 0, JSON.stringify(got));
});

test('a thread that answers one which computes goes on with its own loop meanwhile',
    // Red, and known: the answer blocks for room till the asker reads.
    { todo: 'an answer that waits for room holds the event loop' }, async()=>{
        for (const [asks, bytes] of [[2, 200_000], [12, 20_000]])
        {
            const got = await answered(asks, bytes);
            assert.ok(got.stood < COMPUTES_MS / 2, `${asks} of ${bytes}: ${JSON.stringify(got)}`);
        }
    });
