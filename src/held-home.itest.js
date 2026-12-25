/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two waits that had no end, over two threads, watched by a third: a page's home that another
 * thread keeps for a run it asked, and a page nobody can give while a giver works on for others.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';

/** What a wait for one page may take in all, once a giver took a step (`RUN_MS`). */
const LIMIT_MS = 5000;

/** The next message of `worker`, or that none came in `ms`. @param {Worker} worker @param {number} ms */
const heard = (worker, ms)=>new Promise((resolve, reject)=>{
    const timer = setTimeout(()=>resolve('silence'), ms);
    worker.once('message', said=>{
        clearTimeout(timer);
        resolve(said);
    });
    worker.once('error', reject);
});
/**
 * `asks` in a thread and `other` in another: what the first said, the second told to stop
 * `heldMs` after it began, or once it had said.
 *
 * @param {string} asks @param {string} other @param {number} heldMs @param {number} most
 */
const both = async(asks, other, heldMs, most)=>{
    const go = new SharedArrayBuffer(4);
    const word = new Int32Array(go);
    const at = new URL('./held-home.worker.fixture.js', import.meta.url);
    const asker = new Worker(at, { workerData: { role: asks, go } });
    const { memory, home } = /** @type {any} */ (await heard(asker, 5000));
    const second = new Worker(at, { workerData: { role: other, go, memory, home } });
    assert.equal(await heard(second, 5000), 'at it');
    const answer = heard(asker, most);
    Atomics.store(word, 0, 1);
    Atomics.notify(word, 0);
    const stop = setTimeout(()=>Atomics.store(word, 0, 2), heldMs);
    const said = await answer;
    clearTimeout(stop);
    await Promise.all([asker.terminate(), second.terminate()]);
    return /** @type {any} */ (said);
};

test('a home kept by another thread for its run: the fault there waits in its turn, on a stack that'
    + ' does not grow, and has its page once the run is let go of', async()=>{
    const got = await both('home', 'holds', 600, LIMIT_MS + 3000);
    assert.notEqual(got, 'silence', 'the fault never came back');
    assert.equal(got.said, 'ok', JSON.stringify(got));
    assert.ok(got.longest < 1000, `one look took ${got.longest} ms`);
    assert.ok(got.deepest < 100, `${got.deepest} calls deep`);
    assert.ok(got.ms < 600 + 1000, `${got.ms} ms`);
});

test(`a page nobody can give, a giver at work for others all the while: refused in ${LIMIT_MS} ms`,
    async()=>{
        const got = await both('page', 'steps', 60_000, LIMIT_MS + 3000);
        assert.notEqual(got, 'silence', `no refusal in ${LIMIT_MS + 3000} ms`);
        assert.match(got.said, /RoomRefused: no page/);
        assert.ok(got.ms >= 900 && got.ms < LIMIT_MS + 500, `${got.ms} ms`);
    });
