/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The words' gates, the guest's sequences in wasm (`words-guest.fixture.js`)
 * racing JS host code on threads of their own (`words.worker.fixture.js`):
 *
 * - the lock under contention, two takers in wasm and two in JS: a plain
 *   increment inside it never lost; and a sleeper woken by a guest's release;
 * - the read-modify-writes racing: each thread's own bit as only it made it,
 *   a count by compare-exchange loops, tickets by `xchg` summing to the last.
 *
 * A gate cannot pass on threads that never met: the lock's must have made the
 * guests call the host for a held lock and to wake a sleeper.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { LOCK_SLEEPERS, openWords } from './words.js';
import { guestOf } from './words-guest.fixture.js';

const WORKER = new URL('./words.worker.fixture.js', import.meta.url);

/** A word the `count` threads of one gate meet at before they begin. @param {number} count */
const meeting = count=>{
    const meet = new SharedArrayBuffer(8);
    new Int32Array(meet)[1] = count;
    return meet;
};

/** @type {Worker[]} */
const started = [];
/** One thread of a gate, its answer. @param {any} workerData @returns {Promise<any>} */
const run = workerData=>{
    const worker = new Worker(WORKER, { workerData });
    started.push(worker);
    return Promise.race([once(worker, 'message').then(([answer])=>answer),
        once(worker, 'error').then(([e])=>{
            throw e;
        })]);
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

const sharedMemory = ()=>new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true });

test('the lock: guest and host takers exclude each other under contention', ending(async()=>{
    const ROUNDS = 50_000;
    const memory = sharedMemory();
    const place = { memory, at: 64, count: 2 };
    const meet = meeting(4);
    const calls = await Promise.all([0, 1, 2, 3].map(n=>run({ role: 'lock', words: place,
        rounds: ROUNDS, guest: n % 2 === 0, meet })));
    const words = openWords(place);
    assert.equal(words.load(1), 4 * ROUNDS, 'no increment inside the lock lost');
    assert.equal(words.load(0), 0, 'free at the end');
    assert.ok(calls[0].contended + calls[2].contended > 0,
        'the guests met the lock held and called the host');
    assert.ok(calls[0].wakeOne + calls[2].wakeOne > 0,
        'the guests gave the lock back to sleepers and called the host to wake one');
}));

test('a host asleep on the lock is woken by a guest\'s release through its trap',
    ending(async()=>{
        const memory = sharedMemory();
        const place = { memory, at: 0, count: 2 };
        const words = openWords(place);
        const lock = words.lock(0);
        let woken = 0;
        const guest = guestOf(memory, { wakeOne: ()=>{
            woken++;
            lock.wakeOne();
        } });
        guest.take(lock.byte);
        const taker = run({ role: 'lock', words: place, rounds: 1, guest: false });
        while (lock.state() !== LOCK_SLEEPERS || words.view[2] === 0)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        guest.release(lock.byte);
        await taker;
        assert.equal(woken, 1, 'the guest found a sleeper and called the host once');
        assert.equal(words.load(1), 1, 'the sleeper took the lock and went on');
    }));

test('the words\' read-modify-writes racing on four threads answer what a sequential model does',
    ending(async()=>{
        const ROUNDS = 100_000;
        const memory = sharedMemory();
        const place = { memory, at: 256, count: 3 };
        const meet = meeting(4);
        const answers = await Promise.all([0, 1, 2, 3].map(bit=>run({ role: 'bits', words: place,
            rounds: ROUNDS, guest: bit % 2 === 0, bit, meet })));
        const words = openWords(place);
        assert.deepEqual(answers.map(({ wrong })=>wrong), [0, 0, 0, 0],
            'each thread\'s bit as it alone made it, in every word `or` and `and` answered');
        assert.equal(words.load(0), 0);
        assert.equal(words.load(1), 4 * ROUNDS, 'no compare-exchange count lost');
        assert.equal(answers.reduce((sum, { tickets })=>sum + tickets, 0) + words.load(2), 0,
            'every value an xchg stored answered by exactly one xchg after it');
    }));
