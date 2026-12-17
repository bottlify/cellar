/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread that blocks still serves what it serves (`serveWhileWaiting`): a thread
 * waiting on another that needs it back answers it from inside the wait, the
 * one mechanism every blocking wait of Cellar goes through.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { Worker } from 'node:worker_threads';
import { createChannel } from './channel.js';
import { createLinkMemory } from './link.js';

const fixture = new URL('./waiting.worker.fixture.js', import.meta.url);

/** @param {boolean} hook @param {number} timeoutMs */
const run = async(hook, timeoutMs)=>{
    const memory = createLinkMemory();
    const channel = createChannel({ slots: 2, slotBytes: 64 });
    const b = new Worker(fixture, { workerData: { role: 'b', end: memory.b, channel, timeoutMs } });
    const a = new Worker(fixture, { workerData: { role: 'a', end: memory.a, channel, hook,
        timeoutMs } });
    const answer = await new Promise((resolve, reject)=>{
        a.once('message', resolve);
        a.once('error', reject);
    });
    await Promise.all([a.terminate(), b.terminate()]);
    return /** @type {{ answer: unknown, ms: number }} */ (answer);
};

test('a side blocked in ask serves its channel while it waits: the other side\'s call back'
    + ' is answered in milliseconds, not by a timeout', async()=>{
    const { answer, ms } = await run(true, 3000);
    assert.equal(answer, 42);
    assert.ok(ms < 1000, `answered in ${ms.toFixed(0)} ms`);
});
