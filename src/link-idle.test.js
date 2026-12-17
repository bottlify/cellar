/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A link's idle wait: what is there pumped, and with nothing handled a wait
 * on the side's bell from a count taken before the pump, so a record written
 * between the pump and the wait wakes it.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { LinkClosed, createLinkMemory, openLink } from './link.js';
import { createDoorbell, serveWhileWaiting } from './bell.js';

/** Two sides in this thread, the first's handler noting what it was told. */
const pair = ()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 12 });
    /** @type {number[]} */
    const got = [];
    const side = openLink(a, { t: { note: (/** @type {number} */ n)=>{
        got.push(n);
    } } });
    const other = openLink(b, {});
    return { side, other, got };
};

test('idle: a record written between its pump and its wait - by what ready runs - wakes it at'
    + ' once; with nothing it times out; with something there it handles it and does not wait',
async()=>{
    for (const async of [false, true])
    {
        const { side, other, got } = pair();
        /** @param {number} ms @param {() => boolean} [ready] */
        const idle = (ms, ready)=>(async ? side.idleAsync(ms, ready) : side.idle(ms, ready));
        // The other side's opening record read first.
        side.pump();
        // The pump looked and found nothing; the record comes after it, before the wait.
        const started = performance.now();
        const ended = await idle(5000, ()=>{
            other.tell('t', 'note', [1]);
            return false;
        });
        assert.ok(performance.now() - started < 2000, `${async}: woken, not timed out`);
        assert.ok(ended === 'moved' || ended === 'woke', `${async}: ${ended}`);
        assert.equal(await idle(5000), 'handled', `${async}: the record handled, no wait`);
        assert.deepEqual(got, [1]);
        assert.equal(await idle(20), 'timed-out', `${async}: nothing came`);
        assert.equal(await idle(5000, ()=>true), 'handled', `${async}: ready holds`);
        other.close();
        side.pump();
        assert.equal(await idle(5000), 'closed', `${async}: closed, no wait`);
    }
});

test('idleAsync releases the bell on a host answer, including a failed answer', async()=>{
    const bellA = createDoorbell();
    const asleep = ()=>Atomics.load(new Int32Array(bellA.buffer), bellA.index + 1);
    const { a, b } = createLinkMemory({ capacity: 4096, bellA });
    const side = openLink(a, {});
    const other = openLink(b, {});
    side.pump();
    try
    {
        assert.equal(await side.idleAsync(100, ()=>true, [Promise.reject(Error('late'))]),
            'handled');
        const first = side.idleAsync(100, undefined, [Promise.resolve()]);
        assert.equal(asleep(), 1);
        assert.equal(await first, 'woke');
        assert.equal(asleep(), 0);
        await assert.rejects(side.idleAsync(100, undefined, [Promise.reject(Error('gone'))]),
            /gone/);
        assert.equal(asleep(), 0);
        const pending = new Promise(()=>{});
        assert.equal(await side.idleAsync(0, undefined, [pending]), 'timed-out');
        const last = side.idleAsync(Infinity, undefined, [pending]);
        assert.equal(asleep(), 1);
        side.close();
        assert.equal(await last, 'closed');
        assert.equal(asleep(), 0);
    }
    finally
    {
        side.close();
        other.close();
    }
});

/** Every word of `memory` now. @param {any} memory */
const wordsOf = memory=>Array.from(new Int32Array(memory));

test('a close ends every wait on the side\'s bell on the event loop at once - each idleAsync and a'
    + ' serve\'s - each answering closed; once released nothing of the side writes the range',
async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 12 });
    const side = openLink(a, {});
    const other = openLink(b, {});
    side.pump();
    const served = side.serve();
    const waits = [side.idleAsync(100), side.idleAsync(), side.idleAsync(50, ()=>false)];
    await new Promise(resolve=>setTimeout(resolve, 10));
    side.close();
    await side.whenReleased();
    const words = wordsOf(a.memory);
    assert.deepEqual(await Promise.all(waits), ['closed', 'closed', 'closed']);
    await served;
    // Past each wait's own time: a wait left asleep would take itself off the count now.
    await new Promise(resolve=>setTimeout(resolve, 200));
    assert.deepEqual(wordsOf(a.memory), words, 'nothing written after the release');
    other.close();
});

test('a range placed again for a new link after a close with an idleAsync pending: the old wait'
    + ' touches nothing of the new link, its bell counts no sleeper of the old', async()=>{
    const { a } = createLinkMemory({ capacity: 1 << 12 });
    const side = openLink(a, {});
    const waiting = side.idleAsync(30);
    side.close();
    await side.whenReleased();
    // The same range laid out afresh: a new link, its bell's words at zero.
    new Uint8Array(/** @type {SharedArrayBuffer} */ (a.memory)).fill(0);
    const again = createLinkMemory({ capacity: 1 << 12, memory: a.memory, at: 0 });
    const words = wordsOf(a.memory);
    assert.equal(await waiting, 'closed');
    await new Promise(resolve=>setTimeout(resolve, 100));
    assert.deepEqual(wordsOf(a.memory), words, 'the new link\'s range untouched by the old wait');
    const fresh = openLink(again.a, { t: { m: ()=>1 } });
    const peer = openLink(again.b, {});
    const answered = peer.call('t', 'm');
    fresh.pump();
    peer.pump();
    assert.equal(await answered, 1);
    fresh.close();
    peer.close();
});

test('a close made while a blocking wait of the side sleeps - by the thread\'s hook, which serves'
    + ' meanwhile - is finished as the wait leaves: idle and ask answer closed, released after',
async()=>{
    for (const blocking of ['idle', 'ask'])
    {
        // The other side never opened: nothing answers, and nothing is served in place.
        const { a } = createLinkMemory({ capacity: 1 << 12 });
        const side = openLink(a, {});
        /** @type {Promise<void> | null | undefined} */
        let released;
        /** @type {number[]} */
        let words = [];
        const unserve = serveWhileWaiting(()=>{
            if (released === undefined)
            {
                side.close();
                released = side.whenReleased();
                words = wordsOf(a.memory);
            }
        }, { sliceMs: 1 });
        try
        {
            if (blocking === 'idle')
            {
                assert.equal(side.idle(5000), 'closed');
            }
            else
            {
                assert.throws(()=>side.ask('t', 'm', [], 5000), LinkClosed);
            }
        }
        finally
        {
            unserve();
        }
        assert.ok(released instanceof Promise, `${blocking}: not released inside the wait`);
        assert.equal(side.whenReleased(), null, `${blocking}: released as the wait left`);
        await released;
        assert.ok(words.length > 0);
    }
});

test('idle: a bell whose count reads negative - past 2^31 rings - is waited on as any other: with'
    + ' nothing there it times out, never answers handled', async()=>{
    for (const async of [false, true])
    {
        const bellA = createDoorbell();
        new Int32Array(bellA.buffer)[bellA.index] = -(2 ** 31);
        const { a, b } = createLinkMemory({ capacity: 1 << 12, bellA });
        const side = openLink(a, { t: { note: ()=>{} } });
        const other = openLink(b, {});
        /** @param {number} ms */
        const idle = ms=>(async ? side.idleAsync(ms) : side.idle(ms));
        // The other side's opening record read first.
        side.pump();
        assert.equal(await idle(0), 'timed-out');
        assert.equal(await idle(5), 'timed-out');
        other.tell('t', 'note', []);
        assert.equal(await idle(0), 'handled');
        side.close();
        other.close();
    }
});

test('a serve looks for the next call after one it handled as long as its waits learnt to: calls'
    + ' spaced past its spin teach it to look less, so a side idle most of the time burns no core'
    + ' for nothing', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 12 });
    const server = openLink(b, { t: { echo: (/** @type {number} */ n)=>n } });
    const side = openLink(a, {});
    const served = server.serve();
    const most = server.bell.spin.most;
    for (let n = 0; n < 40; n++)
    {
        const got = { answer: -1 };
        side.call('t', 'echo', [n]).then(answer=>{
            got.answer = answer;
        });
        // The call spaced from the next by a turn of a millisecond's timer at least.
        while (got.answer !== n)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
            side.pump();
        }
    }
    const looks = server.bell.spin.looks;
    server.close();
    await served;
    side.close();
    assert.ok(looks < most / 4, `${looks} looks of ${most}`);
});
