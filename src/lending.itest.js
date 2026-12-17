/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The lending's differential: a lender and a borrower on threads of their
 * own, seeded. The lender writes a range, lends it, and writes ranges over at
 * random times, always after a claim; the borrower reads the lends at random
 * times and in random order. Every byte the borrower is handed is the range
 * as it was at its lend: a checksum per lend. Half the claims do not wait, and
 * where one answers a lend still read in place the lender writes nothing there,
 * as a host that renames writes elsewhere. Lends out past the stash are never
 * refused for room, and at the end the stash is whole: no room leaks. Lends
 * that take their room at the lend are claimed while the borrower reads on its
 * thread, and no claim of them finds no room.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createArena } from './arena.js';
import { createLendingMemory, lendingBytes, openLender } from './lending.js';
import { createRingMemory } from './ring.js';
import { identitiesBytes, openIdentities } from './identity.js';

const WORKER = new URL('./lending.worker.fixture.js', import.meta.url);

/** The workers running: those a test that failed leaves are terminated (`ending`). */
const running = new Set();

/** @param {object} data @returns {Promise<any>} */
const run = data=>new Promise((resolve, reject)=>{
    const worker = new Worker(WORKER, { workerData: data });
    running.add(worker);
    worker.once('exit', ()=>running.delete(worker));
    worker.once('message', resolve);
    worker.once('error', reject);
});

/**
 * `body`, then every worker it left running terminated: one that waits on another
 * that failed - a ring never closed, a round never lent - would keep the run alive.
 *
 * @param {() => Promise<void>} body
 */
const ending = body=>async()=>{
    try
    {
        await body();
    }
    finally
    {
        await Promise.all([...running].map(worker=>worker.terminate()));
    }
};

test('every byte a borrower reads is the range as it was lent, the lender writing over ranges'
    + ' after its claims at random times, lends out past the stash, the stash whole at the end',
{ timeout: 40_000 }, async()=>{
    let renamed = 0;
    for (const [seed, slots, stash] of [[1, 64, 1 << 16], [2, 8, 8192], [3, 256, 1 << 20],
        [4, 1024, 8192], [5, 1024, 4096]])
    {
        const arena = createArena({ bytes: 1 << 20, most: 1 << 24 });
        const lending = createLendingMemory({ memory: arena.memory,
            at: arena.take(lendingBytes({ slots, stash }), 64), slots, stash });
        const span = 1 << 16;
        const from = arena.take(Math.max(span, stash), 64);
        const ring = createRingMemory({ capacity: 1 << 12 });
        const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 3 })), at: 0,
            count: 3 };
        const reading = run({ role: 'borrower', lending, ring, seed, ids });
        const lent = await run({ role: 'lender', lending, ring, seed, count: 5000, from, span,
            ids, most: stash < 8192 ? 6000 : 3000 });
        const read = await reading;
        const said = `seed ${seed}, ${slots} slots, ${stash} bytes of stash`;
        assert.equal(read.wrong, 0, `${said}: lends read not as lent`);
        assert.equal(read.read, lent.lent, `${said}: every lend read`);
        assert.ok(lent.figures.stashed > 0, `${said}: some stashed`);
        if (slots === 1024)
        {
            // Slots enough for every lend out: none refused, whatever the stash.
            assert.equal(lent.refused, 0, `${said}: none refused`);
        }
        renamed += lent.renamed;
        assert.equal(read.figures.outstanding, 0, `${said}: every lend given back`);
        assert.equal(read.figures.stashFree, stash, `${said}: no copy holds a room`);
        // The next lender: a lend of the whole stash finds it one room at its claim.
        const next = openLender(lending, {}, { identity: openIdentities(ids).join() });
        const whole = next.lend(from, stash);
        assert.equal(next.claim(from, 1, { wait: false }), 0, `${said}: the stash whole`);
        next.withdraw(whole);
        next.close();
        console.log(`${said}: ${lent.lent} lent (${lent.refused} refused), `
            + `${lent.figures.stashed} stashed, ${lent.figures.waited} claims waited, `
            + `${lent.figures.roomless} copies with no room, ${lent.renamed} written elsewhere`);
    }
    assert.ok(renamed > 0, 'claims that did not wait met reads');
});

test('lends that take their room at the lend, claimed at random times while a borrower on its'
    + ' own thread reads: no claim finds no room, every byte read as lent, refusals for room'
    + ' counted, the stash whole at the end', { timeout: 30_000 }, ending(async()=>{
    for (const [seed, slots, stash] of [[9, 64, 8192], [10, 256, 1 << 16], [11, 8, 4096]])
    {
        const arena = createArena({ bytes: 1 << 20, most: 1 << 24 });
        const lending = createLendingMemory({ memory: arena.memory,
            at: arena.take(lendingBytes({ slots, stash }), 64), slots, stash });
        const span = 1 << 16;
        const from = arena.take(span, 64);
        const ring = createRingMemory({ capacity: 1 << 12 });
        const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 3 })), at: 0,
            count: 3 };
        const reading = run({ role: 'borrower', lending, ring, seed, ids });
        const lent = await run({ role: 'lender', lending, ring, seed, count: 3000, from, span,
            ids, most: Math.min(3000, stash), room: true });
        const read = await reading;
        const said = `seed ${seed}, ${slots} slots, ${stash} bytes of stash`;
        assert.equal(read.wrong, 0, `${said}: lends read not as lent`);
        assert.equal(read.read, lent.lent, `${said}: every lend read`);
        assert.equal(lent.inPlaceWrong, 0, `${said}: readsInPlace not as the lend stood`);
        assert.deepEqual([lent.figures.roomless, lent.figures.timedOut], [0, 0],
            `${said}: a claim found no room`);
        assert.ok(lent.figures.stashed > 0, `${said}: some stashed`);
        assert.equal(lent.figures.refused, lent.refused, `${said}: refusals counted`);
        assert.equal(read.figures.outstanding, 0, `${said}: every lend given back`);
        assert.equal(read.figures.stashFree, stash, `${said}: no room held`);
        const next = openLender(lending, {}, { identity: openIdentities(ids).join() });
        const whole = next.lend(from, stash, { room: true });
        assert.ok(whole >= 0, `${said}: the stash whole`);
        next.withdraw(whole);
        next.close();
        console.log(`${said}: ${lent.lent} lent (${lent.refused} refused for room), `
            + `${lent.figures.stashed} stashed, ${lent.figures.pieced} of pieces, `
            + `${lent.figures.waited} claims waited on a read`);
    }
}));

test('a borrower asks expect of a lend again and again while the lender claims it on its own'
    + ' thread: every answer true, the bytes read as lent', { timeout: 20_000 }, ending(async()=>{
    const slots = 8;
    const stash = 1 << 16;
    const length = 4096;
    const rounds = 400;
    const arena = createArena({ bytes: 1 << 20, most: 1 << 24 });
    const lending = createLendingMemory({ memory: arena.memory,
        at: arena.take(lendingBytes({ slots, stash }), 64), slots, stash });
    const from = arena.take(length, 64);
    const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 3 })), at: 0, count: 3 };
    // The worker's words (`lending.worker.fixture.js`): the lend, the round lent, the
    // round spun on, the round claimed.
    const control = new SharedArrayBuffer(16);
    const words = new Int32Array(control);
    const lender = openLender(lending, {}, { identity: openIdentities(ids).join() });
    const reading = run({ role: 'expecter', lending, ids, control, rounds, from, length });
    const bytes = new Uint8Array(arena.memory.buffer);
    for (let round = 1; round <= rounds; round++)
    {
        lender.claim(from, length);
        bytes.fill(round & 255, from, from + length);
        Atomics.store(words, 0, lender.lend(from, length));
        Atomics.store(words, 1, round);
        Atomics.notify(words, 1);
        // Claimed once the borrower spins on expect: the copy and its compareExchange
        // fall anywhere among its loads.
        while (Atomics.load(words, 2) !== round)
        {
            Atomics.wait(words, 2, round - 1, 1);
        }
        lender.claim(from, length);
        bytes.fill(0xee, from, from + length);
        Atomics.store(words, 3, round);
    }
    const read = await reading;
    assert.equal(read.wrong, 0, 'every lend read as lent');
    assert.equal(read.refused, 0, `expect answered false ${read.refused} times of ${read.asked}`);
    assert.equal(lender.figures().stashed, rounds, 'each claimed before its read');
    lender.close();
}));

test('a borrower on its own thread told each lend, at random times reading one, releasing one'
    + ' unread or asking which cross a range, while the lender claims and writes over: every lend'
    + ' read as lent, every release and expect answered true, every over each lend\'s range newest'
    + ' first, and every lend given back', { timeout: 40_000 }, ending(async()=>{
    for (const [seed, slots, stash] of [[6, 64, 8192], [7, 8, 4096], [8, 256, 1 << 16]])
    {
        const arena = createArena({ bytes: 1 << 20, most: 1 << 24 });
        const lending = createLendingMemory({ memory: arena.memory,
            at: arena.take(lendingBytes({ slots, stash }), 64), slots, stash });
        const span = 1 << 16;
        const from = arena.take(span, 64);
        const ring = createRingMemory({ capacity: 1 << 12 });
        const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 3 })), at: 0,
            count: 3 };
        const telling = run({ role: 'teller', lending, ring, seed, ids });
        const lent = await run({ role: 'lender', lending, ring, seed, count: 3000, from, span,
            ids, most: 6000 });
        const told = await telling;
        const said = `seed ${seed}, ${slots} slots, ${stash} bytes of stash`;
        assert.equal(told.wrong, 0, `${said}: lends read not as lent`);
        assert.equal(told.refused, 0, `${said}: an expect, a borrow or a release answered false`);
        assert.equal(told.overWrong, 0, `${said}: an over not the lends told over the range`);
        assert.equal(told.read + told.released, lent.lent, `${said}: every lend read or released`);
        assert.ok(told.released > 0 && told.crossed > 0, `${said}: releases and lends crossed`);
        assert.ok(lent.figures.waited > 0, `${said}: claims waited on lends read or released`);
        assert.equal(told.figures.outstanding, 0, `${said}: every lend given back`);
        assert.equal(told.figures.stashFree, stash, `${said}: no copy holds a room`);
        console.log(`${said}: ${lent.lent} lent, ${told.read} read, ${told.released} released,`
            + ` ${told.overs} overs crossing ${told.crossed}, ${lent.figures.waited} claims waited,`
            + ` ${lent.figures.roomless} with no room`);
    }
}));

test('a claim asleep on a lend is woken as the borrower\'s thread ends it - done, released being'
    + ' read, or released with no room for its copy - not at its limit',
{ timeout: 40_000 }, ending(async()=>{
    for (const how of ['done', 'release-read', 'release-lent'])
    {
        const stash = 4096;
        const arena = createArena({ bytes: 1 << 20, most: 1 << 24 });
        const lending = createLendingMemory({ memory: arena.memory,
            at: arena.take(lendingBytes({ slots: 8, stash }), 64), slots: 8, stash });
        const from = arena.take(1 << 14, 64);
        const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 4 })), at: 0,
            count: 4 };
        // The worker's words: the lend, told, begun, and one nothing moves.
        const control = new SharedArrayBuffer(16);
        const words = new Int32Array(control);
        const limitMs = 8000;
        const lender = openLender(lending, {}, { identity: openIdentities(ids).join(),
            waitLimitMs: limitMs });
        const ender = run({ role: 'ender', lending, ids, control, how });
        // Longer than the stash: a claim of it not begun finds no room and waits.
        const lend = lender.lend(from, how === 'release-lent' ? 6000 : 100);
        Atomics.store(words, 0, lend);
        Atomics.store(words, 1, 1);
        Atomics.notify(words, 1);
        while (Atomics.load(words, 2) === 0)
        {
            Atomics.wait(words, 2, 0, 1);
        }
        const start = performance.now();
        assert.equal(lender.claim(from, 1), 0, how);
        const tookMs = performance.now() - start;
        assert.ok(tookMs < limitMs / 4, `${how}: woken after ${tookMs.toFixed(0)} ms`);
        assert.equal(lender.figures().waited, 1, how);
        await ender;
        lender.close();
    }
}));
