/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of methods of a fixed schema: a program of calls made from a seed -
 * told, told each in bursts, called, asked - crosses to a side in a worker twice, once declared as
 * methods (records of their bytes, asks in place where the slot holds them) and
 * once as value calls. Every answer and failure, the order the worker ran its
 * handlers in and the order this side answered its calls back must be the same.
 * And asks in place stay in order with the calls around them across openings anew
 * of either side.
 */

import { afterEach } from 'node:test';
import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { methodsOf, outcomeOf, programOf } from './link-methods.fixture.js';
import { createLinkMemory, openLink } from './link.js';
import { identitiesBytes, openIdentities } from './identity.js';

const WORKER = new URL('./link-methods.worker.fixture.js', import.meta.url);
const SEEDS = 16;
const STEPS = 300;

/**
 * A test's workers and sides, ended after it. A passing run takes about 2 s on a
 * loaded four-core VM.
 *
 * @type {Set<{ terminate?: () => any, close?: () => any }>}
 */
const left = new Set();
afterEach(async()=>{
    for (const each of left)
    {
        await (each.terminate?.() ?? each.close?.());
    }
    left.clear();
});

/**
 * The program of `seed` run over a link to the worker: with its methods declared or
 * not, and a burst told each (`tellEach`) or `split` into a tell of each call. What every
 * call ended with, the worker's log of its handlers, this side's of the calls it was
 * asked back, and how many asks went in place.
 *
 * @param {number} seed @param {boolean} declared @param {boolean} [split]
 */
const run = async(seed, declared, split = false)=>{
    // Slots of 24 bytes: three numbers of a float's eight, or six of four, go in place.
    const { a, b } = createLinkMemory({ capacity: 1 << 14, words: 6, slots: 2 });
    const worker = new Worker(WORKER, { workerData: { end: b, seed } });
    left.add(worker);
    /** @type {any[]} */
    const back = [];
    /** @param {string} name @param {number} h */
    const note = (name, h)=>{
        back.push([name, h]);
    };
    const link = openLink(a, { back: { note } }, declared ? { methods: methodsOf(seed) } : {});
    left.add(link);
    /** @type {Promise<any>[]} */
    const outcomes = [];
    for (const step of programOf(seed, STEPS))
    {
        const { method } = step;
        if (step.how === 'each')
        {
            if (split)
            {
                step.args.forEach(args=>link.tell('t', method, args));
            }
            else
            {
                link.tellEach('t', method, step.args);
            }
            continue;
        }
        const { how, args } = step;
        if (how === 'tell')
        {
            link.tell('t', method, args);
        }
        else if (how === 'call')
        {
            outcomes.push(outcomeOf(link.call('t', method, args)));
        }
        else
        {
            outcomes.push(outcomeOf(()=>link.ask('t', method, args)));
        }
    }
    const settled = { all: false };
    const all = Promise.all(outcomes).finally(()=>{
        settled.all = true;
    });
    while (!settled.all)
    {
        link.pump();
        await new Promise(resolve=>setTimeout(resolve, 1));
    }
    const log = link.ask('log', 'get', []);
    const inPlace = link.figures().inPlace;
    link.close();
    await worker.terminate();
    return { outcomes: await all, log, back, inPlace };
};

test('a program of calls made from a seed ends the same declared as methods of a fixed schema'
    + ' as made of values, and with its bursts told each as told one by one: answers, failures,'
    + ' and the order each side ran its handlers in', async()=>{
    let inPlace = 0;
    for (let seed = 1; seed <= SEEDS; seed++)
    {
        const told = await run(seed, false, true);
        assert.equal(told.inPlace, 0);
        assert.ok(told.outcomes.some(outcome=>'error' in outcome), `seed ${seed}: a failure`);
        for (const declared of [false, true])
        {
            const got = await run(seed, declared);
            const how = `seed ${seed}, ${declared ? 'methods' : 'values'}`;
            assert.deepEqual(got.outcomes, told.outcomes, `${how}: the answers`);
            assert.deepEqual(got.log, told.log, `${how}: the order the worker ran in`);
            assert.deepEqual(got.back, told.back, `${how}: the order this side ran in`);
            inPlace += got.inPlace;
        }
    }
    // The path in place ran, not the records alone.
    assert.ok(inPlace > SEEDS * STEPS / 10, `${inPlace} asks in place`);
});

const REOPEN = new URL('./link-methods-reopen.worker.fixture.js', import.meta.url);

/**
 * A side of the reopening gate in a worker, ended after the test: its messages, one at a
 * time, and the word that says go to its phases.
 *
 * @param {Record<string, unknown>} workerData
 */
const sideOf = workerData=>{
    const go = new SharedArrayBuffer(4);
    const worker = new Worker(REOPEN, { workerData: { ...workerData, go } });
    left.add(worker);
    /** @type {any[]} */
    const came = [];
    /** @type {((message: any) => void)[]} */
    const waiting = [];
    worker.on('message', message=>(waiting.length > 0 ? /** @type {any} */ (waiting.shift())(
        message) : came.push(message)));
    /** @type {Promise<never>} */
    const failed = new Promise((_, reject)=>worker.once('error', reject));
    failed.catch(()=>{});
    /** @returns {Promise<any>} */
    const next = ()=>Promise.race([failed, came.length > 0 ? Promise.resolve(came.shift())
        : new Promise(resolve=>waiting.push(resolve))]);
    const words = new Int32Array(go);
    return { worker, next, go: ()=>{
        Atomics.add(words, 0, 1);
        Atomics.notify(words, 0);
    } };
};

/**
 * What `promise`, a call of `link`, settles with, the side pumped until it does.
 *
 * @param {import('./link.js').Link} link @param {Promise<any>} promise
 */
const pumped = async(link, promise)=>{
    const settled = { done: false };
    const value = promise.finally(()=>{
        settled.done = true;
    });
    while (!settled.done)
    {
        link.pump();
        await new Promise(resolve=>setTimeout(resolve, 1));
    }
    return value;
};

/** What a phase from `first` logs on the serving side, in order. @param {number} first */
const phaseLog = first=>Array.from({ length: 150 }, (_, k)=>[['note', first + k],
    ['add', first + k], ['val', first + k]]).flat();

test('asks in place stay in order with the calls told and value calls around them, and answer as'
    + ' they do, across a new opening of the asking side and then of the serving side',
async()=>{
    const count = 8;
    const table = new SharedArrayBuffer(identitiesBytes({ count }));
    const identities = openIdentities({ memory: table, at: 0, count });
    const { a, b } = createLinkMemory({ capacity: 1 << 14, words: 6, slots: 2 });
    const shared = { table, count };
    /** @param {any} done @param {number} first */
    const check = (done, first)=>{
        const steps = Array.from({ length: 150 }, (_, k)=>first + k);
        assert.deepEqual(done.asked, steps.map(n=>n + 1), `the asks from ${first}`);
        assert.deepEqual(done.values, steps.map(n=>-n), `the value calls from ${first}`);
        assert.ok(done.inPlace >= 150, `${done.inPlace} asks in place`);
    };
    const server = sideOf({ ...shared, role: 'serve', end: b });
    const serverId = (await server.next()).id;
    // The asking side's first opening, one phase.
    const first = sideOf({ ...shared, role: 'call', end: a, from: 0, phases: 1 });
    const firstId = (await first.next()).id;
    first.go();
    check(await first.next(), 0);
    await first.worker.terminate();
    identities.gone(firstId);
    // Opened anew, its marks counted from its reset: a phase, then the server opened anew.
    const second = sideOf({ ...shared, role: 'call', end: a, from: 150, phases: 2 });
    await second.next();
    second.go();
    check(await second.next(), 150);
    server.worker.postMessage('log');
    assert.deepEqual((await server.next()).log, [...phaseLog(0), ...phaseLog(150)]);
    await server.worker.terminate();
    identities.gone(serverId);
    const again = sideOf({ ...shared, role: 'serve', end: b });
    await again.next();
    second.go();
    check(await second.next(), 300);
    again.worker.postMessage('log');
    assert.deepEqual((await again.next()).log, phaseLog(300));
});

test('calls made for the serving side\'s opening before - sent before the asking side read the new'
    + ' opening\'s reset - are not run: each is refused as not sent, each call told counted, and'
    + ' the new opening serves on', async()=>{
    const count = 8;
    const table = new SharedArrayBuffer(identitiesBytes({ count }));
    const identities = openIdentities({ memory: table, at: 0, count });
    // Slots of 16 bytes: `add` asks in place, `big`'s 24 bytes go as a record, as a call does.
    const { a, b } = createLinkMemory({ capacity: 1 << 14, words: 4 });
    const first = sideOf({ table, count, role: 'serve', end: b });
    const firstId = (await first.next()).id;
    const link = openLink(a, {}, { identity: identities.join(), methods: { t: {
        add: { args: ['i32', 'i32'], answer: 'i32' },
        big: { args: ['f64', 'f64', 'f64'], answer: 'f64' } } } });
    left.add(link);
    // The first opening's reset read before any name goes: one read after would make this
    // side forget the names it sent, and send each again.
    link.pump();
    // Every name sent to the first opening, which takes it. The tell before a call answered:
    // a tell has no answer, so only a call after it in the ring says it was run before the
    // log is asked for.
    assert.equal(link.ask('t', 'add', [1, 1]), 2);
    assert.equal(link.ask('t', 'big', [1, 2, 3]), 6);
    link.tell('t', 'note', [5]);
    assert.equal(await pumped(link, link.call('t', 'val', [4])), -4);
    first.worker.postMessage('log');
    assert.equal((await first.next()).log.length, 4);
    await first.worker.terminate();
    identities.gone(firstId);
    const again = sideOf({ table, count, role: 'serve', end: b });
    await again.next();
    // Its reset is in the ring, not read: these name what the first opening was sent.
    // Nothing pumps before the ask, whose wait reads the reset: every call before it, the
    // ask in place too, names what the first opening was sent.
    link.tell('t', 'note', [6]);
    const called = outcomeOf(link.call('t', 'val', [7]));
    const bigCalled = outcomeOf(link.call('t', 'big', [9, 0, 0]));
    link.tellEach('t', 'note', [[8], [80]]);
    const add = await outcomeOf(()=>link.ask('t', 'add', [10, 0], 5000));
    // Each settles: none waits for an answer that will not come.
    /** @param {Promise<any>} outcome */
    const settled = outcome=>pumped(link, Promise.race([outcome, new Promise(resolve=>
        setTimeout(()=>resolve('pending'), 5000))]));
    const val = await settled(called);
    const big = await settled(bigCalled);
    for (const [what, got] of [['val', val], ['big', big], ['add', add]])
    {
        assert.equal(/** @type {any} */ (got).error, 'LinkNotSent', `${what}: ${JSON.stringify(got)}`);
        assert.match(/** @type {any} */ (got).message, /opened anew before the call was taken/);
    }
    // The reset read, the names sent again: the new opening serves.
    link.tell('t', 'note', [11]);
    assert.equal(link.ask('t', 'add', [12, 1]), 13);
    assert.equal(link.ask('t', 'big', [13, 1, 1]), 15);
    assert.equal(await pumped(link, link.call('t', 'val', [14])), -14);
    again.worker.postMessage('log');
    const stale = 'LinkNotSent';
    assert.deepEqual(await again.next(), { log: [['note', 11], ['add', 12], ['big', 13],
        ['val', 14]], staleTells: 3, told: [stale, stale, stale], last: stale });
});
