/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import * as advanced from './advanced.js';
import { createMemory } from './memory.js';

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
