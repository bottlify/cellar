/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The words on one thread: the opening's refusals, each operation against a
 * sequential model in JS and in the guest's wasm alike, the wait. The races
 * are in `words.itest.js`.
 */

import { test, asOnAPage } from './test.fixture.js';
import assert from 'node:assert/strict';
import { CannotWait, whileWaiting } from './bell.js';
import { openWords, wordsBytes } from './words.js';
import { guestOf } from './words-guest.fixture.js';

const wasmMemory = ()=>new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });

test('words are opened over shared memory, at a multiple of 4, inside it', ()=>{
    const memory = wasmMemory();
    assert.equal(wordsBytes({ count: 3 }), 16, 'three words and the count of waits');
    assert.throws(()=>openWords({ memory: /** @type {any} */ (new ArrayBuffer(64)), at: 0,
        count: 1 }), RangeError);
    assert.throws(()=>openWords({ memory, at: 2, count: 1 }), /not a multiple of 4/);
    assert.throws(()=>openWords({ memory, at: 65536 - 4, count: 1 }), RangeError);
    assert.throws(()=>openWords({ memory, at: 0, count: 0 }), RangeError);
    assert.throws(()=>openWords({ memory, at: 0, count: 1.5 }), RangeError);
    const words = openWords({ memory, at: 65536 - 8, count: 1 });
    assert.equal(words.byteOf(0), 65536 - 8);
    assert.equal(words.sleepsByte, 65536 - 4);
    for (const index of [-1, 1, 0.5, NaN])
    {
        assert.throws(()=>words.load(index), RangeError, `word ${index}`);
        assert.throws(()=>words.or(index, 1), RangeError);
    }
});

test('another opening of the same place is the same words', ()=>{
    const memory = wasmMemory();
    const a = openWords({ memory, at: 128, count: 4 });
    const b = openWords(structuredClone(a.place));
    a.store(2, 7);
    assert.equal(b.load(2), 7);
    assert.equal(new Int32Array(memory.buffer)[32 + 2], 7, 'at its byte of the memory');
});

test('every operation answers what a sequential model does, in JS and in the guest\'s wasm', ()=>{
    const memory = wasmMemory();
    const words = openWords({ memory, at: 64, count: 8 });
    const guest = guestOf(memory);
    const model = new Int32Array(8);
    let state = 0x2545f491;
    const next = ()=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state | 0;
    };
    for (let step = 0; step < 20_000; step++)
    {
        const index = (next() >>> 0) % 8;
        const value = next() & ((next() & 1) === 0 ? 0xff : -1);
        const expected = (next() & 1) === 0 ? model[index] : next();
        const op = (next() >>> 0) % 6;
        const inWasm = (next() & 1) === 0;
        const at = words.byteOf(index);
        const was = model[index];
        let answer;
        let wanted;
        switch (op)
        {
            case 0:
                answer = inWasm ? guest.load(at) : words.load(index);
                wanted = was;
                break;
            case 1:
                inWasm ? guest.store(at, value) : words.store(index, value);
                model[index] = value;
                break;
            case 2:
                answer = inWasm ? guest.or(at, value) : words.or(index, value);
                model[index] = was | value;
                wanted = was;
                break;
            case 3:
                answer = inWasm ? guest.and(at, value) : words.and(index, value);
                model[index] = was & value;
                wanted = was;
                break;
            case 4:
                answer = inWasm ? guest.xchg(at, value) : words.xchg(index, value);
                model[index] = value;
                wanted = was;
                break;
            default:
                answer = inWasm ? guest.cmpxchg(at, expected, value)
                    : words.cmpxchg(index, expected, value);
                model[index] = was === expected ? value : was;
                wanted = was;
        }
        assert.equal(answer, wanted, `step ${step}: op ${op} on word ${index}`);
        assert.equal(words.load(index), model[index], `step ${step}: the word after`);
    }
});

test('a wait ends when its word moves, at its deadline, and throws where it may not block',
    async()=>{
        const memory = wasmMemory();
        const words = openWords({ memory, at: 0, count: 2 });
        assert.equal(words.wait(0, 1), 'moved', 'not the value seen: no sleep');
        assert.equal(words.wait(0, 0, 5), 'timed-out');
        assert.equal(await words.waitAsync(0, 0, 5), 'timed-out');
        const moving = words.waitAsync(1, 0, 5000);
        words.store(1, 9);
        assert.equal(words.wake(1), true, 'a wait counted asleep: notified');
        assert.equal(await moving, 'woke');
        assert.equal(words.wake(1), false, 'none asleep: no notify');
        assert.throws(()=>asOnAPage(()=>words.wait(0, 0, 1000)), CannotWait);
        assert.equal(words.view[2], 0, 'a wait that could not be left no count behind');
    });

test('a wait serves the thread\'s hook while it sleeps', ()=>{
    const words = openWords({ memory: wasmMemory(), at: 0, count: 1 });
    let served = 0;
    whileWaiting(()=>{
        served++;
        if (served === 3)
        {
            words.store(0, 1);
        }
    });
    try
    {
        assert.equal(words.wait(0, 0, 5000), 'woke', 'slept between turns of the hook');
    }
    finally
    {
        whileWaiting(null);
    }
    assert.equal(served, 3, 'what it served moved the word, and the wait ended');
});
