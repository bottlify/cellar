/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a thread serves while it blocks, as a host gives it from the root entry:
 * every server it has, each run at every turn of a wait (not one slot the host
 * fills with one of them), and a server with a bell run only where its bell
 * moved, the wait sleeping in slices only as long as a server asks.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import * as root from './index.js';
import { waitFor } from './advanced.js';
import { identity } from './identity.fixture.js';

const { createDoorbell, deadlineOf, openDoorbell, openPages, serveWhileWaiting } = root;

/**
 * A stand-in space of frames over `pages`: it holds `held` of the pages taken and
 * gives one back for each page of the demand when it is served, as a space's slow
 * path (`settle`) does.
 *
 * @param {import('./pages.js').Pages} pages @param {number[]} held
 */
const standIn = (pages, held)=>{
    const space = pages.joinSpace();
    pages.joined(space);
    pages.hold(space, held.length);
    let gave = 0;
    return {
        get gave(){
            return gave;
        },
        settle: ()=>{
            while (pages.demand() > 0 && held.length > 0)
            {
                pages.give(/** @type {number} */ (held.pop()));
                pages.hold(space, -1);
                pages.met(1);
                gave++;
            }
            if (gave > 0)
            {
                pages.ringRoom();
            }
        },
    };
};

test('a wait for room on a thread whose spaces hold the pages ends as soon as the one holding'
    + ' them gives: every server of the thread is served, not one slot the host filled with'
    + ' another', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 9, shared: true });
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
    /** @type {number[]} */
    const taken = [];
    for (let got = pages.take(); got !== null; got = pages.take())
    {
        taken.push(got.page);
    }
    const empty = standIn(pages, []);
    const holding = standIn(pages, taken.splice(0, 4));
    // The host's one hook is taken by something else; the spaces are servers beside it.
    let hosted = 0;
    const unserve = serveWhileWaiting(()=>{
        hosted++;
    });
    const served = [root.serveWhileWaiting(empty.settle), root.serveWhileWaiting(holding.settle)];
    try
    {
        const started = performance.now();
        const got = pages.withRoom(1, ()=>pages.take(), ()=>'no page');
        const ms = performance.now() - started;
        assert.equal(got?.page, 4, 'the page the holding space gave');
        assert.ok(ms < 250, `answered in ${ms.toFixed(1)} ms, not the room's second`);
        assert.equal(holding.gave, 1);
        assert.ok(hosted >= 1, 'the host\'s hook served beside them');
        assert.deepEqual([pages.demand(), pages.takersDemand()], [0, 0]);
    }
    finally
    {
        served.forEach(remove=>remove());
        unserve();
    }
});

test('a server with a bell runs where its bell moved, not at every slice; a ring of another'
    + ' thread is served a slice later at most; a server with no bound sleeps the wait whole',
async()=>{
    const words = new Int32Array(new SharedArrayBuffer(8));
    const bell = createDoorbell();
    const rung = new Int32Array(bell.buffer);
    let runs = 0;
    const remove = root.serveWhileWaiting(()=>{
        runs++;
        if (Atomics.load(rung, bell.index) > 0)
        {
            Atomics.store(words, 0, 1);
        }
    }, { bell });
    try
    {
        // Thirty slices of 1 ms: run at the first turn, then never - nothing rang.
        assert.equal(waitFor(words, 0, 0, 1, deadlineOf(30), 0), 'timed-out');
        assert.equal(runs, 1, `run ${runs} times with its bell still`);
        assert.equal(waitFor(words, 0, 0, 1, deadlineOf(30), 0), 'timed-out');
        assert.equal(runs, 1, 'a wait after it: still not run');
        // Another thread rings it in 50 ms: the server runs at the next slice, and
        // what it serves ends the wait.
        const ringer = new Worker(`
            const { workerData } = require('node:worker_threads');
            const words = new Int32Array(workerData.buffer);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
            Atomics.add(words, workerData.index, 1);
            Atomics.notify(words, workerData.index);`, { eval: true, workerData: bell });
        const started = performance.now();
        assert.equal(waitFor(words, 0, 0, 1, deadlineOf(5000), 0), 'woke');
        const ms = performance.now() - started;
        assert.equal(runs, 2);
        assert.ok(ms < 1000, `served ${ms.toFixed(1)} ms after the wait began`);
        await ringer.terminate();
    }
    finally
    {
        remove();
    }
    // No bound: run before the sleep, then the sleep is the wait's whole time.
    let turns = 0;
    const unbounded = root.serveWhileWaiting(()=>{
        turns++;
    }, { sliceMs: Infinity });
    try
    {
        Atomics.store(words, 0, 0);
        assert.equal(waitFor(words, 0, 0, 1, deadlineOf(40), 0), 'timed-out');
        assert.equal(turns, 1, `${turns} turns in one sleep`);
        // A server with a bound beside it: the least bound slices the sleep.
        const bounded = root.serveWhileWaiting(()=>{}, { sliceMs: 1 });
        assert.equal(waitFor(words, 0, 0, 1, deadlineOf(40), 0), 'timed-out');
        assert.ok(turns > 5, `${turns} turns: sliced by the bound of 1 ms`);
        bounded();
    }
    finally
    {
        unbounded();
    }
    assert.throws(()=>root.serveWhileWaiting(()=>{}, { sliceMs: 0 }), RangeError);
    assert.throws(()=>root.serveWhileWaiting(()=>{}, { sliceMs: 2000 }), RangeError);
    assert.throws(()=>root.serveWhileWaiting(()=>{},
        { bell: { buffer: bell.buffer, index: 4 } }), RangeError);
    assert.throws(()=>root.serveWhileWaiting(()=>{},
        { bell: /** @type {any} */ ({ buffer: new ArrayBuffer(8), index: 0 }) }), RangeError);
});

test('a wait whose server takes long ends at its time: the turns it makes with no look at the clock'
    + ' are counted by how long they take', ()=>{
    const bell = openDoorbell(createDoorbell());
    const still = new Int32Array(new SharedArrayBuffer(4));
    let turns = 0;
    const stop = serveWhileWaiting(()=>{
        turns++;
        Atomics.wait(still, 0, 0, 30);
    });
    assert.equal(bell.wait(bell.seen(), 60, 0), 'timed-out');
    stop();
    assert.ok(turns >= 1 && turns <= 3, `${turns} turns of 30 ms in 60`);
});
