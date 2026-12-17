/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The seqlock's gate: a writer in a worker writes blocks by a seed while
 * readers in three others copy them, and every copy a read answers must be
 * whole - every word of one write (`seqlock.worker.fixture.js`). The gate
 * cannot pass on readers that saw nothing move: each must see many
 * generations, and the writer must have written over them. And a writer
 * stopped inside its write: a read ends bounded, a reader asleep on it wakes
 * once a host takes the block over.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createSeqlockMemory, openSeqlock } from './seqlock.js';

const WORKER = new URL('./seqlock.worker.fixture.js', import.meta.url);
const READERS = 3;

/** The workers a test started, ended however it ends: a failed one leaves none running. */
/** @type {Worker[]} */
const started = [];
/** @param {any} workerData */
const start = workerData=>{
    const worker = new Worker(WORKER, { workerData });
    started.push(worker);
    return worker;
};
/** @param {(t: import('node:test').TestContext) => Promise<void>} body */
const ending = body=>async(/** @type {import('node:test').TestContext} */ t)=>{
    try
    {
        await body(t);
    }
    finally
    {
        await Promise.all(started.splice(0).map(worker=>worker.terminate()));
    }
};

/** The message `worker` posts first, or its error. @param {Worker} worker */
const first = async worker=>(await Promise.race([once(worker, 'message'),
    once(worker, 'error').then(([e])=>{
        throw e;
    })]))[0];

test('three readers, a guest among them, copy only whole blocks of a writer', ending(async t=>{
    // A reader that saw fewer generations than it must in its time (8 s a seed, a
    // passing run takes 0.3 s) ran apart from the writer: the gate did not race them
    // and says so, skipped - never passed on copies of a block that stood still.
    /** @type {string[]} */
    const apart = [];
    for (const [seed, words] of [[0x2545f491, 16], [0x9e3779b9, 3], [0x1b873593, 61]])
    {
        const memory = createSeqlockMemory({ words });
        const done = new SharedArrayBuffer(8);
        new Int32Array(done)[0] = READERS;
        const readers = Array.from({ length: READERS }, (_, n)=>start({ role: 'reader', memory,
            seed: seed + 7919 * (n + 1), done, minimum: 100_000, generationsLeast: 5000,
            budgetMs: 8000, guest: n === 0 }));
        const writer = start({ role: 'writer', memory, seed, done, minimum: 20_000 });
        const [{ writes }, ...counts] = await Promise.all([writer, ...readers].map(first));
        for (const { copies, torn, generations } of counts)
        {
            assert.equal(torn, 0, `${words} words, seed ${seed}: no copy of two writes`);
            assert.ok(copies >= 100_000);
            if (generations < 5000)
            {
                apart.push(`${words} words: ${generations}`);
            }
        }
        assert.ok(writes >= 20_000);
        assert.equal(openSeqlock(memory).generation(), 2 * writes, 'every write ended');
        await Promise.all(started.splice(0).map(worker=>worker.terminate()));
    }
    if (apart.length > 0)
    {
        t.skip(`not measured: readers saw too few generations of 5000 in 8 s (${apart.join(', ')}),`
            + ' the threads did not run at once - more threads than cores');
    }
}));

test('writers on two threads race by begin(expected): one wins a generation, no write lost or torn',
    ending(async t=>{
        const words = 7;
        const memory = createSeqlockMemory({ words });
        const done = new SharedArrayBuffer(8);
        const racers = [1, 2].map(seed=>start({ role: 'racer', memory, seed, done,
            minimum: 50_000 }));
        const counts = await Promise.all(racers.map(first));
        const into = new Int32Array(words);
        const lock = openSeqlock(memory);
        const generation = lock.read(into);
        const wins = counts.reduce((sum, { wins: w })=>sum + w, 0);
        for (const { torn } of counts)
        {
            assert.equal(torn, 0, 'no copy of two writes');
        }
        assert.equal(generation, 2 * wins, 'each win one write, ended');
        assert.equal(into[0], wins, 'each win one on from the write it read: none from the'
            + ' same generation as another');
        if (counts.every(({ losses })=>losses === 0))
        {
            t.skip('not measured: no begin lost, the two threads did not run at once');
        }
    }));

test('a writer stopped inside a write: a reader asleep on it wakes at a take-over',
    ending(async()=>{
        const memory = createSeqlockMemory({ words: 4 });
        const done = new SharedArrayBuffer(8);
        const host = openSeqlock(memory);
        host.write([5, 5, 5, 5]);
        const stopped = start({ role: 'stop', memory, seed: 1, done, minimum: 0 });
        assert.equal(await first(stopped), 'inside');
        const sleeper = start({ role: 'sleeper', memory, seed: 1, done, minimum: 0 });
        assert.equal(await first(sleeper), 'reading');
        const answer = first(sleeper);
        // Asleep on the generation: its count of sleepers says so.
        const head = new Int32Array(memory.buffer, memory.at, 4);
        for (let tries = 0; Atomics.load(head, 3) === 0; tries++)
        {
            assert.ok(tries < 2000, 'the reader sleeps on the write under way');
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        assert.equal(host.tryRead(new Int32Array(4)), -1);
        const since = performance.now();
        assert.equal(host.takeOver([8, 8, 8, 8]), 6);
        assert.deepEqual(await answer, { read: 6, first: 8 });
        assert.ok(performance.now() - since < 2000, 'woken by the take-over, not its deadline');
    }));
