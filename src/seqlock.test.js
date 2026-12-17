/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { WriteUnderWay, createSeqlockMemory, openSeqlock, seqlockBytes } from './seqlock.js';
import { createTableMemory } from './table.js';
import { guestRead } from './seqlock-guest.fixture.js';

test('a write is read whole, the generation two on a write and odd while one is under way',
    ()=>{
        const lock = openSeqlock(createSeqlockMemory({ words: 5 }));
        const into = new Int32Array(5);
        assert.equal(lock.words, 5);
        assert.equal(lock.tryRead(into), 0);
        assert.deepEqual([...into], [0, 0, 0, 0, 0]);
        assert.equal(lock.write([7, 8, 9]), 2);
        assert.equal(lock.write([-1], 4), 4);
        assert.equal(lock.read(into), 4);
        assert.deepEqual([...into], [7, 8, 9, 0, -1]);
        lock.begin();
        lock.store(3, 6);
        assert.equal(lock.generation(), 5, 'odd while under way');
        assert.equal(lock.tryRead(into), -1, 'no whole copy while a write is under way');
        assert.equal(lock.end(), 6);
        const plain = [0, 0, 0, 0, 0];
        assert.equal(openSeqlock(lock.memory).tryRead(plain), 6, 'opened again from its memory');
        assert.deepEqual(plain, [7, 8, 9, 6, -1]);
    });

test('a guest reads the block by the layout\'s bytes: generation at 8, words from 16, bracketed',
    ()=>{
        const buffer = new SharedArrayBuffer(4096);
        const lock = openSeqlock(createSeqlockMemory({ words: 3, memory: buffer, at: 192 }));
        assert.deepEqual({ ...lock.layout }, { generation: 192 + 8, words: 192 + 16, count: 3 },
            'the contract a guest compiled against');
        assert.ok(Object.isFrozen(lock.layout));
        const into = new Int32Array(3);
        lock.write([11, -12, 13]);
        assert.equal(guestRead(buffer, lock.layout, into), 2);
        assert.deepEqual([...into], [11, -12, 13]);
        lock.begin();
        lock.store(1, 99);
        assert.equal(guestRead(buffer, lock.layout, into), -1, 'a write under way: odd, no copy');
        lock.end();
        assert.equal(guestRead(buffer, lock.layout, into), 4);
        assert.deepEqual([...into], [11, 99, 13]);
    });

test('one writer at a time: a write begun inside another, from any opening, is refused', ()=>{
    const memory = createSeqlockMemory({ words: 2 });
    const one = openSeqlock(memory);
    const other = openSeqlock(memory);
    assert.throws(()=>one.store(0, 1), /no write begun/);
    assert.throws(()=>one.end(), /no write begun/);
    one.begin();
    assert.throws(()=>one.begin(), /inside this opening's own/);
    assert.throws(()=>other.begin(), /one writer at a time/);
    assert.throws(()=>other.write([1]), /one writer at a time/);
    one.store(1, 3);
    one.end();
    assert.equal(other.write([2]), 4, 'one after another, each write whole');
    const into = new Int32Array(2);
    one.read(into);
    assert.deepEqual([...into], [2, 3]);
});

test('a begin from a generation read before: lost where any write began since, nothing changed',
    ()=>{
        const memory = createSeqlockMemory({ words: 2 });
        const one = openSeqlock(memory);
        const other = openSeqlock(memory);
        const into = new Int32Array(2);
        const read = one.tryRead(into);
        assert.equal(read, 0);
        other.write([5, 6]);
        assert.equal(one.begin(read), false, 'a write done between');
        assert.equal(one.generation(), 2, 'nothing changed');
        assert.throws(()=>one.store(0, 1), /no write begun/, 'and no write begun');
        assert.equal(one.begin(one.tryRead(into)), true, 'from the generation read again');
        assert.equal(other.begin(2), false, 'a write under way: refused, not thrown');
        assert.equal(other.begin(3), false, 'an odd generation names a write under way');
        one.store(0, 7);
        assert.equal(one.end(), 4);
        assert.equal(other.begin(), true, 'plain begin: the generation now');
        assert.throws(()=>one.begin(), /one writer at a time/, 'plain begin still throws');
        assert.equal(other.end(), 6);
        assert.throws(()=>one.begin(-1), RangeError);
        assert.throws(()=>one.begin(2 ** 32), RangeError);
        assert.throws(()=>one.begin(1.5), RangeError);
        // Past 2^31 writes the generation reads as an unsigned number and begins from it.
        const head = new Int32Array(memory.buffer, memory.at, 4);
        Atomics.store(head, 2, -2);
        assert.equal(one.generation(), 2 ** 32 - 2);
        assert.equal(one.begin(one.generation()), true);
        assert.equal(one.end(), 0, 'wraps to 0');
    });

test('a write left under way: a read ends bounded, a take-over makes the block whole again',
    ()=>{
        const memory = createSeqlockMemory({ words: 3 });
        const stopped = openSeqlock(memory);
        const host = openSeqlock(memory);
        stopped.write([1, 2, 3]);
        stopped.begin();
        stopped.store(0, 9);
        const into = new Int32Array(3);
        assert.equal(host.tryRead(into), -1);
        const started = performance.now();
        assert.throws(()=>host.read(into, 30), (/** @type {any} */ e)=>e instanceof WriteUnderWay
            && e.waitedMs >= 29 && /takeOver/.test(e.message));
        assert.ok(performance.now() - started < 1000, 'bounded by its timeout');
        assert.equal(host.takeOver([4, 5, 6]), 6, 'odd 3, two on to 5, ended at 6');
        assert.equal(host.read(into), 6);
        assert.deepEqual([...into], [4, 5, 6]);
        assert.throws(()=>stopped.end(), /taken over/, 'the stopped writer hears so');
        assert.equal(host.generation(), 6, 'and changes nothing');
        assert.equal(host.takeOver([0, 0, 0]), 8, 'with no write under way: one write');
    });

test('a seqlock placed: its words in its range, memory of another refused', ()=>{
    const buffer = new SharedArrayBuffer(4096);
    new Uint8Array(buffer).fill(0xa5);
    assert.equal(seqlockBytes({ words: 12 }), 64);
    assert.equal(seqlockBytes({ words: 13 }), 128);
    const lock = openSeqlock(createSeqlockMemory({ words: 13, memory: buffer, at: 128 }));
    lock.write(Array.from({ length: 13 }, (_, i)=>-1 - i));
    const bytes = new Uint8Array(buffer);
    assert.ok(bytes.subarray(0, 128).every(byte=>byte === 0xa5)
        && bytes.subarray(256).every(byte=>byte === 0xa5), 'nothing written outside its range');
    assert.throws(()=>openSeqlock({ buffer, at: 0 }), /^WrongLayout: seqlock: the memory at 0 is not a seqlock of this layout$/);
    assert.throws(()=>openSeqlock({ buffer, at: 64 + 1 }), /a place of 65/);
    const table = createTableMemory({ rows: 1, columns: ['a'], memory: buffer, at: 512 });
    assert.throws(()=>openSeqlock({ buffer: table.buffer, at: 512 }), /not a seqlock/);
    assert.throws(()=>createSeqlockMemory({ words: 0 }), /a count of words 0/);
    assert.throws(()=>lock.write([1, 2], 12), /2 words from 12/);
    assert.throws(()=>lock.store(13, 0), /no write begun/);
    lock.begin();
    assert.throws(()=>lock.store(13, 0), /no word 13/);
    lock.end();
    assert.throws(()=>lock.tryRead(new Int32Array(12)), /13 words into 12/);
    assert.throws(()=>openSeqlock(/** @type {any} */ ({ buffer: new ArrayBuffer(64), at: 0 })),
        /not shared/);
});
