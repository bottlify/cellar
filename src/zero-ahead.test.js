/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pages given back, zeroed while they are free by a thread with nothing to do (`zeroAhead`): one
 * that comes as never given holds zeros, whoever wrote there before and however the takes, the
 * gives and the zeroing fall together; and no take is refused a page for it.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { createMemory } from './memory.js';
import { PAGE_BYTES, openPages } from './pages.js';
import { identity } from './identity.fixture.js';

const MIB = 2 ** 20;
const WORDS = PAGE_BYTES / 4;

/** @param {number} seed */
const random = seed=>(/** @type {number} */ below)=>{
    seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
    return (seed >>> 8) % below;
};

/** An account of `count` pages in a memory of its own. @param {number} count */
const accountOf = count=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: count + 1, shared: true });
    return { memory, pages: openPages({ identity: identity(), memory, at: 0, first: 1, count }),
        /** @param {number} page */
        words: page=>new Int32Array(memory.buffer, page * PAGE_BYTES, WORDS) };
};

test('a page taken as never given holds zeros, however takes, writes, gives and zeroing fall', ()=>{
    for (const seed of [1, 2, 3, 4])
    {
        const below = random(seed);
        const { pages, words } = accountOf(300);
        /** @type {number[]} */
        const held = [];
        let [clean, dirty, done] = [0, 0, 0];
        /** @param {number} page @param {boolean} given */
        const taken = (page, given)=>{
            const there = words(page);
            given || assert.ok(there.every(word=>word === 0), `seed ${seed}, page ${page}`);
            given ? dirty++ : clean++;
            // Written, or let be: what a taker does is its own.
            below(4) > 0 && there.fill(page);
            held.push(page);
        };
        for (let step = 0; step < 1500; step++)
        {
            const what = below(10);
            if (what < 3)
            {
                const one = pages.take();
                one && taken(one.page, one.given);
            }
            else if (what < 5)
            {
                const length = 1 + below(12);
                const run = what === 3 ? pages.takeRun(length)
                    : pages.takeAt(1 + below(300 - length), length);
                const page = run?.page ?? 0;
                for (let k = 0; k < (run === null ? 0 : length); k++)
                {
                    taken(page + k, run?.given.includes(page + k) === true);
                }
            }
            else if (what < 9)
            {
                for (let k = below(8); k > 0 && held.length > 0; k--)
                {
                    pages.give(held.splice(below(held.length), 1)[0]);
                }
            }
            else
            {
                done += pages.zeroAhead(below(40));
            }
        }
        assert.ok(done > 200 && clean > done / 2 && dirty > 0, `${done}, ${clean}, ${dirty}`);
    }
});

test('what was zeroed ahead is the machine\'s still, and is done once; few free, or a thread that'
    + ' waits, and nothing is', async()=>{
    const { pages, words } = accountOf(200);
    const run = pages.takeRun(100);
    assert.ok(run);
    words(run.page + 7).fill(5);
    for (let k = 0; k < 100; k++)
    {
        pages.give(run.page + k);
    }
    const before = pages.figures();
    assert.deepEqual([pages.zeroAhead(30), pages.zeroAhead(1000), pages.zeroAhead(1000)],
        [30, 70, 0]);
    assert.deepEqual(pages.figures(), before, 'touched as they were, none taken');
    assert.deepEqual(pages.takeRun(100)?.given, []);
    pages.give(run.page);
    assert.equal(pages.zeroAhead(1), 1, 'given again, done again');
    pages.takeRun(70);
    pages.give(run.page + 1);
    assert.ok(pages.free() < 64);
    assert.equal(pages.zeroAhead(1), 0, 'each page free is some take\'s');
    assert.throws(()=>pages.zeroAhead(-1), RangeError);
});

test('two threads take, write and give while this one zeroes, and none finds another\'s bytes'
    + ' there', async t=>{
    const run = await createMemory({ memory: { hot: 24 * MIB }, threads: 4 });
    t.after(()=>run.close());
    const stop = new Int32Array(new SharedArrayBuffer(4));
    const workers = [1, 2].map(seed=>new Worker(new URL('./zero-ahead.worker.fixture.js',
        import.meta.url), { workerData: { memory: run.memory, stop, seed } }));
    const said = Promise.all(workers.map(worker=>new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    })));
    let done = 0;
    for (const until = performance.now() + 1500; performance.now() < until;)
    {
        done += run.pages.zeroAhead(16);
        await new Promise(resolve=>setImmediate(resolve));
    }
    Atomics.store(stop, 0, 1);
    for (const { torn, clean, refused } of /** @type {any[]} */ (await said))
    {
        assert.deepEqual([torn, refused], [0, 0]);
        assert.ok(clean > 20, `${clean} taken clean of ${done}`);
    }
    await Promise.all(workers.map(worker=>worker.terminate()));
});
