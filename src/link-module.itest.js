/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Compiled code across a link: a module goes as its bytes, lent through the link's
 * stash, and the other thread compiles them where they lie and runs them. A
 * `WebAssembly.Module` itself crosses only by structured clone, a channel the link
 * does not have (docs/link.md, "Compiled code").
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { createLinkMemory, openLink } from './link.js';

/**
 * A module of `run(n) = n * 3 + 1`, `padding` bytes of a custom section making it the
 * size of a translator's output.
 *
 * @param {number} padding
 */
const moduleBytes = padding=>{
    /** @param {number} n */
    const leb = n=>{
        const out = [n & 0x7f];
        for (let rest = n >>> 7; rest !== 0; rest >>>= 7)
        {
            out[out.length - 1] |= 0x80;
            out.push(rest & 0x7f);
        }
        return out;
    };
    const name = [...new TextEncoder().encode('pad')];
    const custom = [name.length, ...name, ...new Uint8Array(padding)];
    return Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
        // a type (i32) -> i32, a function of it, exported as run
        1, 6, 1, 0x60, 1, 0x7f, 1, 0x7f, 3, 2, 1, 0, 7, 7, 1, 3, 0x72, 0x75, 0x6e, 0, 0,
        // run: local.get 0, i32.const 3, i32.mul, i32.const 1, i32.add
        10, 12, 1, 10, 0, 0x20, 0, 0x41, 3, 0x6c, 0x41, 1, 0x6a, 0x0b,
        0, ...leb(custom.length), ...custom]);
};

test('a module\'s bytes lent across a link are compiled and run on the other side', async()=>{
    const { a, b } = createLinkMemory({ capacity: 64 * 1024 });
    const worker = new Worker(new URL('./link-module.worker.fixture.js', import.meta.url),
        { workerData: { end: b } });
    const link = openLink(a);
    const serving = link.serve();
    try
    {
        // The median of a translator's batch modules, and one under the lending threshold.
        for (const padding of [55_000, 200])
        {
            const bytes = moduleBytes(padding);
            assert.ok(WebAssembly.validate(bytes), 'a module');
            const lentBefore = link.figures().lent;
            assert.deepEqual(await link.call('code', 'run', [bytes, 13]),
                { answer: 40, lent: bytes.length >= 1024, length: bytes.length });
            assert.equal(link.figures().lent - lentBefore, bytes.length >= 1024 ? 1 : 0,
                'lent through the stash from 1 KiB, copied under it');
        }
    }
    finally
    {
        link.close();
        await serving.catch(()=>{});
        await worker.terminate();
    }
});
