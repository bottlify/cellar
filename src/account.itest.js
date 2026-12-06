/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two takers of one kind near its ceiling: one asks past the account's limit
 * and is refused, again and again, on another thread; the other asks what
 * both totals have room for, and is never refused for the first one's
 * refusal - the common refusal does not count against the kind meanwhile.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { createAccountMemory, openAccount } from './account.js';

const MIB = 1 << 20;

test('a take the limit refuses does not hold the kind meanwhile: another with room is never'
    + ' refused for it', async()=>{
    const memory = createAccountMemory({ limit: 64 * MIB, kinds: { guest: 64 * MIB,
        other: Infinity } });
    const account = openAccount(memory);
    assert.equal(account.take(32 * MIB, 'other'), true);
    const stop = new SharedArrayBuffer(8);
    const words = new Int32Array(stop);
    const worker = new Worker(new URL('./account.worker.fixture.js', import.meta.url),
        { workerData: { memory, stop, bytes: 40 * MIB, kind: 'guest' } });
    const done = new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    });
    while (Atomics.load(words, 1) === 0)
    {
        await new Promise(resolve=>setTimeout(resolve, 1));
    }
    let refused = 0;
    let taken = 0;
    const until = performance.now() + 300;
    while (performance.now() < until)
    {
        if (account.take(30 * MIB, 'guest'))
        {
            taken++;
            account.give(30 * MIB, 'guest');
        }
        else
        {
            refused++;
        }
    }
    Atomics.store(words, 0, 1);
    const other = /** @type {{ refused: number }} */ (await done);
    await worker.terminate();
    assert.ok(other.refused > 1000, `the other taker raced: ${other.refused} refusals`);
    assert.equal(refused, 0, `refused ${refused} of ${refused + taken} with room in both totals`);
});
