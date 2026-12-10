/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run and its workers with no message of the host's own between them: the
 * run attaches two workers, each joins, and they talk over the link `attach`
 * placed and a ring a worker placed; one is terminated and is said gone by its
 * end alone, its places back; the other is ended by `end`. The host's own
 * messages sent around the one `attach` posts arrive, both ways, in order and
 * without it. A worker that joined attaches one of its own. A worker no run
 * attached, and one that ends before it joins, are
 * refused by name.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { createMemory } from './memory.js';
import { openRing, ringMemoryAt } from './ring.js';

const WORKER = new URL('./memory.worker.fixture.js', import.meta.url);

/**
 * Waits for `done()`, 10 s at most, then fails saying `what`.
 *
 * @param {() => boolean} done @param {string} what
 */
const until = async(done, what)=>{
    const end = performance.now() + 10_000;
    while (!done())
    {
        if (performance.now() > end)
        {
            throw new Error(`${what}: not in 10 s`);
        }
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
};

/** A worker, and every message it posted. @param {object} [data] */
const started = data=>{
    const worker = new Worker(WORKER, { workerData: data });
    /** @type {any[]} */
    const said = [];
    worker.on('message', message=>said.push(message));
    return { worker, said };
};

test('a port moved with attach (transfer) reaches the worker in its one message', async()=>{
    const run = await createMemory({ memory: { hot: 16 * 2 ** 20 }, threads: 4 });
    const one = started();
    const { port1, port2 } = new MessageChannel();
    const { link } = await run.attach(one.worker, { extra: { name: 'one', port: port2 },
        transfer: [port2] });
    const serving = link.serve();
    const heard = new Promise(resolve=>/** @type {any} */ (port1).once('message', resolve));
    assert.equal(await link.call('worker', 'portSend', ['through the port']), true);
    assert.equal(await heard, 'through the port');
    port1.close();
    await run.end(one.worker);
    await serving.catch(()=>{});
    run.close();
});

test('a range placed past the memory this thread saw, after a worker grew it, takes a view at once',
    async()=>{
        const run = await createMemory({ memory: { hot: 64 * 2 ** 20 }, threads: 4 });
        const one = started();
        const { link } = await run.attach(one.worker);
        const serving = link.serve();
        const seen = run.memory.buffer.byteLength;
        // The worker grows the memory to a run of 32 MiB and gives it back.
        const far = await link.call('worker', 'grow', [32 * 2 ** 20]);
        assert.ok(far + 32 * 2 ** 20 > seen, 'past what this thread saw');
        const at = run.place(32 * 2 ** 20);
        assert.equal(at, far, 'the same pages placed here');
        const view = new Int32Array(run.memory.buffer, at, 8 * 2 ** 20);
        assert.ok(view.every(word=>word === 0));
        run.give(at);
        await run.end(one.worker);
        await serving.catch(()=>{});
        run.close();
    });

test('two workers attached talk over the memory alone; one terminated is gone by its end, its'
    + ' places back; the host\'s own messages pass in order around attach', async()=>{
    const run = await createMemory({ memory: { hot: 32 * 2 ** 20 }, threads: 8 });
    const before = run.figures();
    const handlers = { run: { twice: (/** @type {number} */ value)=>2 * value } };
    const one = started();
    const two = started();
    one.worker.postMessage('run before');
    const [first, second] = await Promise.all([
        run.attach(one.worker, { extra: { name: 'one' }, handlers }),
        run.attach(two.worker, { extra: { name: 'two' }, handlers }),
    ]);
    one.worker.postMessage('run after');
    await assert.rejects(run.attach(one.worker), /attached already/);
    const serving = [first.link.serve(), second.link.serve()];
    assert.notEqual(first.id, second.id);
    assert.deepEqual(await first.link.call('worker', 'extra', []), { name: 'one' });
    assert.deepEqual(await second.link.call('worker', 'extra', []), { name: 'two' });
    // A call each way, at depth: the worker asks the run back before it answers.
    assert.equal(await first.link.call('worker', 'askBack', [20]), 41);
    // A ring the worker placed, read here from its place alone.
    for (const [side, link] of /** @type {const} */ ([[1, first.link], [2, second.link]]))
    {
        const at = await link.call('worker', 'ring', [3]);
        const ring = openRing(ringMemoryAt(run.memory, at));
        /** @type {number[][]} */
        const read = [];
        ring.drain(bytes=>{
            read.push([...bytes]);
        });
        assert.equal(read.length, 3, `worker ${side}'s ring`);
    }
    const busy = run.figures();
    assert.equal(busy.workers, 2);
    assert.equal(busy.identities.live, 3);
    assert.ok(busy.places.small.used > before.places.small.used);
    // Terminated: nobody says it gone but its end.
    await two.worker.terminate();
    await until(()=>run.figures().workers === 1, 'the terminated worker said gone');
    await assert.rejects(second.link.call('worker', 'extra', []), /closed/);
    one.worker.postMessage('report');
    await until(()=>one.said.some(message=>message?.seen !== undefined), 'the report');
    assert.deepEqual(one.said.find(message=>message?.seen !== undefined).seen,
        ['run before', 'run after', 'report']);
    assert.deepEqual(one.said.slice(0, 2), ['worker before', 'worker after']);
    assert.equal(two.said.at(-1), 'worker after', 'nothing failed in the worker terminated');
    await run.end(one.worker);
    await Promise.allSettled(serving);
    const after = run.figures();
    assert.equal(after.workers, 0);
    assert.equal(after.identities.live, 1);
    assert.equal(after.identities.fencedEver - before.identities.fencedEver, 2);
    assert.equal(after.places.small.used, before.places.small.used, 'every range back');
    assert.equal(after.pages.free, before.pages.free);
    run.close();
});

test('a worker that joined attaches a worker of its own, and the two talk over that link',
    async()=>{
        const run = await createMemory({ memory: { hot: 32 * 2 ** 20 }, threads: 8 });
        const before = run.figures();
        const one = started();
        const { link } = await run.attach(one.worker, { extra: { name: 'one' } });
        const serving = link.serve();
        try
        {
            assert.deepEqual(await link.call('worker', 'child', []),
                { extra: { name: 'child' }, asked: 11 });
        }
        finally
        {
            await run.end(one.worker);
            await serving.catch(()=>{});
        }
        const after = run.figures();
        assert.equal(after.identities.live, 1, 'the child said gone with its parent');
        assert.equal(after.places.small.used, before.places.small.used, 'every range back');
        run.close();
    });

test('a worker no run attached says what it waited for; one that ends first is refused',
    async()=>{
        const alone = started({ timeoutMs: 200 });
        await until(()=>alone.said.some(message=>message?.failed !== undefined), 'the refusal');
        assert.match(alone.said.find(message=>message?.failed !== undefined).failed,
            /joined\(\) waited 200 ms for the message the run's attach\(worker\) posts/);
        await alone.worker.terminate();
        const run = await createMemory({ memory: { hot: 8 * 2 ** 20 }, threads: 4 });
        const before = run.figures();
        const throws = started({ role: 'throws' });
        await assert.rejects(run.attach(throws.worker), /ended before it joined: a worker that/);
        const after = run.figures();
        assert.equal(after.identities.live, 1);
        assert.equal(after.places.small.used, before.places.small.used);
        run.close();
    });

test('a worker whose link fails to open after its memory did gives its place back at once',
    async()=>{
        const run = await createMemory({ memory: { hot: 8 * 2 ** 20 }, threads: 4 });
        const before = run.figures().identities.live;
        const bad = started({ role: 'badLink' });
        const attaching = run.attach(bad.worker, { timeoutMs: 5000 });
        await until(()=>bad.said.some(message=>message?.failed !== undefined), 'its failure');
        assert.match(bad.said.find(message=>message?.failed !== undefined).failed,
            /unsentLimit -1/);
        // Its place parted by the worker itself, while the run still waits.
        await until(()=>run.figures().identities.live === before, 'its place given back');
        await bad.worker.terminate();
        await assert.rejects(attaching, /ended before it joined/);
        assert.equal(run.figures().identities.live, before);
        run.close();
    });
