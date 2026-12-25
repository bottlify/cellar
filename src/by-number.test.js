/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { byNumber } from './by-number.js';
import { NOISE_BYTES, allocatedWhere, bytesPerCall } from './allocation.fixture.js';

test('values by number are what a Map holds after the same sets and deletes', ()=>{
    const map = new Map();
    const own = byNumber();
    let seed = 7;
    const next = (/** @type {number} */ most)=>(seed = seed * 48271 % 2147483647) % most;
    for (let n = 0; n < 40000; n++)
    {
        // Few numbers a table's length apart, so that they fall together; negative ones too.
        const key = (next(60) - 20) * (next(3) === 0 ? 1024 : 1);
        if (next(5) < 3)
        {
            map.set(key, n);
            own.set(key, n);
        }
        else
        {
            assert.equal(own.delete(key), map.delete(key));
        }
        assert.equal(own.size, map.size);
        const asked = (next(60) - 20) * 1024;
        assert.equal(own.get(asked), map.get(asked));
        assert.equal(own.has(asked), map.has(asked));
    }
    for (const [key, value] of map)
    {
        assert.equal(own.get(key), value);
    }
    assert.deepEqual(own.takeAll().sort(), [...map.values()].sort());
    assert.deepEqual([own.size, own.get(0)], [0, undefined]);
    // A number of 32 bits is one, signed or not.
    own.set(0xfff00001, 'x');
    assert.equal(own.get(0xfff00001 | 0), 'x');
    assert.throws(()=>own.set(1, undefined), TypeError);
    own.clear();
    assert.equal(own.has(0xfff00001), false);
});

test('a number set and deleted makes nothing', async()=>{
    const own = byNumber();
    let n = 0;
    const made = await bytesPerCall(()=>{
        n = (n + 1) & 0xffff;
        own.set(n, own);
        own.delete(n);
        return undefined;
    }, { empty: ()=>undefined });
    assert.ok(made < NOISE_BYTES, `${made} bytes: ${allocatedWhere()}`);
});
