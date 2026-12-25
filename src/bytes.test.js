/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { alignDown, alignUp, bufferReaching, bytesOf, isBufferOf, joinWords, reaches,
    viewReaching, viewsTo, zero } from './bytes.js';
import { newMemory } from './memory64.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { PAGE_BYTES, openPages, pageArena } from './pages.js';
import { identity } from './identity.fixture.js';

test('bytes over a buffer that cannot grow are copied as they are, nothing made for them', ()=>{
    const plain = new Uint8Array(8);
    const shared = new Uint8Array(new SharedArrayBuffer(8));
    const numbers = [1, 2, 3];
    assert.equal(bytesOf(plain, 'test'), plain);
    assert.equal(bytesOf(shared, 'test'), shared);
    assert.equal(bytesOf(numbers, 'test'), numbers);
    // Only a view another thread can grow is cut to a view of its own.
    const growing = new Uint8Array(new /** @type {any} */ (SharedArrayBuffer)(8, { maxByteLength: 64 }));
    const taken = bytesOf(growing, 'test');
    assert.notEqual(taken, growing);
    assert.equal(taken.length, 8);
});

test('bytes are a view of one-byte elements or an array of integers from 0 to 255;'
    + ' nothing else passes as bytes', ()=>{
    for (const bytes of [Uint8Array.of(1), Int8Array.of(-1), Uint8ClampedArray.of(255), [],
        [0, 255, 7], [-0]])
    {
        assert.equal(bytesOf(/** @type {any} */ (bytes), 'test'), bytes);
    }
    // A string and an object with a length were written as zeros, a number
    // past a byte as its low byte; an array with a hole has `undefined` in it.
    for (const bytes of ['hello', new String('hi'), { length: 3 }, { length: 0 }, [256], [-1],
        [1.5],
        // A hole is the case this line tests.
        // eslint-disable-next-line no-sparse-arrays
        [NaN], ['1'], [true], [1, , 3], Uint16Array.of(1), new BigUint64Array(1),
        new DataView(new ArrayBuffer(4)), new ArrayBuffer(4), null, undefined, 3])
    {
        assert.throws(()=>bytesOf(/** @type {any} */ (bytes), 'test'),
            /test: bytes are a Uint8Array or an array of integers from 0 to 255/, String(bytes));
    }
});

test('zero: the bytes from `at`, `length` long, zeroed and no other, at every alignment', ()=>{
    for (const shared of [true, false])
    {
        for (let at = 0; at < 24; at++)
        {
            for (const length of [0, 1, 7, 8, 9, 15, 16, 17, 63, 64, 65, 200])
            {
                const bytes = new Uint8Array(shared ? new SharedArrayBuffer(512)
                    : new ArrayBuffer(512)).fill(0xaa);
                zero(bytes, at, length);
                for (let k = 0; k < bytes.length; k++)
                {
                    const inside = k >= at && k < at + length;
                    assert.equal(bytes[k], inside ? 0 : 0xaa, `${shared ? 'shared' : 'own'}, at`
                        + ` ${at}, ${length} bytes: byte ${k}`);
                }
            }
        }
    }
    // A view past the buffer's first byte: offsets are the view's.
    const view = new Uint8Array(new SharedArrayBuffer(64), 5, 40).fill(1);
    zero(view, 3, 30);
    assert.deepEqual([view[2], view[3], view[32], view[33]], [1, 0, 0, 1]);
    assert.throws(()=>zero(view, 30, 20), RangeError);
    assert.throws(()=>zero(view, 0.5, 2), RangeError);
    // A buffer: offsets are the buffer's.
    const buffer = new SharedArrayBuffer(64);
    new Uint8Array(buffer).fill(1);
    zero(buffer, 9, 20);
    assert.deepEqual([...new Uint8Array(buffer, 8, 22)], [1, ...new Array(20).fill(0), 1]);
    assert.throws(()=>zero(buffer, 60, 5), RangeError);
    // A buffer that grew is zeroed past where it ended.
    const growing = new /** @type {any} */ (SharedArrayBuffer)(64, { maxByteLength: 256 });
    zero(growing, 0, 64);
    growing.grow(256);
    new Uint8Array(growing).fill(1);
    zero(growing, 100, 150);
    assert.deepEqual([...new Uint8Array(growing, 99, 152)], [1, ...new Array(150).fill(0), 1]);
});

test('positions past 2 GiB: aligned as numbers, a range there zeroed and no other, a page taken'
    + ' again there zeroed', ()=>{
    // The arithmetic alone: a mask turned these negative.
    for (const at of [2 ** 31 - 1, 2 ** 31, 2 ** 31 + 3, 2 ** 32 - 5, 2 ** 32 + 9, 2 ** 40 + 1])
    {
        assert.equal(alignUp(at, 8), Math.ceil(at / 8) * 8);
        assert.equal(alignDown(at, 8), at - at % 8);
        assert.ok(alignUp(at, 8) >= at && alignDown(at, 8) <= at, `${at}`);
    }
    const rss = process.memoryUsage().rss;
    // A buffer past 2 GiB, its pages untouched but the few written here.
    const buffer = new ArrayBuffer(2 ** 31 + 4096);
    const near = new Uint8Array(buffer, 2 ** 31 - 8, 256).fill(0xaa);
    zero(buffer, 2 ** 31 + 3, 100);
    for (let k = 0; k < near.length; k++)
    {
        const inside = k >= 11 && k < 111;
        assert.equal(near[k], inside ? 0 : 0xaa, `byte ${2 ** 31 - 8 + k}`);
    }
    // Pages of a memory past 2 GiB: a page given and taken again is zeroed where it lies.
    const memory = new WebAssembly.Memory({ initial: 2 ** 15 + 4, maximum: 2 ** 15 + 4,
        shared: true });
    const pages = openPages({ identity: identity(), memory, at: 0, first: 2 ** 31 / PAGE_BYTES,
        count: 2 });
    const arena = pageArena(memory, pages);
    const at = arena.take(PAGE_BYTES);
    assert.equal(at, 2 ** 31);
    new Uint8Array(memory.buffer, at, PAGE_BYTES).fill(0xaa);
    arena.give(at, PAGE_BYTES);
    assert.equal(arena.take(PAGE_BYTES), at);
    assert.ok(new Uint8Array(memory.buffer, at, PAGE_BYTES).every(byte=>byte === 0),
        'the page taken again is zeroed');
    // Reserved, not touched: what the test made resident, said with the test.
    const grew = (process.memoryUsage().rss - rss) / 2 ** 20;
    assert.ok(grew < 64, `${grew.toFixed(1)} MiB resident for 4 GiB reserved`);
});

test('viewReaching: the caller\'s view where it reaches, the memory not read; made again only where'
    + ' it falls short, of its type; a place past the memory refused; a stale buffer asked again',
()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
    let reads = 0;
    let seen = memory.buffer;
    // As V8 leaves a thread after another grew the memory: its old buffer until
    // it grows it itself. Every read of the buffer counted.
    const stale = new Proxy(memory, { get(target, key){
        if (key === 'buffer')
        {
            reads++;
            return seen;
        }
        if (key === 'grow')
        {
            return (/** @type {number} */ pages)=>{
                const was = target.grow(pages);
                seen = target.buffer;
                return was;
            };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
    } });
    const words = new Int32Array(memory.buffer);
    reads = 0;
    assert.equal(viewReaching(words, stale, 65536), words, 'the same view');
    assert.equal(reads, 0, 'the memory not read where the view reaches');
    memory.grow(1);
    const grown = viewReaching(words, stale, 2 * 65536);
    assert.ok(grown instanceof Int32Array && grown.byteLength === 2 * 65536,
        'made again as far as the memory truly is, of its type');
    assert.equal(viewReaching(grown, stale, 2 * 65536), grown);
    assert.throws(()=>viewReaching(grown, stale, 3 * 65536), RangeError);
    assert.equal(reaches(stale, 2 * 65536), true);
    // A memory of one thread: a view the grow detached is made again, and the
    // memory is never grown by the rule.
    const own = new WebAssembly.Memory({ initial: 1, maximum: 4 });
    const old = new Uint8Array(own.buffer);
    own.grow(1);
    const fresh = viewReaching(old, own, 100);
    assert.equal(fresh.byteLength, 2 * 65536);
    assert.equal(own.buffer.byteLength, 2 * 65536);
    assert.equal(viewReaching(fresh, own, 2 * 65536), fresh, 'not detached by the rule');
});

test('a zeroing makes nothing: a small one, of a buffer or a view, and a page taken again from'
    + ' the pages', async()=>{
    const buffer = new SharedArrayBuffer(1 << 16);
    const view = new Uint8Array(buffer, 64, 4096);
    let n = 0;
    const empty = ()=>{
        n++;
        return undefined;
    };
    // A view of the whole buffer and one of its eights were made each call: about 140 bytes.
    const small = await bytesPerCall(()=>{
        zero(buffer, (n++ & 63) * 8 + 3, 40);
        return undefined;
    }, { calls: 4000, empty });
    assert.ok(small < 16, `${small.toFixed(1)} bytes a zeroing of a buffer`);
    const ofView = await bytesPerCall(()=>{
        zero(view, n++ & 63, 40);
        return undefined;
    }, { calls: 4000, empty });
    assert.ok(ofView < 16, `${ofView.toFixed(1)} bytes a zeroing of a view`);
    // Ending in a buffer's last bytes, which are no whole eight: its views kept.
    const odd = new SharedArrayBuffer(8 * 1000 + 5);
    const last = await bytesPerCall(()=>{
        zero(odd, odd.byteLength - 20 + (n++ & 3), 16);
        return undefined;
    }, { calls: 4000, empty });
    assert.ok(last < 16, `${last.toFixed(1)} bytes a zeroing at a buffer's end`);
    // The path a keeper on the pages takes a range by: a page given before,
    // zeroed as it is taken again.
    const memory = new WebAssembly.Memory({ initial: 4, maximum: 64, shared: true });
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 32 });
    const arena = pageArena(memory, pages);
    arena.give(arena.take(PAGE_BYTES), PAGE_BYTES);
    const taken = await bytesPerCall(()=>{
        const at = arena.take(PAGE_BYTES);
        if (at < 0)
        {
            throw new Error('no page');
        }
        arena.give(at, PAGE_BYTES);
        return undefined;
    }, { calls: 2000, empty });
    const where = allocatedWhere();
    // The same path without pageArena's zeroing: the run taken, placed and
    // given back by hand. Its answer (the run and its array of pages given
    // before) is what both make, 225 to 360 bytes by machine; the views the
    // zeroing made were about 190 more.
    const bare = await bytesPerCall(()=>{
        const run = pages.takeRun(1);
        if (run === null)
        {
            throw new Error('no page');
        }
        pages.placed(run.page, 1);
        pages.give(run.page);
        return undefined;
    }, { calls: 2000, empty });
    assert.ok(n > 0);
    assert.ok(taken - bare < 16, `${taken.toFixed(1)} bytes a page taken and given back, `
        + `${bare.toFixed(1)} without its zeroing: ${where}`);
});

test('a view made again is whole elements reaching end, or a RangeError: never one short of'
    + ' it', ()=>{
    assert.throws(()=>viewReaching(new Int32Array(0), { buffer: new SharedArrayBuffer(7) }, 7),
        RangeError);
    assert.equal(viewReaching(new Int32Array(0), { buffer: new SharedArrayBuffer(7) }, 4).length,
        1);
});

test('a view made again reads the memory\'s buffer once: one grown between two reads makes no'
    + ' view of the old buffer past its length', ()=>{
    const old = new SharedArrayBuffer(64);
    const grown = new SharedArrayBuffer(128);
    let reads = 0;
    // The first two reads (reaches) see the memory grown; a third sees the buffer a thread
    // still held, as one read before the grow.
    const memory = { get buffer(){
        return ++reads <= 2 ? grown : old;
    } };
    const view = viewReaching(new Int32Array(0), memory, 100);
    assert.equal(view.buffer, grown);
    assert.equal(view.length, 32);
});

test('views made as a memory grows share a few of its buffers, and every one of them is the same'
    + ' memory', async()=>{
    const PAGE = 65536;
    const { memory } = newMemory({ bytes: 16 * PAGE, most: 2 ** 29 });
    let seed = 7;
    const drawn = ()=>(seed = seed * 48271 % 2147483647) / 2147483647;
    /** @type {Int32Array[]} */
    const views = [];
    for (let grown = 1; grown <= 143; grown++)
    {
        memory.grow(56);
        if (grown % 3 === 0 || grown > 137)
        {
            const at = Math.floor(drawn() * (memory.buffer.byteLength / PAGE - 1)) * PAGE;
            views.push(new Int32Array(bufferReaching(memory, at + PAGE), at, PAGE / 4));
        }
    }
    assert.ok(views.length >= 50, `${views.length} views`);
    const buffers = new Set(views.map(view=>view.buffer));
    assert.ok(buffers.size <= Math.log2(memory.buffer.byteLength / PAGE),
        `${buffers.size} buffers`);
    assert.ok([...buffers].every(buffer=>isBufferOf(memory, buffer)));
    // A place none of those kept reaches is had all the same, and no other memory's is taken.
    const end = memory.buffer.byteLength;
    assert.ok(bufferReaching(memory, end).byteLength >= end);
    assert.throws(()=>bufferReaching(memory, end + 1), RangeError);
    assert.equal(isBufferOf(newMemory({ bytes: PAGE, most: PAGE }).memory, views[0].buffer), false);
    // One word through the shortest and the longest: written, waited for and woken.
    const { byteOffset } = views[0];
    const long = new Int32Array(bufferReaching(memory, end));
    views[0][5] = 77;
    assert.equal(Atomics.load(long, byteOffset / 4 + 5), 77);
    const waited = /** @type {any} */ (Atomics).waitAsync(views[0], 5, 77);
    assert.equal(waited.async, true);
    assert.equal(Atomics.notify(long, byteOffset / 4 + 5), 1);
    assert.equal(await waited.value, 'ok');
});

test('a number of two words is the low one where that says it, and their sum otherwise', ()=>{
    for (const value of [0, 1, 2 ** 31 - 1, 2 ** 31, 2 ** 32 - 1, 2 ** 32, 2 ** 53 - 1, -1,
        -(2 ** 31), -(2 ** 32), 1 - 2 ** 53])
    {
        const high = Math.floor(value / 2 ** 32);
        assert.equal(joinWords(high, value >>> 0), value);
        assert.equal(joinWords(high, value | 0), value);
    }
});

test('a memory has one set of views a thread, made again together only for a place past their end',
    ()=>{
        const memory = new WebAssembly.Memory({ initial: 1, maximum: 8, shared: true });
        const views = viewsTo(memory, 65536);
        const { ints, doubles } = views;
        views.doubles[8191] = 2.5;
        views.signed[3] = -7;
        memory.grow(2);
        assert.equal(viewsTo(memory, 65536), views);
        assert.equal(views.ints, ints, 'they reach: nothing is made');
        assert.equal(viewsTo(memory, 3 * 65536), views);
        assert.notEqual(views.doubles, doubles);
        assert.deepEqual([views.doubles[8191], views.signed[3], views.ints[0] >>> 24],
            [2.5, -7, 249]);
        assert.equal(views.ints.buffer, views.doubles.buffer);
        assert.equal(views.ints.buffer, views.signed.buffer);
        const { signed } = views;
        assert.throws(()=>viewsTo(memory, 4 * 65536), RangeError);
        assert.equal(views.signed, signed, 'a refusal leaves them as they were');
        const other = new WebAssembly.Memory({ initial: 1, maximum: 8, shared: true });
        assert.notEqual(viewsTo(other, 8), views);
    });
