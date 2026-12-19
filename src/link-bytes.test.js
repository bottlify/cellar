/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Bytes over a link by where they lie: a view of the link's memory crosses as
 * its range, private bytes past `LEND_FROM` are lent through the stash and read
 * there in place, given back as the handler settles or kept until it gives
 * them back; a view of other shared memory is refused.
 */

import { afterEach } from 'node:test';
import { asOnAPage, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { LinkRecordRefused, createLinkMemory, linkBytes, openLink } from './link.js';
import { createMemory } from './memory.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { ringBytes } from './ring.js';

/** @type {Set<{ terminate?: () => any, close?: () => any }>} */
const left = new Set();
afterEach(async()=>{
    for (const each of left)
    {
        await (each.terminate?.() ?? each.close?.());
    }
    left.clear();
});
/** `openLink`, the side ended after the test. @type {typeof openLink} */
const open = (end, handlers, options)=>{
    const link = openLink(end, handlers, options);
    left.add(link);
    return link;
};

/** `count` bytes, each its index plus `seed`. @param {number} count @param {number} seed */
const bytesOf = (count, seed)=>Uint8Array.from({ length: count }, (_, k)=>(k + seed) & 255);

/**
 * A call of `side`, answered by `other` pumping in this thread.
 *
 * @param {any} side @param {any} other @param {string} method @param {any[]} args
 */
const callNow = async(side, other, method, args)=>{
    const answered = side.call('t', method, args);
    other.pump();
    side.pump();
    return answered;
};

test('a view of the link\'s memory crosses as its range: the other side reads it where it lies,'
    + ' writes made after included, in another thread', { timeout: 30000 }, async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16 });
    const worker = new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.module).then(({ openLink })=>{
            let kept;
            const link = openLink(workerData.end, { t: {
                take: view=>{ kept = view; return [view.constructor.name, view.byteOffset,
                    view.length, view.buffer === workerData.end.memory]; },
                read: ()=>Array.from(kept),
            } });
            parentPort.postMessage('ready');
            link.serve();
        });`, { eval: true, workerData: { module: new URL('./link.js', import.meta.url).href,
        end: b } });
    left.add(worker);
    await new Promise(resolve=>worker.once('message', resolve));
    const link = open(a, {});
    // The last bytes of the first ring's buffer: the link's memory, and none of its few records
    // reach them.
    const at = ringBytes({ capacity: 1 << 16 }) - 64;
    const view = new Int32Array(/** @type {SharedArrayBuffer} */ (a.memory), at, 4);
    view.set([1, 2, 3, 4]);
    assert.deepEqual(link.ask('t', 'take', [view]), ['Int32Array', at, 4, true]);
    view.set([5, 6, 7, 8]);
    assert.deepEqual(link.ask('t', 'read'), [5, 6, 7, 8], 'the same memory, not a copy');
    assert.equal(link.figures().copiedBytes, 0);
    assert.equal(link.figures().lentBytes, 0);
});

test('a view of the run\'s memory crosses as its range wherever it lies: clear of the stash, over'
    + ' its edge, and 55 MB over the whole link - never copied', async()=>{
    const MIB = 1024 * 1024;
    const memory = new SharedArrayBuffer(64 * MIB);
    const { a, b } = createLinkMemory({ capacity: 1 << 16, memory, at: 32 * MIB });
    /** @type {ArrayBufferView[]} */
    const seen = [];
    const other = open(b, { t: { m: (/** @type {ArrayBufferView} */ view)=>{
        seen.push(view);
        return view.byteLength;
    } } });
    const side = open(a, {});
    const stash = Math.min(a.lendOut.at, a.lendIn.at);
    /** @type {[number, number, string][]} */
    const views = [[0, MIB, 'clear of the stash'], [stash - 64, 128, 'over its first edge'],
        [MIB, 55 * MIB, '55 MB over the link']];
    for (const [at, length, what] of views)
    {
        const view = new Uint8Array(memory, at, length);
        assert.equal(await callNow(side, other, 'm', [view]), length, what);
        const got = /** @type {ArrayBufferView} */ (seen.at(-1));
        assert.ok(got.buffer === memory && got.byteOffset === at, `${what}: its range`);
    }
    assert.equal(side.figures().copiedBytes, 0, 'nothing copied');
    assert.equal(side.figures().lentBytes, 0, 'nothing lent');
    // Inside the stashes, a lend's bytes: lent again where they fit one, else refused, said.
    const stashes = new Uint8Array(memory, stash, 2 * a.lendOut.stash);
    await assert.rejects(callNow(side, other, 'm', [stashes]), /inside the stashes at \[\d+, \d+\)/);
    assert.equal(side.figures().copiedBytes, 0, 'never copied');
});

test('a view of shared memory the link cannot name is refused, never copied', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16 });
    const other = open(b, { t: { m: ()=>1 } });
    const side = open(a, {});
    const foreign = new Uint8Array(new SharedArrayBuffer(64));
    await assert.rejects(callNow(side, other, 'm', [foreign]), /cannot name/);
    await assert.rejects(callNow(side, other, 'm', [{ deep: [new DataView(foreign.buffer)] }]),
        /cannot name/);
    assert.equal(await callNow(side, other, 'm', [new Uint8Array(/** @type {SharedArrayBuffer} */ (a.memory), 0, 8)]), 1,
        'its own memory crosses');
});

test('a view of the run\'s memory made over another of its buffers crosses as its range: here one'
    + ' from before it grew; in JavaScriptCore, one a structured clone made apart', async()=>{
    const MIB = 1 << 20;
    const run = await createMemory({ memory: { hot: 16 * MIB, reserve: 64 * MIB } });
    const options = { capacity: 1 << 16 };
    const { a, b } = createLinkMemory({ ...options, memory: run.memory,
        at: run.place(linkBytes(options)) });
    /** @type {ArrayBufferView[]} */
    const seen = [];
    const other = open(b, { t: { m: (/** @type {ArrayBufferView} */ view)=>{
        seen.push(view);
        return view.byteLength;
    } } });
    const side = open(a, {});
    const before = run.memory.buffer;
    const at = run.place(65536);
    const older = new Uint8Array(before, at, 4096);
    const reaching = run.place(32 * MIB, { reaching: true });
    run.reach(reaching, 32 * MIB - 65536, 32 * MIB);
    assert.ok(run.memory.buffer !== before, 'the memory grew: a buffer of its own');
    assert.equal(await callNow(side, other, 'm', [older]), 4096);
    assert.equal(/** @type {ArrayBufferView} */ (seen.at(-1)).byteOffset, at, 'its range');
    assert.equal(side.figures().copiedBytes, 0, 'nothing copied');
    // Another run's memory is still not this one's.
    const foreign = await createMemory({ memory: { hot: 16 * MIB } });
    await assert.rejects(callNow(side, other, 'm', [new Uint8Array(foreign.memory.buffer,
        foreign.place(65536), 64)]), /cannot name/);
    foreign.close();
    run.close();
});

test('private bytes past the threshold are lent: written once, read in the stash, counted as'
    + ' lent; small ones copied, counted as copied; an answer\'s copied out', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16 });
    /** @type {Uint8Array[]} */
    const seen = [];
    const other = open(b, { t: { m: (/** @type {Uint8Array} */ v)=>{
        seen.push(v);
        return v;
    } } });
    const side = open(a, {});
    const big = bytesOf(5000, 3);
    const back = await callNow(side, other, 'm', [big]);
    assert.equal(seen[0].buffer, a.memory, 'read where it lies, in the link\'s memory');
    assert.deepEqual(back, big, 'the answer is the bytes');
    assert.ok(!(back.buffer instanceof SharedArrayBuffer), 'an answer\'s bytes are its own');
    assert.equal(side.figures().lent, 1);
    assert.equal(side.figures().lentBytes, 5000);
    assert.equal(side.figures().copiedBytes, 0);
    // The handler answered with the stash's own bytes: lent again the other way, not named.
    assert.equal(other.figures().lentBytes, 5000);
    await callNow(side, other, 'm', [bytesOf(100, 1)]);
    assert.equal(side.figures().copiedBytes, 100);
    assert.equal(side.figures().lent, 1);
});

test('a room is given back as its handler settles and taken by the next lend; a kept one outlives'
    + ' its handler, unchanged, until it is given back', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16 });
    /** @type {Uint8Array[]} */
    const seen = [];
    let keep = false;
    /** @type {(value?: any) => void} */
    let settle = ()=>{};
    /** @type {any} */
    let other;
    other = open(b, { t: {
        m: (/** @type {Uint8Array} */ v)=>{
            seen.push(v);
            if (keep)
            {
                assert.equal(other.keep(v), true);
            }
            return 0;
        },
        later: (/** @type {Uint8Array} */ v)=>{
            seen.push(v);
            return new Promise(resolve=>{
                settle = resolve;
            });
        },
    } });
    const side = open(a, {});
    await callNow(side, other, 'm', [bytesOf(3000, 1)]);
    await callNow(side, other, 'm', [bytesOf(3000, 2)]);
    assert.equal(seen[1].byteOffset, seen[0].byteOffset, 'the room given back is taken again');
    assert.equal(seen[0][0], 2, 'a view past its handler reads the next lend: not to be kept');
    keep = true;
    await callNow(side, other, 'm', [bytesOf(3000, 3)]);
    assert.equal(other.figures().kept, 1);
    keep = false;
    await callNow(side, other, 'm', [bytesOf(3000, 4)]);
    assert.notEqual(seen[3].byteOffset, seen[2].byteOffset, 'a kept room is not taken');
    assert.deepEqual(seen[2], bytesOf(3000, 3), 'a kept view keeps its bytes');
    assert.equal(other.giveBack(seen[2]), true);
    assert.equal(other.figures().kept, 0);
    assert.throws(()=>other.giveBack(seen[2]), /not kept/);
    assert.throws(()=>other.keep(seen[2]), /given back already/);
    assert.equal(other.keep(bytesOf(10, 0)), false, 'bytes of its own: nothing to keep');
    // An async handler holds its room until its promise settles.
    const answered = side.call('t', 'later', [bytesOf(3000, 5)]);
    other.pump();
    const pending = side.call('t', 'm', [bytesOf(3000, 6)]);
    other.pump();
    assert.notEqual(seen[5].byteOffset, seen[4].byteOffset, 'a room held while its handler runs');
    settle(0);
    await new Promise(resolve=>setImmediate(resolve));
    side.pump();
    await answered;
    await pending;
});

test('bytes with no room in the stash wait as a record waits for room: a side that cannot block'
    + ' sends them once the room is given back; a blocking one whose other side is in its thread'
    + ' and keeps the room fails, said',
{ timeout: 30000 }, async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16, stash: 4096 });
    /** @type {Uint8Array[]} */
    const seen = [];
    /** @type {any} */
    let other;
    other = open(b, { t: { m: (/** @type {Uint8Array} */ v)=>{
        seen.push(v);
        other.keep(v);
        return v[0];
    } } });
    const side = open(a, {});
    assert.equal(await callNow(side, other, 'm', [bytesOf(3000, 1)]), 1);
    const waiting = asOnAPage(()=>side.call('t', 'm', [bytesOf(3000, 2)]));
    other.pump();
    assert.equal(seen.length, 1, 'no room: not sent');
    asOnAPage(()=>side.pump());
    other.pump();
    assert.equal(seen.length, 1, 'still no room');
    other.giveBack(seen[0]);
    asOnAPage(()=>side.pump());
    other.pump();
    side.pump();
    assert.equal(await waiting, 2, 'sent once the room came');
    assert.deepEqual(seen[1], bytesOf(3000, 2), 'its bytes as they were when called');
    // The other side in this thread, its room kept: no wait could bring it.
    assert.throws(()=>side.ask('t', 'm', [bytesOf(3000, 3)], 50), /gave back no room/);
    other.giveBack(seen[1]);
    assert.equal(side.ask('t', 'm', [bytesOf(3000, 4)], 1000), 4, 'room: sent');
});

test('a call given up after it waited, its caller told, is not thrown again by a pump, an idle or'
    + ' a serve: counted and handed to onSendFailure', async()=>{
    // A ring and a stash of 4 KiB: two values of 3000 bytes never lie in the stash at
    // once, and copied into the record they pass what the other side gathers.
    const { a, b } = createLinkMemory({ capacity: 4096, stash: 4096 });
    /** @type {Uint8Array[]} */
    const seen = [];
    /** @type {any} */
    let other;
    other = open(b, { t: { m: (/** @type {Uint8Array} */ v)=>{
        seen.push(v);
        other.keep(v);
        return 1;
    } } });
    /** @type {unknown[]} */
    const handed = [];
    const side = open(a, {}, { onSendFailure: e=>void handed.push(e) });
    assert.equal(await callNow(side, other, 'm', [bytesOf(3000, 1)]), 1);
    // The stash holds the first value's room: the call waits for it, kept for a pump.
    let told = 0;
    const refused = asOnAPage(()=>side.call('t', 'm', [bytesOf(3000, 2), bytesOf(3000, 3)]))
        .catch(e=>{
            told++;
            return e;
        });
    other.giveBack(seen[0]);
    // Its bytes found never to lie in the stash at once, the record too long: given up here.
    assert.doesNotThrow(()=>asOnAPage(()=>side.pump()), 'the pump throws nothing');
    const e = await refused;
    assert.ok(e instanceof LinkRecordRefused, String(e));
    assert.equal(told, 1, 'its caller told once');
    assert.equal(side.figures().sendFailures, 1, 'counted');
    assert.deepEqual(handed, [e], 'handed on');
    assert.doesNotThrow(()=>side.pump(), 'nor the next');
    assert.doesNotThrow(()=>side.idle(0), 'nor an idle');
    const serving = side.serve();
    side.close();
    await serving;
    assert.equal(side.figures().sendFailures, 1);
});

test('a value whose bytes found room in the stash for some and not all gives back what it took'
    + ' before it waits: the whole stash is free once all is read', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16, stash: 8192 });
    /** @type {Uint8Array[]} */
    let kept = [];
    let keeping = true;
    /** @type {any} */
    let other;
    other = open(b, { t: { m: (/** @type {Uint8Array[]} */ ...values)=>{
        if (keeping)
        {
            kept = values;
            values.forEach(value=>other.keep(value));
        }
        return values.map(value=>value[1]);
    } } });
    const side = open(a, {});
    // Half the stash kept: of the next two, the first finds a room, the second none.
    assert.deepEqual(await callNow(side, other, 'm', [bytesOf(3000, 1)]), [2]);
    keeping = false;
    const waiting = asOnAPage(()=>side.call('t', 'm', [bytesOf(1500, 2), bytesOf(3000, 3)]));
    other.pump();
    other.giveBack(kept[0]);
    asOnAPage(()=>side.pump());
    other.pump();
    side.pump();
    assert.deepEqual(await waiting, [3, 4]);
    assert.equal(await callNow(side, other, 'm', [bytesOf(8192, 5)]).then(got=>got[0]), 6,
        'the whole stash lent at once: nothing of it lost');
});

test('a receiver said gone while it keeps a room is repaired: the room comes back to the stash',
    { timeout: 30000 }, async()=>{
        const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 8 })), at: 0,
            count: 8 };
        const table = openIdentities({ ...ids, boundMs: 5 });
        const { a, b } = createLinkMemory({ capacity: 1 << 16, stash: 8192 });
        const worker = new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        Promise.all([import(workerData.link), import(workerData.identity)])
            .then(([{ openLink }, { openIdentities }])=>{
                const identity = openIdentities(workerData.ids).join();
                const link = openLink(workerData.end, { t: { m: view=>{
                    link.keep(view);
                    parentPort.postMessage('kept');
                    return identity.id;
                } } }, { identity });
                parentPort.postMessage(identity.id);
                link.serve();
            });`, { eval: true, workerData: { link: new URL('./link.js', import.meta.url).href,
            identity: new URL('./identity.js', import.meta.url).href, ids, end: b } });
        left.add(worker);
        const id = await new Promise(resolve=>worker.once('message', resolve));
        const side = open(a, {}, { identity: table.join() });
        const kept = new Promise(resolve=>worker.once('message', resolve));
        assert.equal(side.ask('t', 'm', [bytesOf(6000, 1)]), id);
        await kept;
        await worker.terminate();
        left.delete(worker);
        assert.equal(table.gone(/** @type {number} */ (id)), true);
        // The side taken over by a thread of this one: the whole stash is free to lend.
        const again = open(b, { t: { m: (/** @type {Uint8Array} */ v)=>v.length } },
            { identity: table.join() });
        assert.equal(await callNow(side, again, 'm', [bytesOf(8192, 2)]), 8192);
    });

test('a serve asleep with bytes waiting for room in the stash wakes when the other side gives the'
    + ' room back, in another thread', { timeout: 30000 }, async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16, stash: 4096 });
    const worker = new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.module).then(({ openLink })=>{
            let kept = null;
            const link = openLink(workerData.end, { t: { m: view=>{
                if (kept === null)
                {
                    kept = view;
                    link.keep(view);
                }
                return view[0];
            } } });
            parentPort.on('message', ()=>link.giveBack(kept));
            parentPort.postMessage('ready');
            link.serve();
        });`, { eval: true, workerData: { module: new URL('./link.js', import.meta.url).href,
        end: b } });
    left.add(worker);
    await new Promise(resolve=>worker.once('message', resolve));
    const side = open(a, {});
    const served = side.serve();
    assert.equal(await side.call('t', 'm', [bytesOf(3000, 1)]), 1);
    const waiting = asOnAPage(()=>side.call('t', 'm', [bytesOf(3000, 2)]));
    // Asleep on its bell, the record held for room: only the room given back wakes it.
    await new Promise(resolve=>setTimeout(resolve, 50));
    worker.postMessage('give');
    assert.equal(await waiting, 2);
    side.close();
    await served;
});

test('a typed array of any kind past the threshold is lent as its kind, kept by its view; an'
    + ' answer\'s comes back its own, of its kind; a failure crosses of its built-in kind',
async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16 });
    /** @type {any[]} */
    const seen = [];
    /** @type {any} */
    let other;
    other = open(b, { t: {
        m: (/** @type {any} */ v)=>{
            seen.push(v);
            other.keep(v);
            return v;
        },
        fail: ()=>{
            throw Object.assign(/** @type {any} */ (new TypeError('bad')), { code: 3 });
        },
    } });
    const side = open(a, {});
    const values = Float64Array.from({ length: 1000 }, (_, k)=>k / 8);
    const back = await callNow(side, other, 'm', [values]);
    assert.ok(seen[0] instanceof Float64Array && seen[0].buffer === a.memory, 'lent, its kind');
    assert.deepEqual(back, values);
    assert.ok(back instanceof Float64Array && !(back.buffer instanceof SharedArrayBuffer));
    assert.equal(other.figures().kept, 1, 'kept by its own view');
    assert.equal(other.giveBack(seen[0]), true);
    const data = new DataView(new ArrayBuffer(4096));
    data.setFloat32(100, 1.5, true);
    await callNow(side, other, 'm', [data]);
    assert.ok(seen[1] instanceof DataView && seen[1].getFloat32(100, true) === 1.5);
    // An ArrayBuffer comes back one of its own: copied, never a view of the stash.
    await callNow(side, other, 'm', [new ArrayBuffer(5000)]);
    assert.ok(seen[2] instanceof ArrayBuffer && seen[2].byteLength === 5000);
    const failed = await callNow(side, other, 'fail', []).then(()=>null, e=>e);
    assert.ok(failed instanceof TypeError);
    assert.deepEqual([failed.message, /** @type {any} */ (failed).code], ['bad', 3]);
});

test('a value whose bytes could never all be in the stash at once crosses copied, never waiting'
    + ' on its own lends: tell, tellAsync, call and an answer, in one thread', { timeout: 10000 },
async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16, stash: 4096 });
    /** @type {any[][]} */
    const seen = [];
    const other = open(b, { t: {
        m: (/** @type {Uint8Array[]} */ ...values)=>{
            seen.push(values.map(value=>Array.from(value.subarray(0, 2)).concat(value.length)));
        },
        back: (/** @type {number[]} */ ...lengths)=>lengths.map((n, k)=>bytesOf(n, k)),
    } });
    const side = open(a, {});
    const expect = (/** @type {number[]} */ lengths, /** @type {number} */ seed)=>lengths.map(
        (n, k)=>[(k + seed) & 255, (k + seed + 1) & 255, n]);
    const valuesOf = (/** @type {number[]} */ lengths, /** @type {number} */ seed)=>lengths.map(
        (n, k)=>bytesOf(n, k + seed));
    // The audit's case: two of the stash's whole size each.
    const told = side.tellAsync('t', 'm', valuesOf([4096, 4096], 1));
    other.pump();
    await told;
    assert.deepEqual(seen.shift(), expect([4096, 4096], 1));
    assert.equal(side.figures().copiedBytes, 8192, 'copied, counted so');
    // Mixed sizes summing past the stash, each of them lendable alone.
    side.tell('t', 'm', valuesOf([1500, 3000, 1024], 2));
    other.pump();
    assert.deepEqual(seen.shift(), expect([1500, 3000, 1024], 2));
    assert.deepEqual(await callNow(side, other, 'm', valuesOf([2048, 2049], 3)), undefined);
    assert.deepEqual(seen.shift(), expect([2048, 2049], 3));
    assert.deepEqual((await callNow(side, other, 'back', [4096, 1100, 3000]))
        .map((/** @type {Uint8Array} */ v)=>[v[0], v[1], v.length]), expect([4096, 1100, 3000], 0),
    'an answer the same way');
    // What follows is not held behind them; one that fits is lent, as before.
    const lent = side.figures().lent;
    side.tell('t', 'm', valuesOf([3000], 4));
    other.pump();
    assert.deepEqual(seen.shift(), expect([3000], 4));
    assert.equal(side.figures().lent, lent + 1);
});

test('a value whose bytes could never all be in the stash at once crosses copied across a worker:'
    + ' tell, tellAsync, a blocking call and an answer, in order with what follows',
{ timeout: 30000 }, async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16, stash: 4096 });
    const worker = new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.module).then(({ openLink })=>{
            const got = [];
            const link = openLink(workerData.end, { t: {
                m: (...values)=>{ got.push(values.map(v=>[v[0], v[v.length - 1], v.length])); },
                back: (...lengths)=>lengths.map(n=>new Uint8Array(n).fill(n & 255)),
                got: ()=>got.splice(0),
            } });
            parentPort.postMessage('ready');
            link.serve();
        });`, { eval: true, workerData: { module: new URL('./link.js', import.meta.url).href,
        end: b } });
    left.add(worker);
    await new Promise(resolve=>worker.once('message', resolve));
    const side = open(a, {});
    const filled = (/** @type {number[]} */ lengths)=>lengths.map(n=>new Uint8Array(n).fill(n & 255));
    const said = (/** @type {number[]} */ lengths)=>lengths.map(n=>[n & 255, n & 255, n]);
    await side.tellAsync('t', 'm', filled([4096, 4096]));
    side.tell('t', 'm', filled([1100, 3000, 2000]));
    assert.equal(side.ask('t', 'm', filled([2048, 2049])), undefined);
    await side.tellAsync('t', 'm', filled([3000]));
    side.tell('t', 'm', filled([4096, 1024]));
    assert.deepEqual(side.ask('t', 'back', [4096, 1500, 2500]).map(
        (/** @type {Uint8Array} */ v)=>[v[0], v[v.length - 1], v.length]), said([4096, 1500, 2500]));
    assert.deepEqual(side.ask('t', 'got'), [[4096, 4096], [1100, 3000, 2000], [2048, 2049], [3000],
        [4096, 1024]].map(said));
});

test('a record waiting for room in the stash holds none of it, and one behind it takes none: both'
    + ' go once the room held by what was sent comes back', { timeout: 10000 }, async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16, stash: 8192 });
    /** @type {any[]} */
    const seen = [];
    /** @type {any} */
    let kept = null;
    /** @type {any} */
    let other;
    other = open(b, { t: { m: (/** @type {Uint8Array[]} */ ...values)=>{
        if (kept === null)
        {
            kept = values[0];
            other.keep(kept);
        }
        seen.push(values.map(value=>value[0]));
    } } });
    const side = open(a, {});
    side.tell('t', 'm', [bytesOf(3000, 1)]);
    other.pump();
    const lent = side.figures().lent;
    // Half the stash kept: the first needs all of it, the second the half that is free.
    const first = side.tellAsync('t', 'm', [bytesOf(3000, 2), bytesOf(3000, 3)]);
    const second = side.tellAsync('t', 'm', [bytesOf(3000, 4)]);
    other.pump();
    side.pump();
    assert.equal(side.figures().lent, lent, 'nothing lent while they wait');
    other.giveBack(kept);
    for (let k = 0; k < 4; k++)
    {
        side.pump();
        other.pump();
    }
    await first;
    await second;
    assert.deepEqual(seen, [[1], [2, 3], [4]]);
    assert.equal(side.figures().lent, lent + 3);
    assert.equal(side.figures().copiedBytes, 0, 'lent, not copied: they fit once the room came');
});

test('a side lends private bytes from its lendFrom up and copies smaller ones; Infinity copies them'
    + ' all; a threshold that is no whole number from 1 is refused', async()=>{
    /** @type {[number, number, boolean][]} */
    const cases = [[1, 16, true], [Infinity, 65536, false], [4096, 4095, false],
        [4096, 4096, true]];
    for (const [lendFrom, length, lent] of cases)
    {
        const { a, b } = createLinkMemory({ capacity: 1 << 18 });
        const other = open(b, { t: { sum: (/** @type {Uint8Array} */ bytes)=>bytes
            .reduce((s, v)=>s + v, 0) } });
        const side = open(a, {}, { lendFrom });
        const bytes = bytesOf(length, 3);
        const answered = side.call('t', 'sum', [bytes]);
        other.pump();
        side.pump();
        assert.equal(await answered, bytes.reduce((s, v)=>s + v, 0));
        const { lent: lends, copiedBytes } = side.figures();
        assert.deepEqual([lends, copiedBytes], lent ? [1, 0] : [0, length],
            `${lendFrom}, ${length}`);
    }
    const { a } = createLinkMemory({ capacity: 1 << 12 });
    for (const lendFrom of [0, -1, 1.5, NaN, '1024'])
    {
        assert.throws(()=>openLink(a, {}, { lendFrom: /** @type {any} */ (lendFrom) }), RangeError);
    }
});

test('a Buffer waiting for room in the stash crosses as it was when sent, whatever its owner'
    + ' writes into it after', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16, stash: 4096 });
    /** @type {number[][]} */
    const seen = [];
    /** @type {Uint8Array[]} */
    const views = [];
    /** @type {any} */
    let other;
    other = open(b, { t: { m: (/** @type {Uint8Array} */ v)=>{
        seen.push([v[0], v[2999]]);
        views.push(v);
        other.keep(v);
    } } });
    const side = open(a, {});
    // One scratch Buffer, reused: the first fills the stash, the second waits with a copy.
    const scratch = Buffer.alloc(3000, 1);
    side.tell('t', 'm', [scratch]);
    other.pump();
    scratch.fill(2);
    const second = side.tellAsync('t', 'm', [scratch]);
    scratch.fill(9);
    other.pump();
    assert.equal(seen.length, 1, 'no room: not sent');
    other.giveBack(views[0]);
    side.pump();
    other.pump();
    await second;
    assert.deepEqual(seen, [[1, 1], [2, 2]], 'each as it was when sent');
});

test('bytes kept for the stash count as unsent: a side holding its limit in them refuses the next'
    + ' call, and gives the count back as they go', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16, stash: 4096 });
    /** @type {Uint8Array[]} */
    const views = [];
    /** @type {any} */
    let other;
    other = open(b, { t: { m: (/** @type {Uint8Array} */ v)=>{
        views.push(v);
        other.keep(v);
        return v[0];
    } } });
    const side = open(a, {}, { unsentLimit: 1024 });
    assert.equal(await callNow(side, other, 'm', [bytesOf(3000, 1)]), 1);
    // The stash is full: the next call's bytes wait in a copy of this side's own.
    const waiting = asOnAPage(()=>side.call('t', 'm', [bytesOf(3000, 2)]));
    assert.ok(side.figures().unsentBytesPeak >= 3000, `${side.figures().unsentBytesPeak} counted`);
    await assert.rejects(asOnAPage(()=>side.call('t', 'm', [bytesOf(10, 3)])),
        (/** @type {any} */ e)=>e.name === 'LinkNotSent' && /bytes wait/.test(e.message),
        'refused: the limit is held in bytes waiting for the stash');
    other.giveBack(views[0]);
    asOnAPage(()=>side.pump());
    other.pump();
    side.pump();
    assert.equal(await waiting, 2);
    assert.equal(await callNow(side, other, 'm', [bytesOf(10, 4)]), 4, 'given back as they went');
    // A call whose time ran out waiting for the stash gives its copy's count back too.
    const timed = asOnAPage(()=>side.call('t', 'm', [bytesOf(3000, 5)], 20));
    other.pump();
    await assert.rejects(timed, (/** @type {any} */ e)=>e.name === 'LinkNotSent');
    asOnAPage(()=>side.pump());
    const after = asOnAPage(()=>side.call('t', 'm', [bytesOf(10, 6)]));
    other.pump();
    side.pump();
    assert.equal(await after, 6, 'not refused: the timed-out copy no longer counts');
});
