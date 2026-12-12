/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of methods of a fixed schema: a program of calls made from a seed -
 * told, called, asked - crosses to a side in a worker twice, once declared as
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
 * not. What every call ended with, the worker's log of its handlers, this side's of the
 * calls it was asked back, and how many asks went in place.
 *
 * @param {number} seed @param {boolean} declared
 */
const run = async(seed, declared)=>{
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
    for (const { how, method, args } of programOf(seed, STEPS))
    {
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
    + ' as made of values: answers, failures, and the order each side ran its handlers in',
async()=>{
    let inPlace = 0;
    for (let seed = 1; seed <= SEEDS; seed++)
    {
        const values = await run(seed, false);
        const methods = await run(seed, true);
        assert.equal(values.inPlace, 0);
        inPlace += methods.inPlace;
        assert.deepEqual(methods.outcomes, values.outcomes, `seed ${seed}: the answers`);
        assert.deepEqual(methods.log, values.log, `seed ${seed}: the order the worker ran in`);
        assert.deepEqual(methods.back, values.back, `seed ${seed}: the order this side ran in`);
        assert.ok(values.outcomes.some(outcome=>'error' in outcome), `seed ${seed}: a failure`);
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

/** What a phase from `first` logs on the serving side, in order. @param {number} first */
const phaseLog = first=>Array.from({ length: 150 }, (_, k)=>[['note', first + k],
    ['add', first + k], ['val', first + k]]).flat();

test('asks in place stay in order with the calls told and value calls around them, and answer as'
    + ' they do, across a new opening of the asking side and then of the serving side',
async()=>{
    const count = 8;
    const table = new SharedArrayBuffer(identitiesBytes(count));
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
    assert.deepEqual(await server.next(), [...phaseLog(0), ...phaseLog(150)]);
    await server.worker.terminate();
    identities.gone(serverId);
    const again = sideOf({ ...shared, role: 'serve', end: b });
    await again.next();
    second.go();
    check(await second.next(), 300);
    again.worker.postMessage('log');
    assert.deepEqual(await again.next(), phaseLog(300));
});
