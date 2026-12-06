/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The link's gates. Trees of calls made from seeds cross two threads - each
 * call answered while the side that answers it waits on a call of its own,
 * values, failures, word calls and values in parts - and every answer, and the
 * order each side answered in, is held to the tree answered in one thread
 * (`link-gate.fixture.js`). And word calls handed back and forth thousands of
 * times wake the other side only when it sleeps, and lose no wake.
 */

import { afterEach } from 'node:test';
import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { handlersOf, reference, treeOf } from './link-gate.fixture.js';
import { createLinkMemory, openLink } from './link.js';

const WORKER = new URL('./link.worker.fixture.js', import.meta.url);
const SEEDS = 24;

/**
 * What a test left open - its workers, its side of a link - is ended after
 * it: a gate that fails or runs out of time then ends the file with its
 * failure, rather than holding the file open for good. Each gate's time is
 * ten times or more what a passing run takes (2 s, 2 s and 0.2 s on a loaded
 * four-core VM).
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
/** A worker of the fixture, ended after the test. @param {any} workerData */
const worker = workerData=>{
    const made = new Worker(WORKER, { workerData });
    left.add(made);
    return made;
};

/** @param {Worker} made @returns {Promise<any>} */
const resultOf = made=>new Promise((resolve, reject)=>{
    made.once('message', resolve);
    made.once('error', reject);
});

/** What the tree of `seed` is to answer, as JSON compares it. @param {number} seed @param {boolean} wordsFromB */
const expected = (seed, wordsFromB)=>{
    const { root } = treeOf(seed, wordsFromB);
    const { answer, log } = reference(root);
    return { answer: { value: JSON.parse(JSON.stringify(answer)) }, log };
};

test('trees of calls between two blocking threads are answered as in one thread, in its order',
    { timeout: 20_000 }, async()=>{
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const { a, b } = createLinkMemory({ capacity: 16 * 1024 });
            const sideB = worker({ role: 'b', end: a, seed, wordsFromB: true });
            const served = resultOf(sideB);
            const sideA = worker({ role: 'a', end: b, seed, wordsFromB: true });
            const asked = await resultOf(sideA);
            const { log } = await served;
            const want = expected(seed, true);
            assert.deepEqual(asked.answer, want.answer, `seed ${seed}: the root's answer`);
            assert.deepEqual(asked.log, want.log.a, `seed ${seed}: what A answered, in order`);
            assert.deepEqual(log, want.log.b, `seed ${seed}: what B answered, in order`);
            await Promise.all([sideA.terminate(), sideB.terminate()]);
        }
    });

test('trees of calls between a blocking thread and one serving on its event loop are'
    + ' answered as in one thread', { timeout: 20_000 }, async()=>{
    for (let seed = 101; seed <= 100 + SEEDS; seed++)
    {
        const { a, b } = createLinkMemory({ capacity: 16 * 1024 });
        const { nodes } = treeOf(seed, false);
        /** @type {number[]} */
        const log = [];
        /** @type {any} */
        let link = null;
        const { handlers, words } = handlersOf(nodes, ()=>link, log, false);
        link = openLink(a, handlers, { words });
        left.add(link);
        const serving = link.serve();
        const sideA = worker({ role: 'a', end: b, seed, wordsFromB: false });
        const asked = await resultOf(sideA);
        await serving;
        const want = expected(seed, false);
        assert.deepEqual(asked.answer, want.answer, `seed ${seed}: the root's answer`);
        assert.deepEqual(asked.log, want.log.a, `seed ${seed}: what A answered, in order`);
        assert.deepEqual(log, want.log.b, `seed ${seed}: what B answered, in order`);
        await sideA.terminate();
    }
});

/**
 * How long a round of a hand-over may wait for its answer: past it, its wake
 * was lost - a round is answered in microseconds, or in tens of milliseconds
 * on a machine whose load keeps a side off its core (168 ms the longest seen
 * at a load of 10 on four cores). The test's own time is no bound: a run of
 * 6000 rounds that each wait for a core takes seconds there.
 */
const ROUND_MS = 10_000;

/**
 * Hands `rounds` word calls to a worker and takes their answers, each side
 * looking `…Ms` before it sleeps. A round not answered in `ROUND_MS` fails
 * with both bells' words, where the worker is and this side's counts: a wake
 * rung and not seen, or never rung.
 *
 * @param {number} rounds @param {number} mineMs @param {number} theirsMs
 */
async function handTurns(rounds, mineMs, theirsMs){
    const { a, b } = createLinkMemory({ capacity: 4096, words: 1 });
    const link = openLink(a, {}, { spinMs: mineMs });
    left.add(link);
    const progress = new Int32Array(new SharedArrayBuffer(8));
    const other = worker({ role: 'words', end: b, rounds, spinMs: theirsMs, progress });
    const theirs = resultOf(other);
    const began = performance.now();
    /** A bell's count and its sleepers. @param {import('./bell.js').DoorbellMemory} bell */
    const words = bell=>[...new Int32Array(bell.buffer, bell.index * 4, 2)];
    for (let round = 0; round < rounds; round++)
    {
        link.request[0] = round;
        link.sendWords();
        try
        {
            link.waitWords(ROUND_MS);
        }
        catch (e){
            throw new Error(`round ${round} not answered in ${ROUND_MS} ms: ${e}; this side's`
                + ` bell ${words(a.in.bell)}, the worker's ${words(b.in.bell)} (count,`
                + ` sleepers); the worker at round ${progress[0]}, in its wait`
                + ` ${progress[1] === 1}; this side ${JSON.stringify(link.figures())}`,
            { cause: e });
        }
        assert.equal(link.answer[0], round + 1, `round ${round}`);
    }
    const counts = await theirs;
    const elapsedMs = performance.now() - began;
    await other.terminate();
    const sleeps = new Int32Array(a.in.bell.buffer)[a.in.bell.index + 1];
    assert.equal(sleeps, 0, 'no sleeper left counted');
    return { mine: link.figures(), theirs: counts, elapsedMs };
}

/**
 * What holds of a hand-over whatever the load: no side sleeps before it has
 * looked `…Ms` (so its sleeps fit in the time the run took), and no side
 * notifies the other more often than the other slept.
 *
 * @param {Awaited<ReturnType<typeof handTurns>>} run
 * @param {number} mineMs @param {number} theirsMs
 */
function assertLooksFirst(run, mineMs, theirsMs){
    const said = JSON.stringify(run);
    if (mineMs > 0)
    {
        assert.ok(run.mine.slept <= run.elapsedMs / mineMs,
            `a sleep with no look before it: ${said}`);
    }
    if (theirsMs > 0)
    {
        assert.ok(run.theirs.slept <= run.elapsedMs / theirsMs,
            `a sleep with no look before it: ${said}`);
    }
    assert.ok(run.mine.woke <= run.theirs.slept, `a notify with nobody asleep: ${said}`);
    assert.ok(run.theirs.woke <= run.mine.slept, `a notify with nobody asleep: ${said}`);
}

test('a word call answered while the other side looks wakes nothing, and one'
    + ' it sleeps through wakes it', async()=>{
    // Both always asleep by the other's turn: every turn wakes the other, or
    // the hand-over would stop for good.
    const asleep = await handTurns(2000, 0, 0);
    assert.equal(asleep.mine.sent, 2000);
    assert.equal(asleep.theirs.sent, 2000);
    assert.ok(asleep.mine.slept > 0 && asleep.theirs.slept > 0, JSON.stringify(asleep));
    assert.ok(asleep.mine.woke > 0 && asleep.theirs.woke > 0, JSON.stringify(asleep));
    // Both looking longer than the other takes: a side sleeps only after a
    // whole look, and is notified only when it sleeps, however long a loaded
    // machine keeps the other off its core.
    assertLooksFirst(await handTurns(2000, 1000, 1000), 1000, 1000);
    // One sleeping, one looking: the sleeper is woken.
    const mixed = await handTurns(2000, 1000, 0);
    assertLooksFirst(mixed, 1000, 0);
    assert.ok(mixed.mine.woke > 0, JSON.stringify(mixed));
});
