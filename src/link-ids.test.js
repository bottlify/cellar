/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A value call's id: a word on the wire, an opening's 20 bits of it, taken again
 * once the count wraps - never while the id is held by a call not answered, nor by
 * one whose time ran out and whose answer may still come. Each test makes the
 * million calls of a wrap, both sides in this thread.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { LinkNotAnswered, createLinkMemory, openLink } from './link.js';
import { identitiesBytes, openIdentities } from './identity.js';

/** The calls of one whole wrap of an opening's ids, but the one held. */
const WRAP = 0xfffff - 1;

/**
 * A side and the other, in this thread: `slow.hold(n)` answers `n` once `free` is
 * called, `fast.echo(n)` at once.
 */
const pair = ()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16 });
    /** @type {(() => void)[]} */
    const frees = [];
    const other = openLink(b, {
        slow: { hold: (/** @type {number} */ n)=>new Promise(resolve=>{
            frees.push(()=>resolve(n));
        }) },
        fast: { echo: (/** @type {number} */ n)=>n },
    });
    const side = openLink(a, {});
    return { side, other, free: ()=>frees.shift()?.() };
};

/**
 * `count` calls answered one by one, each settled before the next.
 *
 * @param {ReturnType<typeof pair>} link @param {number} count
 */
const callMany = async({ side, other }, count)=>{
    let wrong = 0;
    for (let i = 0; i < count; i++)
    {
        side.call('fast', 'echo', [i]).then(n=>{
            wrong += n === i ? 0 : 1;
        });
        other.pump();
        side.pump();
        if ((i & 0xffff) === 0)
        {
            await Promise.resolve();
        }
    }
    await Promise.resolve();
    return wrong;
};

/** What `promise` settles with by `ms`, or 'pending'. @param {Promise<unknown>} promise @param {number} ms */
const within = (promise, ms)=>Promise.race([promise.then(value=>({ value }), error=>({ error })),
    new Promise(resolve=>setTimeout(()=>resolve('pending'), ms))]);

test('a call whose answer is slow keeps its id through a wrap: the call made where the count comes'
    + ' round again takes another, and each gets its own answer', async()=>{
    const link = pair();
    const held = link.side.call('slow', 'hold', [1]);
    link.other.pump();
    assert.equal(await callMany(link, WRAP), 0);
    // The count is back at the slow call's id.
    const next = link.side.call('fast', 'echo', [99]);
    link.other.pump();
    link.side.pump();
    link.free();
    await Promise.resolve();
    link.other.pump();
    link.side.pump();
    assert.deepEqual(await within(next, 1000), { value: 99 });
    assert.deepEqual(await within(held, 1000), { value: 1 });
    link.side.close();
    link.other.close();
});

test('a call whose time ran out keeps its id while its answer may still come: a call made where'
    + ' the count comes round again never takes that late answer', async()=>{
    const link = pair();
    const late = link.side.call('slow', 'hold', [1], 20);
    link.other.pump();
    assert.ok((await within(late, 2000)).error instanceof LinkNotAnswered);
    assert.equal(await callMany(link, WRAP), 0);
    const next = link.side.call('slow', 'hold', [99]);
    link.other.pump();
    // The late answer comes now, then the new call's.
    link.free();
    await Promise.resolve();
    link.other.pump();
    link.side.pump();
    assert.equal(await within(next, 50), 'pending');
    link.free();
    await Promise.resolve();
    link.other.pump();
    link.side.pump();
    assert.deepEqual(await within(next, 1000), { value: 99 });
    // Its answer come, the id is free again: the count goes round once more.
    assert.equal(await callMany(link, 0xfffff), 0);
    link.side.close();
    link.other.close();
});

test('a blocking ask that threw after its call went keeps its id while its answer may still'
    + ' come', async()=>{
    const link = pair();
    // In this thread the answer could only come on the event loop: the ask throws, its call gone.
    assert.throws(()=>link.side.ask('slow', 'hold', [1], 20), /answered nothing in place/);
    assert.equal(await callMany(link, WRAP), 0);
    const next = link.side.call('slow', 'hold', [99]);
    link.other.pump();
    link.free();
    await Promise.resolve();
    link.other.pump();
    link.side.pump();
    assert.equal(await within(next, 50), 'pending');
    link.free();
    await Promise.resolve();
    link.other.pump();
    link.side.pump();
    assert.deepEqual(await within(next, 1000), { value: 99 });
    link.side.close();
    link.other.close();
});

test('the ids held late are counted (`lateIds`): one held while its answer may come, let go as the'
    + ' answer comes, as the other side is opened anew, and at the side\'s end', async()=>{
    const identities = openIdentities({
        memory: new SharedArrayBuffer(identitiesBytes({ count: 4 })), at: 0,
        count: 4 });
    const { a, b } = createLinkMemory({ capacity: 1 << 16 });
    /** @type {(() => void)[]} */
    const frees = [];
    const handlers = { slow: { hold: (/** @type {number} */ n)=>new Promise(resolve=>{
        frees.push(()=>resolve(n));
    }) } };
    const there = identities.join();
    let other = openLink(b, handlers, { identity: there });
    const side = openLink(a, {});
    /** A call of `slow.hold` whose time runs out before it is answered. */
    const timedOut = async()=>{
        const call = side.call('slow', 'hold', [1], 10);
        other.pump();
        assert.ok((await within(call, 2000)).error instanceof LinkNotAnswered);
    };
    await timedOut();
    await timedOut();
    assert.equal(side.figures().lateIds, 2);
    // One answer comes late: its id is let go of.
    /** @type {() => void} */ (frees.shift())();
    await Promise.resolve();
    other.pump();
    side.pump();
    assert.equal(side.figures().lateIds, 1);
    // The other side opened anew answers nothing of the opening before.
    identities.gone(there.id);
    other = openLink(b, handlers, { identity: identities.join() });
    side.pump();
    assert.equal(side.figures().lateIds, 0);
    await timedOut();
    assert.equal(side.figures().lateIds, 1);
    side.close();
    assert.equal(side.figures().lateIds, 0);
    other.close();
});
