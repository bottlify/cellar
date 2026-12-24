/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Claims across threads (`Reader.claim`): workers reading the cache through a
 * remote keeper over channels, each with a reader of its own identity, miss
 * the same names at once. Exactly one claims a name and the others are told
 * it is being made, wait for its body and read it; a claimer that gives up or
 * whose thread is terminated and said gone lets a waiter claim it at once;
 * and a seeded program of claims, puts, give-ups and deaths over many workers
 * never puts a name twice nor leaves a waiter waiting past a lifted claim.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { agrees } from './body-counts.fixture.js';
import { openTestKeeper } from './cache.fixture.js';
import { createChannel } from './channel.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { createReader } from './reader.js';
import { answerKeeper, serveKeeperChannel } from './remote.js';

const KIB = 1024;
const COUNT = 16;

/**
 * A keeper on this thread, a table of identities, and workers over channels to it.
 * `keeperKnows`: the keeper given the table, so it refuses a grant to an identity gone.
 */
const gateOf = async({ keeperKnows = false } = {})=>{
    const table = new SharedArrayBuffer(identitiesBytes({ count: COUNT }));
    const identities = openIdentities({ memory: table, at: 0, count: COUNT, boundMs: 50 });
    const keeper = await openTestKeeper({ budget: 4096 * KIB, segmentBytes: 256 * KIB,
        coldAfterMs: 1e9, disk: null, readers: { places: COUNT, slots: 8 },
        identities: keeperKnows ? identities : undefined });
    // A reader of an identity here: its repair is what a gone said here runs.
    const identity = identities.join();
    const reader = createReader({ shared: keeper.shared, keeper: keeper.calls, identity });
    const control = new SharedArrayBuffer(16);
    const words = new Int32Array(control);
    const answer = answerKeeper({ keeper });
    /** @type {{ close: () => void }[]} */
    const servings = [];
    /** @type {Worker[]} */
    const workers = [];
    /** A worker; its channel served from the first, or once `serve()` is called. */
    const workerOf = async({ served = true } = {})=>{
        const channel = createChannel({ slots: 4, slotBytes: 256 });
        const serve = ()=>{
            const serving = serveKeeperChannel(channel, answer);
            servings.push(serving);
            return serving;
        };
        if (served)
        {
            serve();
        }
        const worker = new Worker(new URL('./claim.worker.fixture.js', import.meta.url),
            { workerData: { channel, shared: keeper.shared, table, count: COUNT, control } });
        workers.push(worker);
        /** @type {any[]} */
        const heard = [];
        /** @type {((message: any) => void) | null} */
        let waiting = null;
        /** @type {unknown} */
        let failed = null;
        worker.on('message', message=>{
            heard.push(message);
            waiting?.(undefined);
        });
        worker.on('error', e=>{
            failed = e;
            waiting?.(undefined);
        });
        const next = async()=>{
            while (heard.length === 0)
            {
                assert.equal(failed, null);
                await new Promise(resolve=>{
                    waiting = resolve;
                });
                waiting = null;
            }
            const message = heard.shift();
            assert.equal(message.error, undefined);
            return message;
        };
        const { id } = await next();
        return {
            id, worker, next, serve,
            /** @param {string} op @param {any} [data] */
            send: (op, data = {})=>worker.postMessage({ op, ...data }),
            /** @param {string} op @param {any} [data] */
            run: async(op, data = {})=>{
                worker.postMessage({ op, ...data });
                return (await next()).said;
            },
        };
    };
    /** The barrier closed again, no worker at it. */
    const closeBarrier = ()=>{
        Atomics.store(words, 0, 0);
        Atomics.store(words, 1, 0);
    };
    /** Workers waiting at the barrier: `n` of them there. @param {number} n */
    const atBarrier = async n=>{
        while (Atomics.load(words, 1) < n)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
    };
    const start = ()=>{
        Atomics.store(words, 0, 1);
        Atomics.notify(words, 0);
    };
    const end = async()=>{
        await Promise.all(workers.map(worker=>worker.terminate()));
        servings.forEach(serving=>serving.close());
    };
    return { keeper, identities, reader, workerOf, closeBarrier, atBarrier, start, end };
};

test('two workers miss one name at once: exactly one claims it, the other is told it is being'
    + ' made, waits and reads the body the first put', async()=>{
    const gate = await gateOf();
    try
    {
        for (let round = 0; round < 6; round++)
        {
            const workers = [await gate.workerOf(), await gate.workerOf()];
            const name = `race/${round}`;
            gate.closeBarrier();
            workers.forEach(one=>one.send('claim', { name, barrier: true }));
            await gate.atBarrier(2);
            gate.start();
            const answers = await Promise.all(workers.map(async one=>(await one.next()).said.got));
            assert.deepEqual([...answers].sort(), ['claimed', 'making'], `round ${round}`);
            const claimer = workers[answers.indexOf('claimed')];
            const waiter = workers[answers.indexOf('making')];
            waiter.send('claim', { name, timeoutMs: 10_000 });
            // The waiter asleep on the commit word before the put.
            await new Promise(resolve=>setTimeout(resolve, 20));
            assert.deepEqual(await claimer.run('put', { name, n: round, length: 3000 }),
                { put: true });
            const waited = (await waiter.next()).said;
            assert.equal(waited.got, 'hot');
            assert.ok(waited.ms < 5000, `woken by the commit: ${waited.ms} ms`);
            assert.deepEqual(await waiter.run('read', { name, n: round }), { right: true });
            assert.equal(gate.keeper.figures().claiming, 0);
            assert.equal(gate.keeper.figures().replaced, 0, 'the body placed in the claim\'s'
                + ' record, its claimer\'s identity carried with the reserve');
        }
    }
    finally
    {
        await gate.end();
    }
});

test('a claimer that gives up, or whose claim the keeper takes back, wakes the worker waiting'
    + ' on the name, which claims it', async()=>{
    const gate = await gateOf();
    try
    {
        const claimer = await gate.workerOf();
        const waiter = await gate.workerOf();
        assert.equal((await claimer.run('claim', { name: 'up/1' })).got, 'claimed');
        waiter.send('claim', { name: 'up/1', timeoutMs: 10_000 });
        await new Promise(resolve=>setTimeout(resolve, 50));
        // Claimed only after the give-up was asked for, whenever the waiter's claim
        // began: an overloaded machine may start it late, so how long it waited is no
        // measure of it (the threads' shared clock agrees to a millisecond).
        const givingUp = performance.timeOrigin + performance.now();
        await claimer.run('abandon', { name: 'up/1' });
        const waited = (await waiter.next()).said;
        assert.equal(waited.got, 'claimed');
        assert.ok(waited.at >= givingUp - 1, `claimed ${givingUp - waited.at} ms before the`
            + ' give-up was asked for');
        assert.ok(waited.ms < 5000, `woken by the give-up: ${waited.ms} ms`);
        assert.deepEqual(await waiter.run('put', { name: 'up/1', n: 1, length: 100 }),
            { put: true });
        assert.equal((await claimer.run('claim', { name: 'up/1' })).got, 'hot');
        // Taken back by the keeper - its owner's prefix released - wakes it the same.
        assert.equal(gate.reader.claim('owned/2/a'), 'claimed');
        waiter.send('claim', { name: 'owned/2/a', timeoutMs: 10_000 });
        await new Promise(resolve=>setTimeout(resolve, 50));
        gate.keeper.release('owned/2/');
        const again = (await waiter.next()).said;
        assert.equal(again.got, 'claimed');
        assert.ok(again.ms < 5000, `woken by the release: ${again.ms} ms`);
    }
    finally
    {
        await gate.end();
    }
});

test('a claimer terminated mid-claim and said gone: the repair lifts its claim, and the worker'
    + ' waiting on the name wakes and claims it', async()=>{
    const gate = await gateOf();
    try
    {
        const claimer = await gate.workerOf();
        const waiter = await gate.workerOf();
        assert.equal((await claimer.run('claim', { name: 'dead/1' })).got, 'claimed');
        assert.deepEqual(await claimer.run('hang'), { hanging: true });
        waiter.send('claim', { name: 'dead/1', timeoutMs: 10_000 });
        await new Promise(resolve=>setTimeout(resolve, 50));
        await claimer.worker.terminate();
        assert.equal(gate.keeper.figures().claiming, 1, 'held by a thread not said gone yet');
        const said = performance.now();
        gate.identities.gone(claimer.id);
        const waited = (await waiter.next()).said;
        assert.equal(waited.got, 'claimed');
        assert.ok(performance.now() - said < 3000, 'woken by the repair');
        assert.equal(gate.keeper.figures().takenBackGone, 1);
        assert.deepEqual(await waiter.run('put', { name: 'dead/1', n: 1, length: 100 }),
            { put: true });
    }
    finally
    {
        await gate.end();
    }
});

test('a seeded program of claims, puts, give-ups and deaths over many workers: no name put'
    + ' twice, no waiter left waiting past a lifted claim, every body read is its name\'s',
async()=>{
    let deaths = 0;
    let waits = 0;
    for (const seed of [1, 2, 3])
    {
        const gate = await gateOf();
        try
        {
            const names = 24;
            const puts = new SharedArrayBuffer(names * 4);
            const workers = [];
            for (let w = 0; w < 6; w++)
            {
                workers.push(await gate.workerOf());
            }
            const outcomes = await Promise.all(workers.map(async(one, w)=>{
                one.send('random', { seed: seed * 101 + w, names, steps: 400, mortal: w < 2,
                    puts });
                const message = await one.next();
                if (message.dying !== undefined)
                {
                    await one.worker.terminate();
                    gate.identities.gone(one.id);
                    deaths++;
                    return message.dying.seen;
                }
                return message.said.seen;
            }));
            const counted = [...new Int32Array(puts)];
            assert.ok(counted.every(times=>times <= 1), `seed ${seed}: a name put twice:`
                + ` ${counted}`);
            for (const seen of outcomes)
            {
                assert.equal(seen.timedOut, 0, `seed ${seed}: a claim waited out its time`
                    + ` ${JSON.stringify(outcomes)}`);
                assert.equal(seen.wrong, 0, `seed ${seed}: a body not its name's`);
                assert.equal(seen.refused, 0, `seed ${seed}: a put refused`);
            }
            waits += outcomes.reduce((sum, seen)=>sum + seen.making, 0);
            assert.equal(gate.keeper.figures().claiming, 0, `seed ${seed}: a claim left held`);
            for (let n = 0; n < names; n++)
            {
                assert.equal(gate.reader.look(`r/${n}`), 'hot', `seed ${seed}: r/${n} made`);
            }
            assert.ok(outcomes.reduce((sum, seen)=>sum + seen.claimed, 0) >= names);
        }
        finally
        {
            await gate.end();
        }
    }
    // The program met what it is for: names being made as looked up, and claimers dying.
    assert.ok(waits > 0 && deaths > 0, `${waits} lookups told a name is being made, ${deaths}`
        + ' claimers died');
});

test('a claim or a reserve whose worker was terminated and said gone before the keeper granted'
    + ' it is taken back at the grant: the keeper knows the identities', async()=>{
    const gate = await gateOf({ keeperKnows: true });
    try
    {
        for (const [op, name] of [['claim', 'late/1'], ['put', 'late/2']])
        {
            const late = await gate.workerOf({ served: false });
            late.send(op, { name, n: 1, length: 100 });
            // The request in the channel, nobody answering it yet.
            await new Promise(resolve=>setTimeout(resolve, 100));
            await late.worker.terminate();
            gate.identities.gone(late.id);
            /** The requests the keeper answered, granted or not. */
            const asked = ()=>{
                const { claims, claimsRefused, reserved, refusedRoom } = gate.keeper.figures();
                return claims + claimsRefused + reserved + refusedRoom;
            };
            const before = asked();
            const taken = gate.keeper.figures().takenBackGone;
            const serving = late.serve();
            for (const until = performance.now() + 5000; asked() === before
                && performance.now() < until;)
            {
                await new Promise(resolve=>setTimeout(resolve, 5));
            }
            serving.close();
            assert.notEqual(asked(), before, `${op}: answered once served`);
            assert.equal(gate.keeper.figures().takenBackGone, taken + 1, `${op}: taken back`);
            assert.equal(gate.keeper.figures().claiming, 0, op);
            assert.equal(gate.reader.claim(name), 'claimed', `${op}: no grant left to the dead`);
            assert.equal(gate.reader.put(name, Uint8Array.of(1, 2, 3)), true);
        }
    }
    finally
    {
        await gate.end();
    }
});

test('the keeper\'s counts of bodies hold after workers wrote, gave up and dropped the same names'
    + ' at once, and after two of them died holding some', async()=>{
    const gate = await gateOf();
    const { keeper } = gate;
    try
    {
        ['a/', 'b/'].forEach(prefix=>keeper.countUnder(prefix));
        const workers = await Promise.all([1, 2, 3, 4].map(()=>gate.workerOf()));
        const counted = { 'a/': 'a', 'b/': 'b' };
        for (let round = 0; round < 6; round++)
        {
            await Promise.all(workers.map((worker, n)=>worker.run('churn',
                { seed: 100 * round + n + 1, names: 12, steps: 300 })));
            // No thread writes now: what is counted is what lies there.
            const { hot } = agrees(keeper, counted, `round ${round}`);
            assert.ok(hot > 0);
        }
        const dying = workers.slice(0, 2);
        dying.forEach((worker, n)=>worker.send('churn', { seed: 7 + n, names: 12, steps: 300,
            mortal: true }));
        const others = workers.slice(2).map((worker, n)=>worker.run('churn',
            { seed: 70 + n, names: 12, steps: 300 }));
        for (const worker of dying)
        {
            assert.deepEqual((await worker.next()).dying.left, ['claimed', true, true]);
        }
        await Promise.all(others);
        assert.equal(agrees(keeper, counted, 'two hanging').claiming, 2);
        for (const { id, worker } of dying)
        {
            await worker.terminate();
            gate.identities.gone(id);
        }
        assert.equal(agrees(keeper, counted, 'both said gone').claiming, 0);
        keeper.sweep();
        agrees(keeper, counted, 'their room taken back');
        assert.equal(keeper.figures().entered, 0);
        assert.ok(keeper.figures().takenBackGone >= 4);
    }
    finally
    {
        await gate.end();
    }
});
