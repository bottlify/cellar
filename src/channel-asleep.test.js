/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A channel's request wakes the thread that serves it out of a wait for something else: two
 * threads, one asleep for what the other gives only once it was answered some thousand times.
 */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { SLEEPS_ON_WORD, channelBytes, createChannel, openClient, openServer } from './channel.js';
import { createDoorbell, openDoorbell, serveWhileWaiting } from './bell.js';
import { createRingMemory, openRing, ringBytes } from './ring.js';
import { createMemory } from './memory.js';

const ASKS = 4000;
const SHAPE = { slots: 4, slotBytes: 64 };

/**
 * A worker that asks `ASKS` times over `asks`, then runs `ends` (with `import`ed `channel`, `ring`
 * and `bell`), and says how long each took.
 *
 * @param {Uint8Array} asks @param {string} ends @param {Record<string, unknown>} data
 */
const asker = (asks, ends, data)=>new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { asks, base, ...data } = workerData;
    const of = name=>import(new URL(name + '.js', base).href);
    Promise.all([of('channel'), of('ring'), of('bell')]).then(([channel, ring, bell])=>{
        const client = channel.openClient(asks);
        const took = [];
        for (let n = 0; n < ${ASKS}; n++)
        {
            const from = performance.now();
            client.ask(new Uint8Array([n]));
            took.push(performance.now() - from);
        }
        ${ends}
        parentPort.postMessage(took);
    });`, { eval: true, workerData: { asks, base: import.meta.url, ...data } });

test('asks to a thread asleep for a ring\'s room, for its bell, and for a doorbell, over buffers of'
    + ' one memory made before and after it grew: each wakes it', async()=>{
    const run = await createMemory({ memory: { hot: 32 << 20 }, threads: 4 });
    const at = run.place(ringBytes({ capacity: 256 }));
    const calls = createRingMemory({ capacity: 256, memory: run.memory, at });
    const doorbell = createDoorbell({ memory: run.memory, at: run.place(64) });
    const ring = openRing(calls);
    const bell = openDoorbell(doorbell);
    while (ring.write(new Uint8Array(100)))
    {
        // Filled.
    }
    /** @type {[string, string, () => unknown][]} */
    const waits = [
        ['a ring\'s room', 'ring.openRing(data.calls).drain(()=>{});',
            ()=>ring.writeWaiting(new Uint8Array(100), 30_000)],
        ['a doorbell', 'bell.openDoorbell(data.doorbell).ring();',
            ()=>bell.wait(bell.seen(), 30_000) !== 'timed-out'],
    ];
    for (const [what, ends, wait] of waits)
    {
        const asks = createChannel({ ...SHAPE, memory: run.memory,
            at: run.place(channelBytes(SHAPE)) });
        const server = openServer(asks);
        let answered = 0;
        const unserve = serveWhileWaiting(()=>{
            server.serve(request=>{
                answered++;
                return request;
            }, { timeoutMs: 0 });
        });
        const worker = asker(new Uint8Array(run.memory.buffer, asks.byteOffset, asks.length), ends,
            { calls, doorbell });
        const said = once(worker, 'message');
        // Woken by each ask's look of its own accord, it answers them all inside one wait.
        assert.equal(wait(), true, what);
        assert.equal(answered, ASKS);
        const [took] = await said;
        await worker.terminate();
        const slept = took.filter((/** @type {number} */ ms)=>ms > 0.5).length;
        // A slice each, 1.1 ms, before; now those alone whose thread had no core.
        assert.ok(slept < ASKS / 20, `${what}: ${slept} of ${ASKS} asks waited a slice`);
        assert.equal(Atomics.load(new Int32Array(asks.buffer, asks.byteOffset), SLEEPS_ON_WORD), 0,
            'awake');
        unserve();
        server.close();
    }
    run.close();
});

test('where a thread sleeps is told while a wait serves alone, and no more once its channel is'
    + ' closed or dropped', ()=>{
    const memory = new SharedArrayBuffer(channelBytes(SHAPE) + 64);
    const asks = createChannel({ ...SHAPE, memory, at: 0 });
    const word = new Int32Array(memory);
    const said = ()=>Atomics.load(word, SLEEPS_ON_WORD);
    const bell = openDoorbell(createDoorbell({ memory, at: channelBytes(SHAPE) }));
    const server = openServer(asks);
    /** @type {number[]} */
    const seen = [];
    // Nobody serves in this thread's waits: a wake would serve nobody.
    bell.wait(bell.seen(), 2);
    let unserve = serveWhileWaiting(()=>{
        seen.push(said());
        // A wait inside the turn serves none, and leaves what the outer said.
        seen.length === 1 && bell.wait(bell.seen(), 1);
        seen.push(said());
    });
    bell.wait(bell.seen(), 5);
    unserve();
    const place = channelBytes(SHAPE) / 4 + 1;
    assert.ok(seen.length >= 2 && seen.every(at=>at === place), seen.join());
    assert.equal(said(), 0);
    // One in another memory names no place of this one.
    seen.length = 0;
    unserve = serveWhileWaiting(()=>{
        seen.push(said());
    });
    const other = openDoorbell(createDoorbell());
    other.wait(other.seen(), 3);
    assert.ok(seen.length > 0 && seen.every(at=>at === 0));
    server.close();
    word.fill(7);
    bell.wait(bell.seen(), 3);
    assert.ok(word.subarray(0, channelBytes(SHAPE) / 4).every(one=>one === 7), 'nothing written');
    unserve();
});

test('an ask of a thread that says it sleeps where it does not wait long to wake it', ()=>{
    const asks = createChannel(SHAPE);
    const client = openClient(asks);
    const word = new Int32Array(asks.buffer);
    for (const at of [1000, 1, 2 ** 30])
    {
        // Gone between its word and its sleep, on a word past the buffer, on another's.
        Atomics.store(word, SLEEPS_ON_WORD, at);
        const from = performance.now();
        client.call(new Uint8Array(4)).catch(()=>{});
        assert.ok(performance.now() - from < 20);
    }
    client.close();
});
