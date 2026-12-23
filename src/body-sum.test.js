/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';

import { SUM_STEP, addToSum, bodySum, endSum, newSum } from './body-sum.js';
import { test } from './test.fixture.js';

/** @param {number} length */
const some = length=>Uint8Array.from({ length }, (_, at)=>at * 31 ^ at >>> 7);

test('a body has one sum wherever its bytes lie and however it is cut into parts', ()=>{
    for (const length of [1, 3, 15, 16, 17, 400, 4099])
    {
        const body = some(length);
        const sum = bodySum(body);
        for (const from of [1, 2, 4, 7])
        {
            const moved = new Uint8Array(length + from);
            moved.set(body, from);
            assert.equal(bodySum(moved.subarray(from)), sum, `${length} bytes at ${from}`);
        }
        for (const part of [SUM_STEP, SUM_STEP * 5])
        {
            const lanes = newSum();
            for (let at = 0; at < length; at += part)
            {
                addToSum(lanes, body.subarray(at, at + part));
            }
            assert.equal(endSum(lanes, length), sum, `${length} bytes by ${part}`);
        }
    }
});

test('a bit changed, a page lost and zeros at the end change the sum', ()=>{
    const body = some(2000);
    const sum = bodySum(body);
    for (let at = 0; at < body.length; at++)
    {
        const changed = body.slice();
        changed[at] ^= 1 << (at & 7);
        assert.notEqual(bodySum(changed), sum, `byte ${at}`);
    }
    assert.notEqual(bodySum(body.slice().fill(0, 512, 1024)), sum);
    const longer = new Uint8Array(2001);
    longer.set(body);
    assert.notEqual(bodySum(longer), sum);
    assert.notEqual(bodySum(new Uint8Array(16)), bodySum(new Uint8Array(32)));
});

test('a buffer that grew where it lies is summed to its new end', ()=>{
    const buffer = new (/** @type {any} */ (SharedArrayBuffer))(4096,
        { maxByteLength: 64 * 1024 });
    bodySum(new Uint8Array(buffer, 0, 400));
    buffer.grow(64 * 1024);
    const past = new Uint8Array(buffer, 32 * 1024, 4096);
    past.set(some(4096));
    assert.equal(bodySum(past), bodySum(some(4096)));
});
