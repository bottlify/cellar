/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread's queue against a plain array doing the same: pushes, takes from
 * the head and takes out by ticket at random, the order and what each
 * answers the same; a ticket of an item gone answers nothing.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { createQueue } from './queue.js';

test('a queue is a list in order: taken from the head, taken out from anywhere by its ticket,'
    + ' the same as an array would be, a ticket gone answering nothing', ()=>{
    /** @type {ReturnType<typeof createQueue<{ n: number }>>} */
    const queue = createQueue();
    /** @type {{ item: { n: number }, ticket: number }[]} */
    const model = [];
    /** @type {number[]} */
    const gone = [];
    let seed = 7;
    const random = (/** @type {number} */ most)=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % most;
    };
    for (let step = 0, n = 0; step < 200_000; step++)
    {
        const what = random(10);
        if (what < 5)
        {
            const item = { n: n++ };
            model.push({ item, ticket: queue.push(item) });
        }
        else if (what < 7)
        {
            const head = model.shift();
            assert.equal(queue.headTicket(), head?.ticket ?? -1);
            assert.equal(queue.shift(), head?.item);
            if (head !== undefined)
            {
                gone.push(head.ticket);
            }
        }
        else if (what < 9 && model.length > 0)
        {
            const [out] = model.splice(random(model.length), 1);
            assert.equal(queue.remove(out.ticket), out.item);
            gone.push(out.ticket);
        }
        else if (gone.length > 0)
        {
            assert.equal(queue.remove(gone[random(gone.length)]), undefined, 'gone already');
        }
        assert.equal(queue.length, model.length);
        assert.equal(queue.peek(), model[0]?.item);
        if (step % 50_000 === 49_999)
        {
            assert.deepEqual(queue.takeAll(), model.map(one=>one.item));
            for (const one of model.splice(0))
            {
                gone.push(one.ticket);
            }
            assert.equal(queue.length, 0);
            assert.equal(queue.shift(), undefined);
        }
    }
    assert.equal(queue.remove(-1), undefined);
    assert.equal(queue.remove(1e12), undefined, 'never pushed');
});

test('an item stuck at the head while a million others come and go behind it leaves no list'
    + ' that grows: the holes are taken out once they are half of it', async()=>{
    const { Session } = await import('node:inspector/promises');
    const session = new Session();
    session.connect();
    try
    {
        /** @type {ReturnType<typeof createQueue<{ n: number }>>} */
        const queue = createQueue();
        const stuck = { n: -1 };
        queue.push(stuck);
        const round = (/** @type {number} */ times)=>{
            for (let k = 0; k < times; k++)
            {
                assert.equal(queue.remove(queue.push({ n: k }))?.n, k);
            }
        };
        round(10_000);
        await session.post('HeapProfiler.collectGarbage');
        const before = process.memoryUsage().heapUsed;
        round(1_100_000);
        await session.post('HeapProfiler.collectGarbage');
        const grew = process.memoryUsage().heapUsed - before;
        assert.ok(grew < 1 << 20, `${grew} bytes more after a million came and went`);
        assert.equal(queue.length, 1);
        assert.equal(queue.peek(), stuck);
        assert.equal(queue.shift(), stuck);
    }
    finally
    {
        session.disconnect();
    }
});
