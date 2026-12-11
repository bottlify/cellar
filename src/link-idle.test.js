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
import { createLinkMemory, openLink } from './link.js';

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
