/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A record longer than the other side gathers one in, placed in a range of the
 * sending side's arena and named in the ring: read where it lies, its range given
 * back once read. With no arena, or one with no room, refused, saying why.
 */

import { Worker } from 'node:worker_threads';
import { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { replacing, test } from './test.fixture.js';
import { createArena } from './arena.js';
import { encodeValue } from './codec.js';
import { LinkClosed, LinkRecordRefused, createLinkMemory, linkBytes, openLink } from './link.js';
import { tableOf } from './identity.fixture.js';
import { regionArena } from './link-placed.fixture.js';

/** @type {Set<{ close: () => any }>} */
const left = new Set();
afterEach(()=>{
    for (const each of left)
    {
        each.close();
    }
    left.clear();
});
/** `openLink`, the side ended after the test. @type {typeof openLink} */
const open = (end, handlers, options)=>{
    const link = openLink(end, handlers, options);
    left.add(link);
    return link;
};

/** A ring of 4 KiB, a place of 8 KiB to gather in: every value here is far past both. */
const SHAPE = { capacity: 4096, gather: 8192 };

/**
 * A link placed in a memory of an arena's, and a region of it for each side's own.
 *
 * @param {number} [region]  each side's region's bytes
 */
const linkInArena = (region = 12 << 20)=>{
    const arena = createArena({ most: 2 * region + (4 << 20) });
    const ends = createLinkMemory({ ...SHAPE, memory: arena.memory,
        at: arena.take(linkBytes(SHAPE)) });
    return { ends, memory: arena.memory,
        forA: regionArena(arena.memory, arena.take(region), region),
        forB: regionArena(arena.memory, arena.take(region), region) };
};

/**
 * `promise` settled, both sides pumped meanwhile in this thread.
 *
 * @template T @param {Promise<T>} promise @param {{ pump: () => number }[]} sides
 * @returns {Promise<T>}
 */
const settled = async(promise, sides)=>{
    const state = { done: false };
    promise.then(()=>{
        state.done = true;
    }, ()=>{
        state.done = true;
    });
    for (let turn = 0; !state.done && turn < 1000; turn++)
    {
        for (const side of sides)
        {
            side.pump();
        }
        await null;
    }
    return promise;
};

/** `count` bytes of a pattern. @param {number} count @param {number} seed */
const bytesOf = (count, seed)=>Uint8Array.from({ length: count }, (_, k)=>(k * 31 + seed) & 255);
/** An object of `keys` strings of `length` units, some past ASCII. @param {number} keys @param {number} length */
const textsOf = (keys, length)=>Object.fromEntries(Array.from({ length: keys },
    (_, k)=>[`key ${k}`, `${k} é ${'abcdefgh'.repeat(length / 8)}`.slice(0, length)]));

test('a string that fits the gather needs no arena even with a cold encoder', ()=>{
    const { ends, forA } = linkInArena(4096);
    /** @type {string[]} */
    const got = [];
    const a = open(ends.a, {}, { arena: forA });
    const b = open(ends.b, { t: { m: (/** @type {string} */ value)=>void got.push(value) } });
    for (const text of ['x'.repeat(5000), 'é'.repeat(3000), '界'.repeat(3000) + '\ud800'])
    {
        a.tell('t', 'm', [text]);
        b.pump();
        a.pump();
        assert.equal(got.pop(), text);
        assert.equal(forA.takes(), 0);
    }
    assert.throws(()=>a.tell('t', 'm', ['界'.repeat(3000)]), LinkRecordRefused);
    assert.equal(forA.held(), 0);
});

test('a sender closing before the last drain holds the record until it is read', async()=>{
    const { ends, forA, memory } = linkInArena(65536);
    const a = open(ends.a, {}, { arena: forA });
    /** @type {string[]} */
    const got = [];
    const b = open(ends.b, { t: { m: (/** @type {string} */ value)=>void got.push(value) } });
    const text = 'x'.repeat(10000);
    a.tell('t', 'm', [text]);
    const size = forA.held();
    assert.ok(size > 0);
    const released = a.whenReleased();
    a.close();
    a.close();
    assert.equal(a.whenReleased(), released);
    assert.equal(forA.held(), size);
    const next = forA.take(128);
    assert.ok(next >= 0);
    new Uint8Array(memory.buffer, next, 128).fill(42);
    b.pump();
    assert.deepEqual(got, [text]);
    await released;
    assert.equal(a.whenReleased(), null);
    assert.equal(forA.held(), 128);
    forA.give(next, 128);
});

test('both sides close with unread placements and neither needs to pump', async()=>{
    const { ends, forA, forB } = linkInArena(65536);
    const a = open(ends.a, {}, { arena: forA });
    const b = open(ends.b, {}, { arena: forB });
    a.tell('t', 'm', ['x'.repeat(10000)]);
    b.tell('t', 'm', ['y'.repeat(10000)]);
    assert.ok(forA.held() > 0 && forB.held() > 0);
    a.close();
    b.close();
    await Promise.all([a.whenReleased(), b.whenReleased()]);
    assert.equal(forA.held(), 0);
    assert.equal(forB.held(), 0);
});

test('a repaired reader cannot keep the sender waiting for unread placements', async()=>{
    const { ends, forA } = linkInArena(65536);
    const ids = tableOf(2);
    const reader = ids.join();
    const a = open(ends.a, {}, { arena: forA, identity: ids.join() });
    open(ends.b, {}, { identity: reader });
    a.tell('t', 'm', ['x'.repeat(10000)]);
    a.close();
    assert.ok(forA.held() > 0);
    ids.gone(reader.id);
    await a.whenReleased();
    assert.equal(forA.held(), 0);
});

test('a placed record sent before the peer opens is reclaimed at close', ()=>{
    const { ends, forA } = linkInArena(65536);
    const a = open(ends.a, {}, { arena: forA });
    a.tell('t', 'm', ['x'.repeat(10000)]);
    assert.ok(forA.held() > 0);
    a.close();
    assert.equal(a.whenReleased(), null);
    assert.equal(forA.held(), 0);
});

test('values far longer than the other side gathers cross placed in the sender\'s arena, whole and'
    + ' equal both ways, and every range is given back once read', async()=>{
    const { ends, forA, forB } = linkInArena();
    const a = open(ends.a, {}, { arena: forA });
    const b = open(ends.b, { t: {
        echo: (/** @type {unknown} */ value)=>value,
        fail: ()=>{
            throw new TypeError('f'.repeat(100_000));
        },
    } }, { arena: forB });
    const big = bytesOf(2_200_000, 7);
    assert.deepEqual(await settled(a.call('t', 'echo', [big]), [b, a]), big, '2.2 MB and back');
    const texts = textsOf(50, 10_000);
    assert.deepEqual(await settled(a.call('t', 'echo', [texts]), [b, a]), texts,
        '500 KB of strings and back');
    // A failure takes the same path: whole, not cut.
    await assert.rejects(settled(a.call('t', 'fail', []), [b, a]), (/** @type {any} */ e)=>
        e instanceof TypeError && e.message.length === 100_000);
    b.pump();
    assert.equal(a.figures().placed, 2, 'the calls placed');
    assert.ok(a.figures().placedBytes > 2_700_000);
    assert.equal(b.figures().placed, 3, 'the answers and the failure placed');
    assert.equal(forA.held(), 0, 'every range of the calls given back');
    assert.equal(forB.held(), 0, 'every range of the answers given back');
    assert.ok(forA.takes() >= 2 && forB.takes() >= 3, 'taken');
});

test('a call told is placed as any other, its bytes the stash lends lent beside it', ()=>{
    const { ends, forA, forB } = linkInArena();
    /** @type {unknown[]} */
    const got = [];
    const a = open(ends.a, {}, { arena: forA });
    const b = open(ends.b, { t: { m: (/** @type {unknown} */ value)=>void got.push(value) } },
        { arena: forB });
    // Bytes the stash lends, beside a string the place cannot gather: the lends go
    // through the stash, the record with their names placed.
    const value = { lent: bytesOf(4096, 1), text: 't'.repeat(50_000) };
    a.tell('t', 'm', [value]);
    b.pump();
    a.pump();
    assert.equal(got.length, 1);
    const [came] = /** @type {any[]} */ (got);
    assert.deepEqual(new Uint8Array(came.lent), value.lent);
    assert.equal(came.text, value.text);
    assert.equal(a.figures().lent, 1, 'lent through the stash');
    assert.equal(forA.held(), 0, 'given back once read');
});

test('with no arena, a record longer than the other side gathers is refused at the sender,'
    + ' naming the option; nothing of it goes', async()=>{
    const { ends } = linkInArena(1 << 16);
    /** @type {unknown[]} */
    const got = [];
    const a = open(ends.a, {});
    const b = open(ends.b, { t: { m: (/** @type {unknown} */ value)=>void got.push(value) } });
    const sent = a.figures().sent;
    assert.throws(()=>a.tell('t', 'm', ['x'.repeat(20_000)]), (/** @type {any} */ e)=>
        e instanceof LinkRecordRefused && e instanceof RangeError
        && e.name === 'LinkRecordRefused' && e.length > 20_000 && e.exact && e.limit === 8192
        && /a record of \d+ bytes, longer than the 8192 .*openLink's arena/.test(e.message));
    await assert.rejects(a.call('t', 'm', [bytesOf(300_000, 0)]), (/** @type {any} */ e)=>
        e instanceof LinkRecordRefused && e.length > 300_000 && /openLink's arena/.test(e.message));
    b.pump();
    assert.deepEqual(got, [], 'nothing came');
    assert.ok(a.figures().sent - sent <= 1, 'but the method\'s name');
});

test('a record refused in the middle names its whole length, nothing more taken, lent or grown for'
    + ' it; one with no end in reach, or that fails further on, a bound below', async()=>{
    const { ends, forA } = linkInArena(1 << 20);
    const a = open(ends.a, {}, { arena: forA });
    /** @param {unknown} value */
    const refusal = value=>{
        /** @type {any} */
        let got = null;
        try
        {
            a.tell('t', 'm', [value]);
        }
        catch (e){
            got = e;
        }
        assert.ok(got instanceof LinkRecordRefused, String(got));
        assert.equal(forA.held(), 0);
        return got;
    };
    let read = 0;
    const parts = ()=>[1.5, 'é界'.repeat(1000), '\ud800x', new Map([[1, new Set([null])]]),
        new TypeError('t', { cause: 2 }), new Float64Array(40), true, undefined, { get k(){
            return ++read;
        } }];
    const small = encodeValue(['t', 'm', [parts()]]).length;
    const filler = bytesOf(1_100_000, 0);
    const whole = refusal([filler, ...parts()]);
    assert.equal(whole.exact, true);
    const alone = refusal([filler]);
    assert.equal(whole.length - alone.length, small - encodeValue(['t', 'm', [[]]]).length);
    assert.equal(read, 2, 'each read once an encode');
    // Two of each level in each: 2 ** 60 values, which no walk ends.
    let deep = /** @type {unknown[]} */ ([]);
    for (let level = 0; level < 60; level++)
    {
        deep = [deep, deep];
    }
    const started = performance.now();
    const endless = refusal([filler, deep]);
    assert.ok(performance.now() - started < 200);
    assert.equal(refusal([filler, 'z'.repeat(1 << 20)]).exact, false, 'nor a long string');
    assert.ok(!endless.exact && endless.length >= 1_100_000);
    assert.equal(refusal([filler, ()=>1]).exact, false, 'what cannot cross further on');
});

test('an arena with no room refuses the record, naming the arena\'s cause, and the link goes on',
    async()=>{
        const { ends, forA, forB } = linkInArena(1 << 20);
        const a = open(ends.a, {}, { arena: forA });
        const b = open(ends.b, { t: { echo: (/** @type {unknown} */ value)=>value } },
            { arena: forB });
        await assert.rejects(settled(a.call('t', 'echo', [bytesOf(3_000_000, 0)]), [b, a]),
            (/** @type {any} */ e)=>e instanceof LinkRecordRefused && e.exact && e.limit === 8192
                && e.length > 3_000_000 && e.length < 3_000_100
                && /a record of \d+ bytes, .*: the arena has no room for \d+ bytes/
                    .test(e.message));
        assert.equal(forA.held(), 0, 'what it took on the way given back');
        assert.equal(await settled(a.call('t', 'echo', [5]), [b, a]), 5, 'the next call answered');
        const fits = 'y'.repeat(200_000);
        assert.equal(await settled(a.call('t', 'echo', [fits]), [b, a]), fits,
            'one the arena holds placed');
        assert.equal(a.figures().placed, 1);
    });

test('an arena over another memory than the link\'s is refused at the opening, saying so', ()=>{
    const { ends } = linkInArena(1 << 16);
    const other = createArena({ most: 1 << 20 });
    assert.throws(()=>openLink(ends.a, {}, { arena: other }),
        /an arena over another memory than the link's own \(end\.memory\)/);
    // The side was not taken: it opens.
    open(ends.a, {});
});

test('a sender waiting for repair is woken without a timed bell', async()=>{
    const { ends, forA } = linkInArena(65536);
    const ids = tableOf(2);
    const reader = ids.join();
    const a = open(ends.a, {}, { arena: forA, identity: ids.join() });
    open(ends.b, {}, { identity: reader });
    a.tell('t', 'm', ['x'.repeat(10000)]);
    const done = a.whenReleased();
    const wait = /** @type {any} */ (Atomics).waitAsync;
    /** @type {unknown[]} */
    const deadlines = [];
    replacing(Atomics, 'waitAsync', (/** @type {any[]} */ ...args)=>{
        deadlines.push(args[3]);
        return wait(...args);
    }, ()=>a.close());
    assert.ok(forA.held() > 0);
    ids.gone(reader.id);
    await done;
    assert.ok(deadlines.length > 0);
    assert.ok(deadlines.every(deadline=>deadline === undefined));
    assert.equal(forA.held(), 0);
});

test('release failure reports once and retry never gives a successful range twice', async()=>{
    const { ends, forA } = linkInArena(131072);
    const give = forA.give;
    let calls = 0;
    forA.give = (at, length)=>{
        if (++calls === 2)
        {
            throw new Error('test release');
        }
        give(at, length);
    };
    /** @type {unknown[]} */
    const errors = [];
    /** @type {() => void} */
    let reported = ()=>{};
    const failed = new Promise(resolve=>{ reported = ()=>resolve(null); });
    const a = open(ends.a, {}, { arena: forA, onReleaseFailure: e=>{
        errors.push(e);
        reported();
    } });
    const b = open(ends.b, {});
    for (let i = 0; i < 3; i++)
    {
        a.tell('t', 'm', ['x'.repeat(10000)]);
    }
    a.close();
    b.close();
    await failed;
    await a.whenReleased();
    assert.equal(errors.length, 1);
    assert.match(String(errors[0]), /test release/);
    assert.equal(forA.held(), 0);
    assert.equal(calls, 4);
});

test('a terminated anonymous peer needs an explicit host confirmation', async t=>{
    const { ends, forA } = linkInArena(65536);
    const a = open(ends.a, {}, { arena: forA });
    const worker = new Worker(`
        const { workerData: w, parentPort } = require('node:worker_threads');
        import(w.api).then(api=>{
            api.openLink(w.end);
            parentPort.postMessage(true);
            parentPort.on('message', ()=>{});
        });
    `, { eval: true, workerData: { end: ends.b,
        api: new URL('./index.js', import.meta.url).href } });
    t.after(async()=>{ await worker.terminate(); });
    await new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    });
    a.tell('t', 'm', ['x'.repeat(10000)]);
    const done = a.whenReleased();
    assert.equal(a.peerTerminated(), false);
    a.close();
    assert.ok(forA.held() > 0);
    await worker.terminate();
    assert.equal(a.peerTerminated(), true);
    await done;
    assert.equal(a.peerTerminated(), false);
    assert.equal(forA.held(), 0);
});

test('closing as a reader takes its end cannot publish an opening over returned bytes', async()=>{
    const { ends, forA } = linkInArena(65536);
    const a = open(ends.a, {}, { arena: forA });
    a.tell('t', 'm', ['x'.repeat(10000)]);
    const done = a.whenReleased();
    const swap = Atomics.compareExchange;
    let raced = false;
    replacing(Atomics, 'compareExchange', (/** @type {any[]} */ ...args)=>{
        const was = /** @type {any} */ (swap)(...args);
        if (!raced && args[2] === 0 && args[3] < 0 && was === 0)
        {
            raced = true;
            a.close();
            assert.ok(forA.held() > 0);
        }
        return was;
    }, ()=>assert.throws(()=>open(ends.b), LinkClosed));
    assert.ok(raced);
    await done;
    assert.equal(forA.held(), 0);
});

test('a sender without identities can confirm an identified reader has stopped', async t=>{
    const { ends, forA } = linkInArena(65536);
    const a = open(ends.a, {}, { arena: forA });
    const worker = new Worker(`
        const { workerData: w, parentPort } = require('node:worker_threads');
        import(w.api).then(api=>{
            const ids = api.openIdentities({ memory: new SharedArrayBuffer(256), at: 0, count: 2 });
            api.openLink(w.end, {}, { identity: ids.join() });
            parentPort.postMessage(true);
            parentPort.on('message', ()=>{});
        });
    `, { eval: true, workerData: { end: ends.b,
        api: new URL('./index.js', import.meta.url).href } });
    t.after(async()=>{ await worker.terminate(); });
    await new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    });
    a.tell('t', 'm', ['x'.repeat(10000)]);
    a.close();
    assert.ok(forA.held() > 0);
    await worker.terminate();
    assert.equal(a.peerTerminated(), true);
    await a.whenReleased();
    assert.equal(forA.held(), 0);
});
