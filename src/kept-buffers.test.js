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
import { cacheOf } from './cache.fixture.js';
import { createAccountMemory } from './account.js';
import { identity } from './identity.fixture.js';
import { PAGE_BYTES, openPages, pageArena } from './pages.js';
import { test } from './test.fixture.js';

const MIB = 1 << 20;
setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc');

const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });
/** The rule's reports on `code`, as this repository lints it. */
const reports = async(/** @type {string} */ code)=>(await eslint.lintText(code,
    { filePath: 'src/kept-buffers.js' })).flatMap(result=>result.messages)
    .filter(message=>message.ruleId === 'style/no-kept-view').length;

test('a cache whose memory grows in many steps holds no buffer a step, only one a doubling',
    async()=>{
        const count = 256 * MIB / PAGE_BYTES;
        const memory = new WebAssembly.Memory({ initial: 1, maximum: count + 1, shared: true });
        /** @type {Map<number, WeakRef<object>>} */
        const buffers = new Map();
        const { get } = /** @type {{ get: () => ArrayBufferLike }} */ (
            Object.getOwnPropertyDescriptor(WebAssembly.Memory.prototype, 'buffer'));
        Object.defineProperty(memory, 'buffer', { get(){
            const buffer = get.call(memory);
            buffers.has(buffer.byteLength)
                || buffers.set(buffer.byteLength, new WeakRef(buffer));
            return buffer;
        } });
        const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count });
        const { keeper, reader } = await cacheOf({ segmentBytes: MIB, disk: null,
            account: createAccountMemory({ limit: 256 * MIB,
                kinds: { cache: Infinity, control: Infinity } }),
            memory: pageArena(memory, pages) });
        for (let i = 0; i < 1200; i++)
        {
            assert.equal(reader.put(`b/${i}`, new Uint8Array(100_000).fill(i)), true);
        }
        assert.ok(buffers.size > 40, `grown in ${buffers.size} steps`);
        for (let turn = 0; turn < 3; turn++)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
            collect();
        }
        const held = [...buffers].filter(([, one])=>one.deref() !== undefined)
            .map(([length])=>length / MIB);
        // One a doubling of the length, and the memory's own now.
        assert.ok(held.length <= Math.log2(count) + 2, `${held.length} held: ${held}`);
        assert.equal(reader.with('b/7', body=>body[5]), 7);
        keeper.close();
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
