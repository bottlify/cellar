/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A wait whose caller names a time answers by it, whatever it waits for on the way and however much
 * is asked: past it the caller, who has another way or says the loss, is held for nothing.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { serveWhileWaiting } from './bell.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';
import { createMemory, openMemory } from './memory.js';
import { NoRoom } from './reader.js';

const KIB = 1024;
const MIB = 1 << 20;

/**
 * What `call` threw, and how long it took.
 *
 * @param {() => unknown} call
 */
const timed = call=>{
    const began = performance.now();
    let error = null;
    let got;
    try
    {
        got = call();
    }
    catch (e){
        error = /** @type {any} */ (e);
    }
    return { got, error, ms: performance.now() - began };
};

/** A run whose RAM another space holds whole, a frame of it on its way out for ever. */
const givingForEver = async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const keeper = await run.openKeeper({ segmentBytes: MIB, disk: null });
    await keeper.ready();
    const reader = run.reader({ ...keeper.calls });
    const { pages } = run;
    const taken = [];
    for (let one = pages.take(); one !== null; one = pages.take())
    {
        pages.placed(one.page);
        taken.push(one.page);
    }
    return { run, keeper, reader, pages, taken };
};

for (const wanted of [1, 3, 40])
{
    test(`room asked with a time, ${wanted} pages: answered by it though a giver is at it all the`
        + ' while', async()=>{
        const { run, pages } = await givingForEver();
        const { spare } = pages;
        // The keeper says it may give, and never does.
        pages.spare = ()=>100;
        const { error, ms } = timed(()=>pages.withRoom(wanted, ()=>{
            // In ranges apart, as a keeper asks: no run is looked for.
            wanted > 1 && pages.apart();
            return null;
        }, ()=>'no room',
        undefined, undefined, performance.now() + 200));
        pages.spare = spare;
        assert.equal(error?.why, 'timed-out');
        assert.match(error.message, /its caller's time/);
        assert.ok(ms >= 195 && ms < 400, `${ms} ms`);
        assert.deepEqual([pages.demand(), pages.takersDemand(), pages.run()], [0, 0, null]);
        run.close();
    });
}

for (const length of [1000, 60 * KIB, 200 * KIB, 3 * MIB])
{
    test(`an urgent reserve of ${length / 1000} KB, a giver at it that gives nothing: refused in`
        + ' its second', async()=>{
        const { run, reader, pages } = await givingForEver();
        const { spare } = pages;
        pages.spare = ()=>100;
        const { error, ms } = timed(()=>reader.reserve('a', length, 0, { urgent: true }));
        pages.spare = spare;
        assert.ok(error instanceof NoRoom, String(error));
        assert.ok(ms < 1300, `${ms} ms`);
        run.close();
    });
}

test('a claim over several lends being read waits its limit once, not once each', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    const from = run.place(64 * KIB);
    const at = run.place(lendingBytes({ slots: 16, stash: MIB }));
    const lending = createLendingMemory({ memory: run.memory, at, slots: 16, stash: MIB });
    const lender = openLender(lending, {}, { identity: run.identity, waitLimitMs: 300 });
    const borrower = openBorrower(lending, {}, { identity: openMemory(run.memory).identity });
    const lendAll = ()=>{
        const lends = [0, 1, 2].map(n=>lender.lend(from + n * 4096, 4096));
        lends.forEach(lend=>assert.notEqual(borrower.begin(lend), -1));
        return lends;
    };
    /** @type {number[]} */
    let reading = [];
    let gap = 0;
    let next = 0;
    // The last lent first, one each `gap`.
    const stop = serveWhileWaiting(()=>{
        if (reading.length > 0 && performance.now() > next)
        {
            borrower.done(/** @type {number} */ (reading.pop()));
            next = performance.now() + gap;
        }
    });
    const claimed = (/** @type {number} */ every)=>{
        reading = lendAll();
        gap = every;
        next = performance.now() + gap;
        const got = timed(()=>lender.claim(from, 3 * 4096));
        reading.forEach(lend=>borrower.done(lend));
        reading = [];
        return got;
    };
    const late = claimed(250);
    assert.equal(late.error?.name, 'LendTimedOut');
    assert.ok(late.ms >= 295 && late.ms < 450, `${late.ms} ms`);
    assert.equal(lender.figures().timedOut, 1);
    // The next claim has a time of its own, all of it.
    const soon = claimed(80);
    assert.equal(soon.error, null);
    assert.ok(soon.ms >= 235 && soon.ms < 300, `${soon.ms} ms`);
    stop();
    run.close();
});
