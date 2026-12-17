/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The spans' gate: four threads place and give spans of one range at once, each
 * filling its own and checking them before it gives them (`spans.worker.fixture.js`),
 * half of them small values packed in grains: no span or slot is placed twice or
 * over another, and every one comes back. Then a thread
 * terminated holding spans, said gone: they are given back.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createSpansMemory, openSpans } from './spans.js';
import { identitiesBytes, openIdentities } from './identity.js';

const WORKER = new URL('./spans.worker.fixture.js', import.meta.url);

/** @param {any} workerData */
const run = async workerData=>{
    const worker = new Worker(WORKER, { workerData });
    try
    {
        return await Promise.race([once(worker, 'message').then(([message])=>message),
            once(worker, 'error').then(([e])=>{
                throw e;
            })]);
    }
    finally
    {
        await worker.terminate();
    }
};

test('four threads place and give spans of one range at once: none placed twice, all back',
    async()=>{
        const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 8 })), at: 0,
            count: 8 };
        const memory = createSpansMemory({ bytes: 1 << 20 });
        const answers = await Promise.all([0x2545f491, 0x9e3779b9, 0x1b873593, 0x85ebca6b]
            .map(seed=>run({ memory, ids, seed, rounds: 40_000 })));
        for (const { failed, placed } of answers)
        {
            assert.equal(failed, null);
            assert.ok(placed > 1000, `${placed} placed`);
        }
        const table = openIdentities(ids);
        const spans = openSpans(memory, { identity: table.join() });
        assert.equal(spans.figures().usedBytes, 0, 'every span given back');
    });

test('a thread terminated holding spans, said gone: its spans given back', async()=>{
    const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 8 })), at: 0, count: 8 };
    const memory = createSpansMemory({ bytes: 1 << 20 });
    const table = openIdentities(ids);
    const spans = openSpans(memory, { identity: table.join() });
    const { id, held, failed } = await run({ memory, ids, seed: 7, rounds: 200, hold: true });
    assert.equal(failed, null);
    assert.ok(held > 0 && spans.figures().usedBytes > 0, 'it held spans as it ended');
    table.gone(id);
    assert.equal(spans.figures().usedBytes, 0);
});
