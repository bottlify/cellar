/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { NOISE_BYTES, allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { byName } from './by-name.js';

test('numbers by name are what a map has, set, changed and deleted in any order', ()=>{
    const table = byName();
    /** @type {Map<string, number>} */
    const map = new Map();
    let state = 11;
    const next = (/** @type {number} */ most)=>(state = state * 48271 % 2147483647) % most;
    for (let step = 0; step < 60_000; step++)
    {
        // Some alike to their last twelve units, so that they fall on one place.
        const n = next(700);
        const name = n < 60 ? `${n}/the same end` : n < 90 ? 'x'.repeat(n - 60) : `body/${n}`;
        if (next(2) === 0)
        {
            table.set(name, step);
            map.set(name, step);
        }
        else
        {
            assert.equal(table.delete(name), map.delete(name));
        }
        const other = `body/${next(700)}`;
        assert.equal(table.get(other), map.get(other) ?? -1);
        assert.equal(table.size, map.size);
    }
    assert.deepEqual(table.names().sort(), [...map.keys()].sort());
    table.clear();
    assert.deepEqual([table.size, table.get('body/100'), table.names()], [0, -1, []]);
});

test('a name that comes and goes makes nothing', async()=>{
    const table = byName();
    const names = Array.from({ length: 4096 }, (_, n)=>`held/${n}`);
    names.slice(0, 300).forEach((name, n)=>table.set(name, n));
    let at = 300;
    const bytes = await bytesPerCall(()=>{
        table.set(names[at], at);
        table.delete(names[(at - 300) & 4095]);
        at = (at + 1) & 4095;
    }, { calls: 20_000 });
    assert.ok(bytes < NOISE_BYTES, `${bytes.toFixed(1)} bytes: ${allocatedWhere()}`);
});
