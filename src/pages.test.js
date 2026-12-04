/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One memory's pages from one account in the memory: single pages from the
 * bottom or where asked, runs from the top, a page given before said so, and a
 * keeper whose arena is runs of the same pages - the cache and whatever else
 * the host takes pages for, one memory under one account.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { PAGE_BYTES, openPages, pageArena, pagesAccountBytes } from './pages.js';
import { openKeeper } from './keeper.js';
import { createReader } from './reader.js';

/** A shared memory of `count` pages and a page past them for the account. @param {number} count */
const memoryOf = count=>new WebAssembly.Memory({ initial: count + 1, maximum: count + 1,
    shared: true });

test('a page where asked while it is free, else the lowest; a run from the top', ()=>{
    const memory = memoryOf(64);
    const pages = openPages({ memory, at: 64 * PAGE_BYTES, count: 64 });
    assert.deepEqual(pages.take(7), { page: 7, given: false });
    assert.deepEqual(pages.take(7), { page: 0, given: false }, 'taken: the lowest');
    assert.deepEqual(pages.take(), { page: 1, given: false });
    pages.take(60);
    assert.deepEqual(pages.takeRun(4), { page: 56, given: [] }, 'under the taken 60');
    assert.deepEqual(pages.takeRun(3), { page: 61, given: [] }, 'above it, where three fit');
    pages.give(57);
    assert.equal(pages.takeRun(2)?.page, 54, 'a hole of one is no room for two');
    assert.deepEqual(pages.takeRun(1), { page: 57, given: [57] }, 'the hole, given before');
});

test('a page given back is taken again and says it was given before; one not taken throws', ()=>{
    const memory = memoryOf(8);
    const pages = openPages({ memory, at: 8 * PAGE_BYTES, count: 8 });
    for (let page = 0; page < 8; page++)
    {
        assert.equal(pages.take()?.page, page);
    }
    assert.equal(pages.take(), null, 'none left');
    assert.equal(pages.takeRun(1), null);
    assert.equal(pages.free(), 0);
    pages.give(3);
    assert.equal(pages.taken(3), false);
    assert.deepEqual(pages.take(), { page: 3, given: true });
    pages.give(5);
    pages.give(6);
    assert.deepEqual(pages.takeRun(2), { page: 5, given: [5, 6] });
    assert.throws(()=>pages.give(70), /not taken/);
    pages.give(0);
    assert.throws(()=>pages.give(0), /not taken/);
});

test('the pages handed out may start past others, and the account never lies in them', ()=>{
    const memory = memoryOf(16);
    const pages = openPages({ memory, at: 0, first: 4, count: 12 });
    assert.equal(pages.take()?.page, 4, 'numbered as the memory\'s pages');
    assert.equal(pages.takeRun(2)?.page, 14);
    assert.throws(()=>openPages({ memory, at: 5 * PAGE_BYTES, first: 4, count: 12 }), /lies in/);
    assert.throws(()=>openPages({ memory, at: 0, first: 4, count: 20 }), /no room/);
    assert.equal(pagesAccountBytes(12), 8);
});

test('two threads over one account never take one page', async()=>{
    const count = 2048;
    const memory = memoryOf(count);
    const at = count * PAGE_BYTES;
    const source = `
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.url).then(({ openPages })=>{
            const pages = openPages({ memory: workerData.memory, at: workerData.at,
                count: workerData.count });
            const got = [];
            for (let k = 0; k < workerData.count; k++)
            {
                const one = k % 7 === 0 ? pages.takeRun(3) : pages.take();
                if (one === null) break;
                for (let p = 0; p < (k % 7 === 0 ? 3 : 1); p++) got.push(one.page + p);
            }
            parentPort.postMessage(got);
        });`;
    const url = new URL('./pages.js', import.meta.url).href;
    const runs = await Promise.all([0, 1].map(()=>new Promise((resolve, reject)=>{
        const worker = new Worker(source, { eval: true, workerData: { url, memory, at, count } });
        worker.once('message', resolve);
        worker.once('error', reject);
    })));
    const all = /** @type {number[][]} */ (runs).flat();
    assert.equal(new Set(all).size, all.length, 'no page twice');
    assert.equal(openPages({ memory, at, count }).free(), count - all.length,
        'the account counts what both took');
});

test('a keeper on the pages: its cache lies in the memory\'s pages, beside what else takes them',
    async()=>{
        const count = 256;
        const memory = memoryOf(count);
        const pages = openPages({ memory, at: count * PAGE_BYTES, count });
        // What a machine takes first: the bottom of the memory, as its RAM's pages.
        const program = Array.from({ length: 32 }, ()=>/** @type {any} */ (pages.take()).page);
        const keeper = await openKeeper({ budget: 4 << 20, segmentBytes: 1 << 20, disk: null,
            memory: pageArena(memory, pages) });
        assert.equal(keeper.shared.memory, memory, 'one memory, no buffer of the keeper\'s own');
        const reader = createReader({ shared: keeper.shared, keeper: {
            reserve: keeper.reserve, raise: name=>keeper.raise(name),
            raiseLater: name=>{
                keeper.raise(name);
            },
            drop: name=>{
                keeper.drop(name);
            } } });
        const body = Uint8Array.from({ length: 200_000 }, (_, i)=>(i * 7) & 255);
        assert.equal(reader.put('blocks/1', body), true);
        const read = reader.with('blocks/1', view=>view.slice());
        assert.deepEqual(read, body, 'read back where it lies');
        const taken = Array.from({ length: count }, (_, page)=>page)
            .filter(page=>pages.taken(page));
        assert.ok(taken.length > program.length, 'the keeper\'s pages counted in the same account');
        assert.ok(program.every(page=>page < 32), 'the program\'s from the bottom');
        assert.ok(taken.filter(page=>!program.includes(page)).every(page=>page >= count / 2),
            'the keeper\'s runs from the top');
        keeper.close();
    });
