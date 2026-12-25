/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What is laid in a memory while it grows keeps its place, not a view: a view holds the buffer
 * it was made of, and an engine counts every buffer held at the memory's whole length. The lint
 * rule `style/no-kept-view` (eslint-rules.mjs) refuses one kept.
 */

import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { ESLint } from 'eslint';
import { bufferReaching, bytesKept } from './bytes.js';
import { cacheOf } from './cache.fixture.js';
import { createAccountMemory } from './account.js';
import { identity } from './identity.fixture.js';
import { PAGE_BYTES, openPages, pageArena } from './pages.js';
import { createStamps } from './stamps.js';
import { test } from './test.fixture.js';

const MIB = 1 << 20;
setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc');

const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });
/** The rule's reports on `code`, as this repository lints it. */
const reports = async(/** @type {string} */ code)=>(await eslint.lintText(code,
    { filePath: 'src/kept-buffers.js' })).flatMap(result=>result.messages)
    .filter(message=>message.ruleId === 'style/no-kept-view').length;

/** A cache whose memory grows from a page, and the buffers of it held after a collection. */
const growing = async()=>{
    const count = 256 * MIB / PAGE_BYTES;
    const memory = new WebAssembly.Memory({ initial: 1, maximum: count + 1, shared: true });
    /** @type {Map<number, WeakRef<object>>} */
    const buffers = new Map();
    const { get } = /** @type {{ get: () => ArrayBufferLike }} */ (
        Object.getOwnPropertyDescriptor(WebAssembly.Memory.prototype, 'buffer'));
    Object.defineProperty(memory, 'buffer', { get(){
        const buffer = get.call(memory);
        buffers.has(buffer.byteLength) || buffers.set(buffer.byteLength, new WeakRef(buffer));
        return buffer;
    } });
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count });
    const { keeper, reader } = await cacheOf({ segmentBytes: MIB, disk: null,
        account: createAccountMemory({ limit: 256 * MIB,
            kinds: { cache: Infinity, control: Infinity } }),
        memory: pageArena(memory, pages) });
    return { memory, keeper, reader, buffers, held: async()=>{
        for (let turn = 0; turn < 3; turn++)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
            collect();
        }
        return [...buffers].filter(([, one])=>one.deref() !== undefined)
            .map(([length])=>length / MIB);
    } };
};
/** One a doubling of the length, and the memory's own now. */
const DOUBLINGS = Math.log2(256 * MIB / PAGE_BYTES) + 2;

test('a cache whose memory grows in many steps holds no buffer a step, only one a doubling',
    async()=>{
        const { keeper, reader, buffers, held } = await growing();
        for (let i = 0; i < 1200; i++)
        {
            assert.equal(reader.put(`b/${i}`, new Uint8Array(100_000).fill(i)), true);
            // Its view is remembered with its name.
            assert.equal(reader.with(`b/${i}`, body=>body[5]), i & 255);
        }
        assert.ok(buffers.size > 40, `grown in ${buffers.size} steps`);
        const now = await held();
        assert.ok(now.length <= DOUBLINGS, `${now.length} held: ${now}`);
        assert.equal(reader.with('b/7', body=>body[5]), 7);
        keeper.close();
    });

test('rooms held for long, low in a memory that other bodies made longer, hold the buffers that'
    + ' reach them, not the longest of each one\'s moment', async()=>{
    const { keeper, reader, buffers, held } = await growing();
    // The segments of held memory, made while the memory is short: one room in four stays.
    for (let i = 0; i < 80; i++)
    {
        assert.ok(reader.hold(`low/${i}`, 256 * 1024));
    }
    for (let i = 0; i < 80; i++)
    {
        i % 4 === 0 || reader.abandon(`low/${i}`);
    }
    const rooms = [];
    for (let i = 0; i < 40; i++)
    {
        for (let k = 0; k < 5; k++)
        {
            assert.equal(reader.put(`b/${i}/${k}`, new Uint8Array(MIB * 3 / 4)), true);
        }
        rooms.push(reader.hold(`h/${i}`, 256 * 1024));
    }
    assert.ok(buffers.size > 40, `grown in ${buffers.size} steps`);
    const low = rooms.filter(room=>room !== null && room.byteOffset < 32 * MIB).length;
    assert.ok(low > 30, `${low} of them low`);
    const now = await held();
    assert.ok(now.length <= DOUBLINGS, `${now.length} held: ${now}`);
    keeper.close();
});

test('bodies that lie low share the first buffer that reached them, however long the memory grew in'
    + ' the same doubling', async()=>{
    const memory = new WebAssembly.Memory({ initial: 256, maximum: 512, shared: true });
    /** @type {WeakRef<object>[]} */
    const buffers = [];
    /** @type {Uint8Array[]} */
    const low = [];
    /** @type {Uint8Array[]} */
    const high = [];
    for (let step = 0; step < 20; step++)
    {
        // Somebody asks for the memory's end each time, and lets go of it.
        buffers.push(new WeakRef(bufferReaching(memory, memory.buffer.byteLength)));
        low.push(bytesKept(memory, 255 * 65536, 100));
        step === 9 && high.push(bytesKept(memory, memory.buffer.byteLength - 100, 100));
        step > 9 && high.push(bytesKept(memory, 265 * 65536 - 100, 100));
        memory.grow(1);
    }
    for (let turn = 0; turn < 3; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
        collect();
    }
    assert.ok(low.every(view=>view.buffer === low[0].buffer));
    assert.ok(high.every(view=>view.buffer === high[0].buffer));
    assert.equal(buffers.filter(one=>one.deref() !== undefined).length, 2);
    assert.equal(low[0].buffer.byteLength, 256 * 65536);
});

test('a view of the shared words kept in an object, an outer binding or a closure is refused, and'
    + ' one read in its own call passes', async()=>{
    for (const code of [
        'export const f = views=>{\n    const { ints } = views;\n    return ()=>ints[3];\n};',
        'export const f = views=>{\n    const all = views.ints;\n    return ()=>all[3];\n};',
        'export const f = views=>({ words: views.ints });',
        'export const f = views=>{\n    let all = views.ints;\n    return all[0];\n};',
        'export const f = (views, one)=>{\n    one.words = views.ints;\n};',
        'export const f = views=>views.ints;',
        'export const f = views=>{\n'
            + '    const part = views.ints.subarray(1);\n    return part[0];\n};',
    ])
    {
        assert.ok(await reports(code) > 0, code);
    }
    for (const code of [
        'export const f = views=>()=>views.ints[3];',
        'export const f = views=>{\n    const all = views.ints;\n    return all[0] + all[1];\n};',
        'export const f = views=>{\n    views.ints.fill(0, 1, 2);\n    g(views.ints, 3);\n};',
    ])
    {
        assert.equal(await reports(code), 0, code);
    }
});

test('stamps of regions first marked as the memory grows hold no buffer of each step', async()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 256, shared: true });
    /** @type {WeakRef<object>[]} */
    const buffers = [];
    const stamps = createStamps(/** @type {any} */ ({ memory, give(){}, place(){
        // Each lies at the memory's new end.
        memory.grow(1);
        buffers.push(new WeakRef(memory.buffer));
        return memory.buffer.byteLength - PAGE_BYTES;
    } }));
    const watch = stamps.watch(0, 100 * MIB);
    for (let region = 0; region < 100; region++)
    {
        stamps.mark(region * MIB + 5 * 4096, 1);
    }
    for (let turn = 0; turn < 3; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
        collect();
    }
    const held = buffers.filter(one=>one.deref() !== undefined).length;
    assert.ok(held <= 9, `${held} held of ${buffers.length}`);
    assert.deepEqual(watch.take(0, 100 * MIB),
        Array.from({ length: 100 }, (_, region)=>region * 256 + 5));
});
