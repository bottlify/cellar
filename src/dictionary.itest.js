/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The dictionary's gate: two writers in workers intern one set of names, each in
 * its own order, while three readers in others read every word below each count
 * they load (`dictionary.worker.fixture.js`). No reader may see a torn entry, an
 * entry not published, or a word whose lookup is another; both writers get the
 * same word for each name; the readers must have seen the count move many times,
 * or they raced nothing and the gate says so.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createDictionaryMemory, openDictionary } from './dictionary.js';
import { identitiesBytes } from './identity.js';
import { nameOf } from './dictionary.cases.fixture.js';

const WORKER = new URL('./dictionary.worker.fixture.js', import.meta.url);
const TOTAL = 20_000;

test('readers on three threads never see a torn or unpublished entry while two writers intern'
    + ' one set', async t=>{
    const memory = createDictionaryMemory({ entries: TOTAL, bytes: TOTAL * 64 });
    const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 8 })), at: 0, count: 8 };
    /** @type {Worker[]} */
    const workers = [];
    try
    {
        const readers = [1, 2, 3].map(()=>new Worker(WORKER,
            { workerData: { role: 'reader', memory, total: TOTAL } }));
        const writers = [0x2545f491, 0x9e3779b9].map(seed=>new Worker(WORKER,
            { workerData: { role: 'writer', memory, ids, seed, total: TOTAL } }));
        workers.push(...readers, ...writers);
        const answers = await Promise.all(workers.map(worker=>Promise.race([
            once(worker, 'message').then(([message])=>message),
            once(worker, 'error').then(([e])=>{
                throw e;
            })])));
        const said = answers.slice(0, 3);
        for (const { failed } of said)
        {
            assert.equal(failed, null);
        }
        const [one, two] = answers.slice(3).map(answer=>answer.words);
        assert.deepEqual(one, two, 'each name one word, on both writers');
        const names = openDictionary(memory);
        assert.equal(names.count(), TOTAL);
        for (let n = 0; n < TOTAL; n++)
        {
            assert.equal(names.text(one[nameOf(n)]), nameOf(n));
        }
        const least = Math.min(...said.map(answer=>answer.counts));
        if (least < 50)
        {
            t.skip(`a reader saw the count move ${least} times: it raced nothing`);
        }
    }
    finally
    {
        await Promise.all(workers.map(worker=>worker.terminate()));
    }
});
