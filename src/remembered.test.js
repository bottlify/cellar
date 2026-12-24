/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The names a reader remembers the records of: a bounded number, the ones read lately, whatever
 * number it has read once; and a name forgotten is found again as any.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { bodyOf, cacheOf } from './cache.fixture.js';

const KIB = 1024;

test('a reader that reads many names once remembers no more than a bound of them, and reads each'
    + ' again', async()=>{
    const { reader } = await cacheOf({ budget: 16 * KIB * KIB, coldAfterMs: 1e6 });
    const count = 6000;
    for (let i = 0; i < count; i++)
    {
        assert.ok(reader.put(`once/${i}`, bodyOf(64, i)));
    }
    for (let round = 0; round < 2; round++)
    {
        for (let i = 0; i < count; i++)
        {
            assert.equal(reader.with(`once/${i}`, view=>view[3]), bodyOf(64, i)[3]);
        }
        const { remembered } = reader.figures();
        assert.ok(remembered >= 1024 && remembered <= 2048, `${remembered} names`);
    }
});

test('names read again and again stay remembered while thousands are read once beside them',
    async()=>{
        const { reader } = await cacheOf({ budget: 16 * KIB * KIB, coldAfterMs: 1e6 });
        for (let i = 0; i < 6000; i++)
        {
            reader.put(`${i < 100 ? 'often' : 'once'}/${i}`, bodyOf(64, i));
        }
        const often = ()=>{
            for (let i = 0; i < 100; i++)
            {
                assert.equal(reader.with(`often/${i}`, view=>view[5]), bodyOf(64, i)[5]);
            }
        };
        often();
        const before = reader.figures().lookedUp;
        for (let i = 100; i < 6000; i++)
        {
            reader.with(`once/${i}`, view=>view.length);
            i % 200 === 0 && often();
        }
        assert.equal(reader.figures().lookedUp - before, 5900, 'each of the others once');
    });

test('a thousand names read round and round are looked up once each', async()=>{
    const { reader } = await cacheOf({ budget: 16 * KIB * KIB, coldAfterMs: 1e6 });
    for (let i = 0; i < 1024; i++)
    {
        reader.put(`round/${i}`, bodyOf(64, i));
    }
    for (let i = 0; i < 1024 * 5; i++)
    {
        reader.with(`round/${i & 1023}`, view=>view.length);
    }
    assert.equal(reader.figures().lookedUp, 1024);
});

test('a name kept, looked up anew, is remembered once', async()=>{
    const { reader } = await cacheOf({ budget: 16 * KIB * KIB, coldAfterMs: 1e6 });
    for (let i = 0; i < 1025; i++)
    {
        reader.put(`one/${i}`, bodyOf(64, i));
        reader.with(`one/${i}`, view=>view.length);
    }
    assert.equal(reader.figures().remembered, 1025);
    // Among the older by now.
    assert.equal(reader.keep('one/0'), true);
    assert.equal(reader.figures().remembered, 1025);
    reader.unkeep('one/0');
});

test('a body\'s view is one while it is remembered, its own after the body is written anew or'
    + ' another takes its record', async()=>{
    const { keeper, reader, step } = await cacheOf({ coldAfterMs: 1e6 });
    /** @type {Uint8Array[]} */
    const seen = [];
    const see = (/** @type {string} */ name)=>reader.with(name, view=>{
        seen.push(view);
        return view[0];
    });
    reader.put('a', new Uint8Array(100).fill(1));
    assert.deepEqual([see('a'), see('a')], [1, 1]);
    assert.equal(seen[0], seen[1]);
    reader.put('a', new Uint8Array(3000).fill(2));
    assert.equal(see('a'), 2);
    assert.equal(seen[2].length, 3000);
    keeper.drop('a');
    keeper.save();
    step(1);
    reader.put('b', new Uint8Array(50).fill(3));
    assert.equal(see('b'), 3);
    assert.equal(see('a'), undefined);
    const view = reader.reserve('c', 200);
    assert.ok(view);
    view.fill(4);
    reader.commit('c');
    assert.equal(see('c'), 4);
    assert.equal(seen.at(-1), view, 'read through the view it was written by');
});
