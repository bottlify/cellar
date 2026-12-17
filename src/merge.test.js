/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { mergeByteChanges } from './advanced.js';

test('changes in the same word merge independently and repeated reads are idle', ()=>{
    const target = Uint8Array.of(0, 7, 0, 0, 0);
    const previous = new Uint8Array(5);
    const current = new Uint8Array(new SharedArrayBuffer(5));
    current.set([8, 0, 0, 0, 9]);
    assert.equal(mergeByteChanges(target, previous, current), true);
    assert.deepEqual([...target], [8, 7, 0, 0, 9]);
    assert.deepEqual(previous, current);
    target[0] = 4;
    assert.equal(mergeByteChanges(target, previous, current), false);
    assert.equal(target[0], 4);
    current[4] = 0;
    assert.equal(mergeByteChanges(target, previous, current), true);
    assert.deepEqual([...target], [4, 7, 0, 0, 0]);
});

test('aligned and unaligned windows agree with a byte merge, including tails', ()=>{
    for (let offset = 0; offset < 4; offset++)
    {
        for (let size = 0; size <= 33; size++)
        {
            const source = new Uint8Array(size + 4).subarray(offset, offset + size);
            const previous = new Uint8Array(size + 4).subarray(4);
            const bytes = new Uint8Array(size + 2).fill(77);
            const target = bytes.subarray(1, size + 1);
            const expected = bytes.slice();
            for (let i = 0; i < size; i++)
            {
                previous[i] = i;
                source[i] = i % 3 === 0 ? 255 - i : i;
                if (previous[i] !== source[i])
                {
                    expected[i + 1] = source[i];
                }
            }
            assert.equal(mergeByteChanges(target, previous, source), size > 0);
            assert.deepEqual(bytes, expected);
            assert.deepEqual(previous, source);
        }
    }
});

test('bad lengths and aliases are refused before any write', ()=>{
    const bytes = Uint8Array.of(1, 2, 3, 4, 5);
    const target = bytes.subarray(0, 4);
    const current = new Uint8Array(4);
    assert.throws(()=>mergeByteChanges(target, bytes.subarray(1), current), RangeError);
    assert.throws(()=>mergeByteChanges(target, current, current), RangeError);
    assert.throws(()=>mergeByteChanges(target, current, bytes), RangeError);
    assert.deepEqual([...bytes], [1, 2, 3, 4, 5]);
});
