/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import * as advanced from './advanced.js';
import { createMemory } from './memory.js';
import { bytesPerCall } from './allocation.fixture.js';

test('sparse stamps preserve pre-watch marks, partial takes and independent high addresses',
    async()=>{
        const run = await createMemory({ memory: { hot: 8 << 20 } });
        const used = ()=>{
            const { small, runBytes } = run.figures().places;
            return small.used + runBytes;
        };
        const before = used();
        assert.equal(typeof advanced.createStamps, 'function');
        const stamps = advanced.createStamps(run);
        const edge = 2 ** 32;
        const page = edge / 4096;
        const a = stamps.watch(edge - 8192, 16384);
        assert.equal(used(), before);
        stamps.mark(edge - 1, 2);
        stamps.mark(0, 1);
        assert.ok(used() > before);
        assert.ok(used() - before <= 3 * 2048, 'a sparse mark needs no frame-sized header');
        const b = stamps.watch(edge - 8192, 16384);
        assert.deepEqual(a.take(edge, 1), [page]);
        assert.deepEqual(a.take(edge - 8192, 16384), [page - 1]);
        assert.deepEqual(b.take(edge - 8192, 16384), [page - 1, page]);
        assert.deepEqual(a.take(edge - 8192, 16384), []);
        stamps.mark(edge + 4096, 1);
        assert.deepEqual(a.take(edge, 8192), [page + 1]);
        assert.deepEqual(b.take(edge, 8192), [page + 1]);
        stamps.close();
        stamps.close();
        assert.equal(used(), before);
        assert.throws(()=>a.take(edge, 1), /closed/);
        assert.throws(()=>stamps.mark(edge, 1), /closed/);
        run.close();
    });

test('a refused second table rolls back the first and marks neither region', async()=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    let count = 0;
    const stamps = advanced.createStamps({ memory: run.memory, give: at=>run.give(at),
        place: bytes=>{
            if (++count === 2)
            {
                throw new RangeError('no room');
            }
            return run.place(bytes);
        } });
    const edge = 2 ** 32;
    const watch = stamps.watch(0, edge * 8);
    const before = run.figures().places.small.used;
    assert.throws(()=>stamps.mark(edge - 1, 2), /no room/);
    assert.deepEqual(watch.take(0, edge * 8), []);
    assert.equal(run.figures().places.small.used, before);
    stamps.mark(edge + 1, 2);
    stamps.mark(0, 1);
    assert.deepEqual(watch.take(0, edge * 8), [0, edge / 4096]);
    stamps.close();
    run.close();
});

test('changed takes as take does and answers the count, making nothing a call', async()=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    const stamps = advanced.createStamps(run);
    const edge = 2 ** 20;
    const counted = stamps.watch(edge - 8192, 16384);
    const listed = stamps.watch(edge - 8192, 16384);
    stamps.mark(edge - 1, 2);
    assert.equal(counted.changed(edge, 1), 1);
    assert.deepEqual(listed.take(edge, 1), [edge / 4096]);
    assert.equal(counted.changed(edge - 8192, 16384), 1);
    assert.equal(counted.changed(edge - 8192, 16384), 0, 'what changed took is taken');
    // A caller asking whether a range was written each frame makes no list for it.
    const made = await bytesPerCall(()=>{
        stamps.mark(edge, 1);
        counted.changed(edge - 8192, 16384);
        return undefined;
    }, { empty: ()=>undefined });
    assert.ok(made < 16, `${made.toFixed(1)} bytes a changed`);
    stamps.close();
    run.close();
});

test('a watch taken in parts of any place and length, over and beside each other, lists what a'
    + ' model that keeps every page apart does', async()=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    const pages = 600;
    for (let seed = 1; seed <= 40; seed++)
    {
        let state = seed;
        /** @param {number} most */
        const next = most=>(state = Math.imul(state, 1103515245) + 12345 >>> 0) % 65521 % most;
        const stamps = advanced.createStamps(run);
        const watch = stamps.watch(0, pages * 4096);
        /** @type {Set<number>} */
        const marked = new Set();
        for (let step = 0; step < 300; step++)
        {
            const first = next(pages);
            const count = 1 + next(Math.min(next(2) ? 12 : 300, pages - first));
            if (next(3) === 0)
            {
                stamps.mark(first * 4096, count * 4096);
                for (let page = first; page < first + count; page++)
                {
                    marked.add(page);
                }
                continue;
            }
            const expected = [...marked].filter(page=>page >= first && page < first + count)
                .sort((a, b)=>a - b);
            assert.deepEqual(watch.take(first * 4096, count * 4096), expected,
                `seed ${seed}, step ${step}`);
            expected.forEach(page=>marked.delete(page));
        }
        stamps.close();
    }
    run.close();
});

test('a take into the caller\'s array writes what a take lists, from 0, and answers the count,'
    + ' making nothing', async()=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    const stamps = advanced.createStamps(run);
    const edge = 2 ** 20;
    const listed = stamps.watch(0, edge * 8);
    const filled = stamps.watch(0, edge * 8);
    /** @type {number[]} */
    const into = [];
    // Regions made out of order, and a range of fewer than it holds: walked, then sorted.
    for (const pages of [[1300, 3, 700, 701], [5], [], [2, 1, 1301]])
    {
        pages.forEach(page=>stamps.mark(page * 4096, 1));
        const expected = listed.take(0, edge * 8);
        assert.deepEqual(expected, [...pages].sort((a, b)=>a - b));
        const n = filled.take(0, edge * 8, into);
        assert.deepEqual(into.slice(0, n), expected);
    }
    into.splice(0, Infinity, 7, 8, 9);
    stamps.mark(4096, 1);
    assert.equal(filled.take(0, 8192, into), 1);
    assert.deepEqual(into, [1, 8, 9], 'what it held past them stays');
    const made = await bytesPerCall(()=>{
        stamps.mark(0, 40 * 4096);
        filled.take(0, 40 * 4096, into);
        return undefined;
    }, { empty: ()=>undefined });
    assert.ok(made < 16, `${made.toFixed(1)} bytes a take`);
    stamps.close();
    run.close();
});
