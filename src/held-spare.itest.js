/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program on a thread of its own, refused by the commit limit, and scratches let go of on the
 * keeper's thread with no sweep since: asked again, it has their room at once - the keeper's
 * thread on its event loop, or inside a wait of its own.
 */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { deadlineOf, waitFor } from './bell.js';
import { createMemory } from './memory.js';

const MIB = 1 << 20;
const SCRATCH = 1_360_000;

for (const waits of [false, true])
{
    test(`the keeper's thread ${waits ? 'inside a wait' : 'on its event loop'}: a program refused`
        + ' has what is let go of at its next ask', async()=>{
        const run = await createMemory({ memory: { hot: 64 * MIB }, threads: 4 });
        const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, disk: null,
            coldAfterMs: 1e6 });
        const reader = run.reader({ ...keeper.calls });
        for (let i = 0; i < 12; i++)
        {
            assert.ok(reader.hold(`scratch/${i}`, SCRATCH));
        }
        keeper.sweep();
        const told = new SharedArrayBuffer(16);
        const words = new Int32Array(told);
        const worker = new Worker(new URL('./held-spare.worker.fixture.js', import.meta.url));
        /** The next of its own words, past those of its joining. @param {string} word */
        const heard = async word=>{
            for (let [message] = await once(worker, 'message'); message !== word;)
            {
                [message] = await once(worker, 'message');
            }
        };
        const ready = heard('ready');
        await run.attach(worker, { extra: { told } });
        await ready;
        try
        {
            worker.postMessage('fill');
            await heard('said');
            assert.ok(words[1] > 400, `${words[1]} frames at first`);
            for (let i = 0; i < 12; i += 2)
            {
                reader.abandon(`scratch/${i}`);
            }
            const said = Atomics.load(words, 0);
            worker.postMessage('fill');
            // Busy at first, as a keeper is: the program sleeps by then, and is woken.
            for (const until = performance.now() + 100; performance.now() < until;);
            if (waits)
            {
                waitFor(words, 0, said, 3, deadlineOf(10_000));
            }
            else
            {
                await heard('said');
            }
            assert.ok(words[1] >= 7 * 16, `${words[1]} frames of the 124 let go of`);
            assert.ok(words[2] < 500, `a map took ${words[2]} ms`);
        }
        finally
        {
            await worker.terminate();
            run.close();
        }
    });
}
