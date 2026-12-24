/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The words' gates, the guest's sequences in wasm (`words-guest.fixture.js`)
 * racing JS host code on threads of their own (`words.worker.fixture.js`):
 *
 * - a ring of many writers, two in wasm and two in JS, one reader: every
 *   record read exactly once, whole and in reservation order, and no wait of
 *   the reader ended by its deadline with a record ready (a wake lost);
 * - the lock under contention, two takers in wasm and two in JS: a plain
 *   increment inside it never lost; and a sleeper woken by a guest's release;
 * - the read-modify-writes racing: each thread's own bit as only it made it,
 *   a count by compare-exchange loops, tickets by `xchg` summing to the last.
 *
 * A gate cannot pass on threads that never met: the ring's must have made the
 * reader sleep and the guests call the host for room and to wake it, and the
 * lock's must have made the guests call the host for a held lock.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createRingMemory } from './ring.js';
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

test('a ring of many writers, guest and host, loses, tears and reorders no record, and no wake',
    ending(async()=>{
        const COUNT = 20_000;
        const WRITERS = 4;
        const memory = sharedMemory();
        // Small, so writers wait for room often and the guests call the host for it.
        const ring = createRingMemory({ mode: 'writers', capacity: 2048, memory, at: 0 });
        const meet = meeting(WRITERS + 1);
        const reader = run({ role: 'reader', ring, writers: WRITERS, most: COUNT * WRITERS,
            timeoutMs: 500, meet });
        const writers = Array.from({ length: WRITERS }, (_, id)=>run({ role: 'writer', memory,
            ring, id, guest: id % 2 === 0, count: COUNT, pauseEvery: id < 2 ? 0 : 400, meet }));
        // The reader first: one that ended at a record wrong leaves writers waiting
        // for room, which the test's end stops.
        const got = await reader;
        assert.equal(got.read, COUNT * WRITERS, 'every record read');
        assert.equal(got.torn, 0, 'no record torn');
        assert.equal(got.disordered, 0, 'each writer\'s records once and in its order');
        assert.deepEqual(got.perWriter, Array(WRITERS).fill(COUNT));
        assert.equal(got.lostWakes, 0, 'no wait ended by its deadline with a record ready');
        assert.ok(got.waits > 20, `the reader slept and was woken (${got.waits} waits)`);
        const wrote = await Promise.all(writers);
        const guests = wrote.filter((_, id)=>id % 2 === 0);
        assert.ok(guests.some(({ traps })=>traps.room > 0), 'a guest called the host for room');
        assert.ok(guests.some(({ traps })=>traps.wakeReader > 0),
            'a guest called the host to wake the reader');
    }));

test('the lock: guest and host takers exclude each other under contention', ending(async()=>{
    const ROUNDS = 50_000;
    // Raced again until the guests met the lock held and gave it back to a
    // sleeper: on a machine whose other work takes its cores, four threads of a
    // few milliseconds each can run apart, and a race that never met proves
    // nothing. Every race must lose no increment.
    let contended = 0;
    let woken = 0;
    let races = 0;
    for (; races < 20 && (contended === 0 || woken === 0); races++)
    {
        const memory = sharedMemory();
        const place = { memory, at: 64, count: 2 };
        const meet = meeting(4);
        const calls = await Promise.all([0, 1, 2, 3].map(n=>run({ role: 'lock', words: place,
            rounds: ROUNDS, guest: n % 2 === 0, meet })));
        const words = openWords(place);
        assert.equal(words.load(1), 4 * ROUNDS,
            `race ${races}: no increment inside the lock lost`);
        assert.equal(words.load(0), 0, `race ${races}: free at the end`);
        contended += calls[0].contended + calls[2].contended;
        woken += calls[0].wakeOne + calls[2].wakeOne;
        await Promise.all(started.splice(0).map(worker=>worker.terminate()));
    }
    assert.ok(contended > 0, `the guests met the lock held and called the host (${races} races)`);
    assert.ok(woken > 0, `the guests gave the lock back to sleepers and called the host to wake`
        + ` one (${races} races)`);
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
        // Its mark set, it sleeps or is about to: a release before its sleep makes
        // the sleep find the word moved, after it wakes it.
        while (lock.state() !== LOCK_SLEEPERS)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        await new Promise(resolve=>setTimeout(resolve, 20));
        guest.release(lock.byte);
        await taker;
        assert.equal(woken, 1, 'the guest found a sleeper and called the host once');
        assert.equal(words.load(1), 1, 'the sleeper took the lock and went on');
    }));

test('a take timed out as the holder releases answers what its last exchange did, host or guest',
    ending(async()=>{
        for (const taker of ['host', 'guest'])
        {
            const memory = sharedMemory();
            const place = { memory, at: 0, count: 2 };
            const lock = openWords(place).lock(0);
            const signal = new Int32Array(new SharedArrayBuffer(8));
            const holder = run({ role: 'hold', words: place, signal: signal.buffer });
            while (Atomics.load(signal, 0) !== 1)
            {
                await new Promise(resolve=>setTimeout(resolve, 1));
            }
            // The take's second reading of the clock is its wait's: there the holder
            // on its thread gives the lock back, and the clock answers past the
            // deadline - the wait times out, and the release lies between its end
            // and the take's last exchange, every time.
            let reads = 0;
            const now = performance.now.bind(performance);
            Object.defineProperty(performance, 'now', { configurable: true, value: ()=>{
                if (++reads === 2)
                {
                    Atomics.store(signal, 1, 1);
                    Atomics.notify(signal, 1);
                    // The holder's notify of its first word may come only now: looked at again.
                    while (Atomics.load(signal, 0) === 1)
                    {
                        Atomics.wait(signal, 0, 1);
                    }
                }
                return reads < 2 ? now() : now() + 1e6;
            } });
            let taken = false;
            try
            {
                if (taker === 'host')
                {
                    taken = lock.take(10);
                }
                else
                {
                    guestOf(memory, { contended: ()=>{
                        taken = lock.contended(10);
                    }, wakeOne: ()=>lock.wakeOne() }).take(lock.byte);
                }
            }
            finally
            {
                // @ts-expect-error - the prototype's own clock back
                delete performance.now;
            }
            await holder;
            assert.ok(reads >= 2, `${taker}: the take waited and read the clock in its wait`);
            assert.equal(taken, true, `${taker}: the last exchange found it free, and took it`);
            assert.equal(lock.state(), LOCK_SLEEPERS, `${taker}: held, in state 2`);
            lock.release();
            assert.equal(lock.tryTake(), true, `${taker}: free once given back`);
            lock.release();
        }
    }));

test('the words\' read-modify-writes racing on four threads answer what a sequential model does',
    ending(async()=>{
        const ROUNDS = 100_000;
        const memory = sharedMemory();
        const place = { memory, at: 256, count: 4 };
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
        const adds = 4 * ROUNDS;
        assert.equal(words.load(3), adds, 'no add lost');
        assert.equal(answers.reduce((sum, { added })=>sum + added, 0), adds * (adds - 1) / 2,
            'each add answered a count no other add answered: 0 to the last');
    }));
