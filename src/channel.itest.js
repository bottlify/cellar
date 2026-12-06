/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The channel's gate: two threads ask and answer tens of thousands of times,
 * each side blocking or not, with as many requests out as the slots hold.
 * Every answer is checked against its request (`channel-gate.fixture.js`),
 * so an answer read before its bytes, or handed to the wrong caller, fails
 * it; a wake-up lost leaves a side asleep and the gate runs out of time.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PerformanceObserver } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { ChannelClosed, createChannel, openClient, openServer } from './channel.js';
import { GATE_SLOT_BYTES, answerTo, requestOf } from './channel-gate.fixture.js';

const COUNT = 30_000;
const WORKER = new URL('./channel.worker.fixture.js', import.meta.url);

/** @param {Worker} worker @returns {Promise<any>} */
const resultOf = worker=>new Promise((resolve, reject)=>{
    worker.once('message', resolve);
    worker.once('error', reject);
});

test('a thread that blocks serves another that asks, blocking and not', { timeout: 40_000 },
    async()=>{
        const memory = createChannel({ slots: 8, slotBytes: GATE_SLOT_BYTES });
        const server = new Worker(WORKER, { workerData: { role: 'server', memory } });
        const served = resultOf(server);
        const client = new Worker(WORKER, { workerData: { role: 'client', memory, seed: 11,
            count: COUNT } });
        const { failures } = await resultOf(client);
        openClient(memory).close();
        assert.deepEqual(failures, []);
        assert.equal((await served).served, COUNT);
        await Promise.all([client.terminate(), server.terminate()]);
    });

test('a thread with an event loop to keep serves on it', { timeout: 40_000 }, async()=>{
    const memory = createChannel({ slots: 4, slotBytes: GATE_SLOT_BYTES });
    const server = openServer(memory);
    const client = new Worker(WORKER, { workerData: { role: 'client', memory, seed: 23,
        count: COUNT } });
    const done = resultOf(client);
    let served = 0;
    const serving = (async()=>{
        try
        {
            for (;;)
            {
                served += await server.serveAsync(answerTo);
            }
        }
        catch (e){
            if (!(e instanceof ChannelClosed))
            {
                throw e;
            }
        }
    })();
    const { failures } = await done;
    server.close();
    await serving;
    assert.deepEqual(failures, []);
    assert.equal(served, COUNT);
    await client.terminate();
});

test('calls of a thread with an event loop, served by one that blocks', { timeout: 40_000 },
    async()=>{
        const memory = createChannel({ slots: 16, slotBytes: GATE_SLOT_BYTES });
        const server = new Worker(WORKER, { workerData: { role: 'server', memory } });
        const served = resultOf(server);
        // The gate keeps up to 100 calls in its batch: a host that wants that
        // many copied while the slots are out says so; the default is one ring.
        const client = openClient(memory, { unsentLimit: 100 * GATE_SLOT_BYTES });
        /** @type {string[]} */
        const failures = [];
        /** @type {Promise<void>[]} */
        const calls = [];
        for (let n = 0; n < COUNT; n++)
        {
            const request = requestOf(5, n);
            const expected = answerTo(request);
            calls.push(client.call(request, { read: answer=>answer.every((value,
                at)=>value === expected[at])
            && answer.length === expected.length }).then(right=>{
                if (!right)
                {
                    failures.push(`request ${n}: answered another`);
                }
            }));
            if (calls.length >= 100)
            {
                await Promise.all(calls.splice(0));
            }
        }
        await Promise.all(calls);
        client.close();
        assert.deepEqual(failures, []);
        assert.equal((await served).served, COUNT);
        await server.terminate();
    });

/**
 * Asks `count` times of a server whose handler takes `holdMs`: the
 * collections on the asking thread meanwhile.
 *
 * @param {number} count @param {number} holdMs
 */
async function collectionsOf(count, holdMs){
    const memory = createChannel({ slots: 4, slotBytes: 16 });
    const server = new Worker(WORKER, { workerData: { role: 'server', memory, holdMs } });
    const served = resultOf(server);
    const client = openClient(memory);
    const request = new Uint8Array([1, 0, 0, 0, 2, 0, 0, 0]);
    const options = { read: (/** @type {Uint8Array} */ answer)=>answer[0] };
    for (let n = 0; n < 2000; n++)
    {
        client.ask(request, options);
    }
    let collections = 0;
    const observer = new PerformanceObserver(list=>{
        collections += list.getEntries().length;
    });
    observer.observe({ entryTypes: ['gc'] });
    let sum = 0;
    for (let n = 0; n < count; n++)
    {
        sum += client.ask(request, options);
    }
    await new Promise(resolve=>setTimeout(resolve, 50));
    observer.disconnect();
    client.close();
    await served;
    await server.terminate();
    assert.equal(sum, count * 2, 'every answer');
    return collections;
}

// Each look at the clock while an ask waited was a number made on the heap:
// ~75 bytes an ask, a collection every few thousand asks. Two tests, one a
// way an ask waits: one test of both took 8 s here.
test('an ask answered at once makes no garbage: it mostly spins, and a call by the channel'
    + ' collects nothing on the asking thread', { timeout: 40_000 }, async()=>{
    const quick = await collectionsOf(200_000, 0);
    assert.ok(quick <= 2, `${quick} collections in 200 000 asks answered at once`);
});

test('an ask answered after its handler worked makes no garbage: it spins to its end and sleeps,'
    + ' and a call by the channel collects nothing on the asking thread', { timeout: 40_000 },
async()=>{
    const worked = await collectionsOf(50_000, 0.1);
    assert.ok(worked <= 2, `${worked} collections in 50 000 asks answered after 0.1 ms`);
});

test('a call that waits for room is sent before every request made after'
    + ' it, a blocking ask included', { timeout: 40_000 }, async()=>{
    const memory = createChannel({ slots: 2, slotBytes: 8 });
    // A server slow enough that the channel is full: it answers each request
    // with the order it came in.
    const server = new Worker(`
        const { workerData } = require('node:worker_threads');
        import(workerData.url).then(({ openServer, ChannelClosed })=>{
            const server = openServer(workerData.memory);
            let n = 0;
            try
            {
                for (;;)
                {
                    server.serve(request=>{
                        const until = performance.now() + 2;
                        while (performance.now() < until) {}
                        return [request[0], n++];
                    });
                }
            }
            catch (e) { if (!(e instanceof ChannelClosed)) throw e; }
        });`, { eval: true,
        workerData: { memory, url: new URL('./channel.js', import.meta.url).href } });
    const client = openClient(memory);
    try
    {
        const read = (/** @type {Uint8Array} */ answer)=>[answer[0], answer[1]];
        const calls = Array.from({ length: 6 }, (_, tag)=>client.call([tag], { read }));
        const asked = client.ask([6], { read });
        assert.deepEqual(asked, [6, 6], 'the ask went after the six calls before it');
        assert.deepEqual(await Promise.all(calls), Array.from({ length: 6 }, (_, tag)=>[tag, tag]));
    }
    finally
    {
        client.close();
        await server.terminate();
    }
});
