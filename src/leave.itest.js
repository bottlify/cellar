/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A worker that outlives a run: it leaves the run's memory and is of the next one's, the two at
 * once for a time, and the memory it left is collected in it and here. One that cannot close
 * says what is open, one that does not answer is said so in time, and either is ended.
 */

import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Worker } from 'node:worker_threads';

import { createLendingMemory, lendingBytes } from './lending.js';
import { createMemory } from './memory.js';
import { createRingMemory, openRing, ringBytes } from './ring.js';
import { test } from './test.fixture.js';

setFlagsFromString('--expose-gc');
const gc = /** @type {() => void} */ (runInNewContext('gc'));
const WORKER = new URL('./leave.worker.fixture.js', import.meta.url);
const MIB = 1 << 20;

/**
 * A run with `worker` in it, a ring to it, and what is asked of it.
 *
 * @param {Worker} worker @param {string} name
 */
const runWith = async(worker, name)=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const placed = run.figures().places;
    const { link, id } = await run.attach(worker, { extra: { name } });
    // The link lies in pages of its own, under its name; none that Cellar placed has none.
    const names = Array.from({ length: run.pages.count },
        (_, k)=>run.pages.holderOf(run.pages.first + k)).filter(({ by })=>by === 'placed')
        .map(held=>held.name ?? 'none');
    assert.ok(names.includes('link') && !names.includes('none'), `${[...new Set(names)]}`);
    const serving = link.serve().catch(()=>{});
    const ask = (/** @type {string} */ what, /** @type {any[]} */ ...args)=>
        link.call('worker', what, args);
    const at = run.place(ringBytes({ capacity: 4096 }));
    const ring = openRing(createRingMemory({ capacity: 4096, memory: run.memory, at }),
        { side: 'writer', identity: run.identity });
    await ask('ring', at);
    return { run, id, ask, serving, placed,
        write: (/** @type {number} */ byte)=>ring.write(Uint8Array.of(byte)),
        close: ()=>{
            ring.close();
            run.give(at);
        } };
};

test('a worker with a link and a ring in each of two runs leaves the old one while the new one'
    + ' starts, and both threads let go of the old memory', async()=>{
    const worker = new Worker(WORKER);
    try
    {
        /** In a call of its own, so that nothing of the old run is held by this one. */
        const both = async()=>{
            const old = await runWith(worker, 'old');
            old.write(1);
            const next = await runWith(worker, 'next');
            next.write(2);
            // Each run's calls and records come to its own.
            assert.deepEqual([await old.ask('extra'), await next.ask('extra')], ['old', 'next']);
            assert.deepEqual([await next.ask('read'), await old.ask('read')], [[2], [1]]);
            const leaving = old.run.leave(worker);
            next.write(3);
            assert.deepEqual(await next.ask('read'), [3], 'the new one goes on meanwhile');
            assert.equal(await leaving, null);
            await old.serving;
            assert.equal(old.run.identities.freed(old.id), true, 'its place free');
            old.close();
            assert.deepEqual(old.run.figures().places, old.placed, 'its ranges given back');
            assert.equal(old.run.figures().workers, 0);
            const held = [new WeakRef(old.run.memory), new WeakRef(old.run.memory.buffer)];
            assert.equal(old.run.close(), 0);
            return { held, next };
        };
        const { held, next } = await both();
        next.write(4);
        assert.deepEqual(await next.ask('read'), [4]);
        assert.deepEqual(await next.ask('collected'), [true, true], 'in the worker');
        for (let turn = 0; turn < 40 && held.some(one=>one.deref() !== undefined); turn++)
        {
            await new Promise(resolve=>setImmediate(resolve));
            gc();
        }
        assert.deepEqual(held.map(one=>one.deref() === undefined), [true, true], 'and here');
        assert.equal(await next.run.leave(worker), null);
        next.close();
        next.run.close();
    }
    finally
    {
        await worker.terminate();
    }
});

test('one after another, and in one run again after it left it', async()=>{
    const worker = new Worker(WORKER);
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    for (let round = 0; round < 20; round++)
    {
        const { link } = await run.attach(worker, { extra: { name: `round ${round}` } });
        const serving = link.serve().catch(()=>{});
        assert.equal(await link.call('worker', 'extra', []), `round ${round}`);
        assert.equal(await run.leave(worker), null);
        await serving;
    }
    assert.equal(worker.listenerCount('exit') + worker.listenerCount('error'), 0);
    await assert.rejects(run.leave(worker), /not attached here/);
    await worker.terminate();
    run.close();
});

test('what a worker did not close is said by name, and it leaves once that is closed', async()=>{
    const worker = new Worker(WORKER);
    const { run, ask, close } = await runWith(worker, 'one');
    const shape = { slots: 8, stash: 65536 };
    const at = run.place(lendingBytes(shape));
    createLendingMemory({ ...shape, memory: run.memory, at });
    await ask('lend', { ...shape, at });
    await ask('keep');
    assert.match(String(await run.leave(worker, { withinMs: 400 })), /an end of a lending/);
    assert.equal(run.figures().workers, 1, 'attached still');
    assert.equal(await run.leave(worker), null);
    run.give(at);
    close();
    await worker.terminate();
    run.close();
});

test('a worker that could not leave closes its part itself, as any thread\'s close: what is open'
    + ' still loses its repair, and is counted', async()=>{
    const worker = new Worker(WORKER);
    const { run, ask, id, close } = await runWith(worker, 'one');
    const shape = { slots: 8, stash: 65536 };
    const at = run.place(lendingBytes(shape));
    createLendingMemory({ ...shape, memory: run.memory, at });
    await ask('lend', { ...shape, at });
    await ask('keep');
    assert.match(String(await run.leave(worker, { withinMs: 400 })), /an end of a lending/);
    const said = new Promise(resolve=>worker.once('message', resolve));
    worker.postMessage('close');
    assert.deepEqual(await said, { dropped: 1 });
    assert.equal(run.identities.freed(id), true);
    await run.end(worker);
    run.give(at);
    close();
    run.close();
});

test('one that does not answer is said so in time, and is ended', async()=>{
    const worker = new Worker(WORKER);
    const { run, ask, id, close } = await runWith(worker, 'one');
    await ask('hang', null);
    const started = performance.now();
    assert.match(String(await run.leave(worker, { withinMs: 200 })), /no answer in 200 ms/);
    assert.ok(performance.now() - started < 5000);
    await run.end(worker);
    assert.equal(run.identities.freed(id), true);
    close();
    run.close();
});

test('one that left after its ask gave up is told so by the next', async()=>{
    const worker = new Worker(WORKER);
    const { run, ask, id, close } = await runWith(worker, 'one');
    await ask('hang', 300);
    assert.match(String(await run.leave(worker, { withinMs: 50 })), /no answer in 50 ms/);
    while (!run.identities.freed(id))
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
    assert.equal(await run.leave(worker, { withinMs: 2000 }), null);
    close();
    await worker.terminate();
    run.close();
});

test('what an ask given up is told late is no answer to the next', async()=>{
    const worker = new Worker(WORKER);
    const { run, ask, close } = await runWith(worker, 'one');
    const shape = { slots: 8, stash: 65536 };
    const at = run.place(lendingBytes(shape));
    createLendingMemory({ ...shape, memory: run.memory, at });
    await ask('lend', { ...shape, at });
    await ask('keep');
    await ask('hang', 300);
    // Its answer, that the lender is open, comes while the second waits, which closes it.
    assert.match(String(await run.leave(worker, { withinMs: 100 })), /no answer in 100 ms/);
    assert.equal(await run.leave(worker, { withinMs: 5000 }), null);
    run.give(at);
    close();
    await worker.terminate();
    run.close();
});

test('one that ends as it is asked is said to have ended', async()=>{
    const worker = new Worker(WORKER);
    const { run, ask, close } = await runWith(worker, 'one');
    await ask('hang', null);
    const leaving = assert.rejects(run.leave(worker), /ended before it left/);
    await worker.terminate();
    await leaving;
    close();
    run.close();
});

test('a worker that left has nothing mended after it, one ended has', async()=>{
    for (const leaves of [true, false])
    {
        const worker = new Worker(WORKER);
        const of = await runWith(worker, 'run');
        /** @type {number[]} */
        const mended = [];
        // As a space of frames has one: a walk of every page of the RAM.
        of.run.identities.onGone(of.run.identity.id, id=>mended.push(id));
        leaves ? assert.equal(await of.run.leave(worker), null) : await of.run.end(worker);
        await of.serving;
        assert.deepEqual(mended, leaves ? [] : [of.id]);
        assert.equal(of.run.identities.freed(of.id), true);
        of.close();
        await worker.terminate();
        of.run.close();
        assert.deepEqual(mended, leaves ? [] : [of.id], 'nor later');
    }
});
