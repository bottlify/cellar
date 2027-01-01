/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The crate held to the JavaScript it takes the place of, over the same words: step by step on one
 * thread, and on two at once under a lock, each on a side of its own.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { sourceDigest } from '../scripts/build-rust.mjs';
import { createPlainBuddy } from './buddy-plain.js';
import { GRAIN, UNIT, buddyBytes, createBuddy } from './buddy.js';
import { randomWork } from './buddy-work.fixture.js';
import { SOURCE_SHA256 } from './kernel-wasm.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { kernelOver } from './kernel.js';
import { newMemory } from './memory64.js';
import { createSpansMemory, openSpans } from './spans.js';

const PAGE = 65536;
/** @param {number} bytes @param {boolean} [wide]  of 64-bit addresses */
const memoryOf = (bytes, wide = false)=>newMemory({ bytes: Math.ceil(bytes / PAGE) * PAGE,
    most: wide ? 2 ** 32 + PAGE : Math.ceil(bytes / PAGE) * PAGE }).memory;

test('the modules are built of the sources in the tree', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(), 'node scripts/build-rust.mjs');
});

test('the crate is opened once for a shared memory, and for nothing it does not reach', ()=>{
    const memory = memoryOf(PAGE);
    assert.ok(kernelOver(memory));
    assert.equal(kernelOver(memory), kernelOver(memory));
    assert.equal(kernelOver(memory.buffer), null, 'a buffer alone');
    assert.equal(kernelOver(new WebAssembly.Memory({ initial: 1 })), null, 'one thread\'s');
});

test('a page that lets no WebAssembly be compiled has the JavaScript', async()=>{
    const { Module } = WebAssembly;
    WebAssembly.Module = /** @type {any} */ (function(){
        throw new WebAssembly.CompileError('refused by the page\'s policy');
    });
    try
    {
        // A kernel of this page's own: the one above has compiled already.
        const { kernelOver: refused } = await import(`./kernel.js?${'refused'}`);
        assert.equal(refused(memoryOf(PAGE)), null);
    }
    finally
    {
        WebAssembly.Module = Module;
    }
});

for (const wide of [false, true])
{
    test(`either side leaves the same words after each step of random work, ${wide ? 64 : 32}-bit`
        + ' addresses', ()=>{
        for (const size of [UNIT, 16 * UNIT, 256 * UNIT])
        {
            const at = 64;
            const grownAt = at + buddyBytes(size) + 64;
            const bytes = grownAt + buddyBytes(4 * size) + 64;
            const sides = [0, 1].map(k=>{
                const memory = memoryOf(bytes, wide);
                const words = new Uint8Array(memory.buffer).fill(0xa5);
                const make = k === 0 ? createPlainBuddy : createBuddy;
                return { memory, words, buddy: make(size, { memory, at, fresh: true }) };
            });
            const same = (/** @type {string} */ step)=>assert.ok(Buffer.compare(
                sides[0].words.subarray(0, bytes), sides[1].words.subarray(0, bytes)) === 0, step);
            same('fresh');
            for (let seed = 1; seed <= 12; seed++)
            {
                const works = sides.map(({ buddy })=>randomWork(buddy, size, seed));
                for (let step = 0; step < 1500; step++)
                {
                    const [plain, crate] = works.map(work=>work.next().value);
                    assert.deepEqual(crate, plain, `${size}/${seed}/${step}`);
                    same(`${size}/${seed}/${step}: ${JSON.stringify(plain)}`);
                }
                const grown = sides.map(({ buddy, memory })=>
                    buddy.grown(4 * size, { memory, at: grownAt }));
                same(`${size}/${seed}: grown`);
                const more = grown.map(buddy=>randomWork(buddy, 4 * size, seed + 100));
                for (let step = 0; step < 300; step++)
                {
                    const [plain, crate] = more.map(work=>work.next().value);
                    assert.deepEqual(crate, plain, `${size}/${seed}/${step}, grown`);
                    same(`${size}/${seed}/${step}, grown`);
                }
            }
        }
    });
}

test('lists past 4 GiB of a memory64 are the crate\'s as any', t=>{
    const at = 2 ** 32 + 64;
    /** @type {WebAssembly.Memory} */
    let memory;
    try
    {
        ({ memory } = newMemory({ bytes: 2 ** 32 + PAGE, most: 2 ** 32 + PAGE }));
    }
    catch (e){
        t.skip(String(e));
        return;
    }
    const sides = [createBuddy, createPlainBuddy].map(make=>
        make(UNIT, { memory, at, fresh: true }));
    assert.equal(sides[0].place(3 * GRAIN, UNIT, 7), 0);
    assert.deepEqual(sides[1].ownersWithin(0, UNIT), [7]);
    sides[1].give(0, 3 * GRAIN);
    assert.equal(sides[0].largest(), UNIT);
});

test('two threads at once, one in JavaScript and one in Rust, take turns under a lock over the'
    + ' same lists, and lose no body', async()=>{
    const size = 64 * UNIT;
    const memory = memoryOf(64 + buddyBytes(size) + 64);
    createBuddy(size, { memory, at: 64, fresh: true });
    const turns = new Int32Array(new SharedArrayBuffer(16));
    const run = (/** @type {string} */ side, /** @type {number} */ k)=>
        new Promise((resolve, reject)=>{
            const worker = new Worker(new URL('./kernel.worker.fixture.js', import.meta.url),
                { workerData: { side, memory, turns, at: 64, size, seed: k + 1, steps: 30_000 } });
            worker.once('message', resolve).once('error', reject);
        });
    const said = await Promise.all(['plain', 'crate'].map(run));
    for (const { placed, switches } of said)
    {
        assert.ok(placed > 1000 && switches > 1000, JSON.stringify(said));
    }
    const buddy = createPlainBuddy(size, { memory, at: 64, fresh: false });
    assert.equal(buddy.empty(), true);
    assert.equal(buddy.used(), 0);
    assert.equal(buddy.largest(), size, 'one free block again');
});

test('a trap of the crate under a lock is thrown as any error: the lock is free, the lists are as'
    + ' they were found, and the other thread goes on', ()=>{
    const memory = memoryOf(4 * PAGE);
    const ids = openIdentities({ memory: memory.buffer, at: 3 * PAGE, count: 4 });
    assert.ok(identitiesBytes({ count: 4 }) < PAGE);
    const shared = createSpansMemory({ bytes: 16 * UNIT, memory, at: 0 });
    const [mine, theirs] = [0, 1].map(()=>openSpans(shared, { identity: ids.join() }));
    const held = mine.place(600);
    const words = new Int32Array(memory.buffer);
    const whole = words.slice();
    // Every list's first block past the memory, as words another wrote over may say.
    const lists = words.subarray(0, 2 * PAGE / 4);
    const orders = Math.log2(16 * UNIT / GRAIN) + 1;
    const first = lists.findIndex((_, at)=>at > 16 && at % 16 === 0
        && lists.subarray(at, at + 2 * orders).every(word=>word >= -1 && word < 16 * UNIT / GRAIN)
        && lists.subarray(at, at + orders).some(word=>word > 0));
    words.fill(1 << 20, first, first + orders);
    assert.throws(()=>mine.place(9000), WebAssembly.RuntimeError);
    words.set(whole.subarray(first, first + orders), first);
    assert.deepEqual(words, whole, 'the lock free, no word written');
    const at = theirs.place(9000);
    theirs.give(at);
    mine.give(held);
    assert.equal(theirs.empty(), true);
});
