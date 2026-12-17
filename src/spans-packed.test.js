/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Small values packed in grains: a slot each, its slab its placer's, given back
 * slot by slot and the slab with its last; the memory a Windows registry hive's
 * values take; a refusal, a thread said gone, and a memory grown under them.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { PACKED_MOST, createSpansMemory, onSlabStep, openSpans, spansBytes } from './spans.js';
import { NoRoom } from './reader.js';
import { bufferReaching } from './bytes.js';
import { tableOf } from './identity.fixture.js';

const KIB = 1024;

/**
 * The sizes of the values a 64-bit machine's registry hive is made with
 * (Bottlify's `createHive({ machine64: true })`): 345 values, 6746 bytes.
 */
const HIVE = [11, 5, 11, 5, 11, 5, 11, 5, 11, 5, 11, 5, 11, 5, 11, 5, 11, 5, 11, 5, 10, 5, 10, 5,
    10, 5, 10, 5, 11, 5, 11, 5, 12, 5, 12, 5, 8, 8, 39, 39, 39, 39, 9, 9, 39, 39, 17, 17, 39, 39,
    39, 29, 29, 39, 39, 19, 19, 39, 31, 31, 39, 23, 23, 39, 35, 35, 39, 23, 23, 39, 35, 35, 39,
    23, 23, 39, 35, 35, 39, 23, 23, 39, 35, 35, 39, 7, 7, 39, 11, 11, 39, 8, 8, 39, 12, 10, 45,
    45, 45, 45, 17, 17, 30, 23, 36, 17, 30, 11, 17, 23, 23, 36, 23, 36, 17, 30, 11, 17, 14, 14,
    11, 11, 44, 56, 47, 64, 46, 44, 56, 47, 64, 46, 4, 5, 40, 15, 21, 11, 11, 4, 5, 40, 15, 21,
    11, 11, 26, 13, 10, 31, 4, 4, 41, 4, 4, 11, 12, 13, 11, 12, 13, 56, 4, 4, 4, 43, 14, 12, 11,
    4, 4, 4, 43, 12, 12, 4, 4, 4, 4, 50, 11, 12, 4, 4, 4, 4, 33, 10, 12, 10, 4, 4, 4, 43, 12, 12,
    16, 4, 4, 4, 33, 14, 12, 9, 4, 4, 4, 41, 28, 12, 19, 4, 4, 4, 43, 15, 12, 15, 4, 4, 4, 32,
    14, 12, 13, 4, 4, 4, 43, 7, 12, 8, 4, 4, 4, 43, 40, 12, 4, 4, 4, 35, 18, 12, 4, 4, 4, 43, 13,
    12, 4, 4, 4, 43, 35, 12, 4, 4, 4, 43, 18, 12, 4, 11, 4, 11, 4, 11, 4, 11, 4, 11, 4, 11, 4,
    11, 4, 11, 4, 11, 4, 11, 4, 11, 4, 11, 4, 11, 4, 11, 4, 11, 4, 11, 4, 11, 4, 11, 40, 38, 40,
    38, 42, 14, 42, 14, 46, 13, 46, 13, 65, 47, 65, 47, 45, 24, 45, 24, 54, 17, 54, 17, 40, 40,
    40, 33, 13, 31, 4, 13, 8, 4, 4, 13, 8, 4, 4, 39, 51, 42, 59, 44, 48, 63, 17];

/** Spans of `bytes` in a buffer of their own, and `count` openings of a table of 8. @param {number} bytes */
const spansOf = (bytes, count = 2)=>{
    const ids = tableOf(8, 5);
    const memory = createSpansMemory({ bytes });
    const openings = Array.from({ length: count }, ()=>openSpans(memory, { identity: ids.join() }));
    return { ids, memory, openings };
};

test('small values share a grain, a slot each: zeros, a multiple of 8, given back slot by slot and'
    + ' the grain with its last', ()=>{
    const { memory, openings: [a, b] } = spansOf(64 * KIB);
    const bytes = new Uint8Array(/** @type {SharedArrayBuffer} */ (memory.memory));
    const values = Array.from({ length: 30 }, ()=>a.place(13));
    assert.ok(values.every(at=>at % 8 === 0 && a.holds(at) && a.lengthOf(at) === 16));
    assert.equal(new Set(values.map(at=>at - at % 512)).size, 1, '30 slots of 16 in one grain');
    assert.deepEqual([a.figures().usedBytes, a.figures().packed, a.figures().packedBytes],
        [512, 30, 480]);
    for (const at of values)
    {
        bytes.fill(9, at, at + 16);
    }
    // Given by another opening, placed again: zeros, in the same slot.
    b.give(values[7]);
    assert.equal(a.holds(values[7]), false);
    assert.equal(a.place(16), values[7]);
    assert.ok(bytes.subarray(values[7], values[7] + 16).every(byte=>byte === 0));
    // Another size is another class: overwritten by a give and a place.
    a.give(values[0]);
    const longer = a.place(100);
    assert.equal(a.lengthOf(longer), 120);
    assert.notEqual(longer - longer % 512, values[0] - values[0] % 512);
    assert.equal(a.ownerOf(longer), a.ownerOf(values[1]));
    assert.equal(a.lenderOf(longer), 0);
    for (const at of [...values.slice(1), longer])
    {
        a.give(at);
    }
    const { usedBytes, packed, packedBytes } = a.figures();
    assert.deepEqual([usedBytes, packed, packedBytes, a.empty()], [0, 0, 0, true]);
    assert.throws(()=>a.give(values[3]), /spans: no span placed at/);
    // A value past the most packed is a span of its own.
    assert.equal(a.place(PACKED_MOST + 1) % 512, 0);
});

test('a packed value is not lent, grows only in its slot, and its grain is no span to give', ()=>{
    const { openings: [a, b] } = spansOf(16 * KIB);
    const at = a.place(20);
    const other = b.ownerOf(b.place(512));
    assert.throws(()=>a.lend(at, other), /packed in a grain with others/);
    assert.equal(a.grow(at, 24), at);
    assert.throws(()=>a.grow(at, 25), e=>e instanceof NoRoom && e.reason === 'after');
    const grain = at - at % 512;
    assert.throws(()=>a.give(grain), /spans: no span placed at/);
    assert.throws(()=>a.ownerOf(grain), /spans: no span placed at/);
    assert.throws(()=>a.give(at + 8), /spans: no span placed at/, 'a slot not held');
});

test('a hive\'s 345 values take 2x their bytes; 20 000 of 20 bytes 1.3x', ()=>{
    const { openings: [a] } = spansOf(64 * KIB, 1);
    const data = HIVE.reduce((sum, length)=>sum + length, 0);
    assert.deepEqual([HIVE.length, data], [345, 6746]);
    const hive = HIVE.map(length=>a.place(length));
    const { usedBytes } = a.figures();
    assert.ok(usedBytes <= 2 * data, `${usedBytes} bytes for ${data}`);
    for (const at of hive)
    {
        a.give(at);
    }
    assert.ok(a.empty());
    const { openings: [many] } = spansOf(1024 * KIB, 1);
    for (let n = 0; n < 20_000; n++)
    {
        many.place(20);
    }
    assert.ok(many.figures().usedBytes <= 1.3 * 20_000 * 20, `${many.figures().usedBytes}`);
});

test('values placed and given at random sizes: the slabs stay few, and all given leaves none', ()=>{
    const { openings: [a] } = spansOf(1024 * KIB, 1);
    /** @type {number[]} */
    const held = [];
    let seed = 7;
    const random = (/** @type {number} */ n)=>{
        seed = seed * 1103515245 + 12345 & 0x7fffffff;
        return seed % n;
    };
    let worst = 1;
    for (let step = 0; step < 40_000; step++)
    {
        if (random(held.length > 3000 ? 2 : 3) === 0 && held.length > 0)
        {
            a.give(held.splice(random(held.length), 1)[0]);
        }
        else
        {
            held.push(a.place(1 + random(PACKED_MOST)));
        }
        const { usedBytes, packedBytes } = a.figures();
        if (packedBytes > 64 * KIB)
        {
            worst = Math.max(worst, usedBytes / packedBytes);
        }
    }
    // A slab holds a value at least, and at most one slab of each class stands half empty.
    assert.ok(worst < 1.6, `${worst}`);
    for (const at of held)
    {
        a.give(at);
    }
    assert.ok(a.empty());
    assert.equal(a.figures().packed, 0);
});

test('spans full: a packed value is NoRoom (pieces); placeIfRoom -1', ()=>{
    const { openings: [a] } = spansOf(4 * KIB, 1);
    const spans = Array.from({ length: 8 }, ()=>a.place(512));
    assert.throws(()=>a.place(8), e=>e instanceof NoRoom && e.reason === 'pieces');
    assert.equal(a.placeIfRoom(8), -1);
    a.give(spans[3]);
    const at = a.place(8);
    assert.equal(at - at % 512, spans[3], 'the grain given back is the slab');
});

test('a thread said gone: its slabs given back with every value in them, another\'s kept; two'
    + ' threads never share a slab', ()=>{
    const { ids, openings: [a, b] } = spansOf(64 * KIB);
    const mine = Array.from({ length: 10 }, ()=>a.place(30));
    const theirs = Array.from({ length: 10 }, ()=>b.place(30));
    const grains = (/** @type {number[]} */ values)=>new Set(values.map(at=>at - at % 512));
    assert.equal([...grains(mine)].filter(grain=>grains(theirs).has(grain)).length, 0);
    ids.gone(a.ownerOf(mine[0]));
    assert.ok(mine.every(at=>!b.holds(at)));
    assert.ok(theirs.every(at=>b.holds(at)));
    assert.deepEqual([b.figures().packed, b.figures().usedBytes], [10, 512]);
    // The list of the class still leads to the slab left, and through no slab given back.
    const next = b.place(30);
    assert.equal(next - next % 512, theirs[0] - theirs[0] % 512);
});

test('a memory grown under packed values: they stay where they are, read through the memory as it'
    + ' is now', ()=>{
    const ids = tableOf(8, 5);
    const memory = new WebAssembly.Memory({ initial: 2, maximum: 8, shared: true });
    const where = createSpansMemory({ bytes: 16 * KIB, memory, at: 0 });
    assert.ok(spansBytes({ bytes: 16 * KIB }) <= 2 * 65536);
    const spans = openSpans(where, { identity: ids.join() });
    const at = spans.place(11);
    new Uint8Array(memory.buffer, at, 11).set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    memory.grow(2);
    const next = spans.place(11);
    assert.equal(next - next % 512, at - at % 512);
    assert.deepEqual([...new Uint8Array(bufferReaching(memory, at + 11), at, 11)],
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    spans.give(at);
    spans.give(next);
    assert.ok(spans.empty());
});

/**
 * A change of a slab stopped after its `n`th store, as a thread that ended there
 * leaves it: true where it stopped, false where it had fewer.
 *
 * @param {number} n @param {() => unknown} change
 */
const stoppedAt = (n, change)=>{
    let stores = 0;
    onSlabStep(()=>{
        if (++stores === n)
        {
            throw new Error('stopped');
        }
    });
    try
    {
        change();
        return false;
    }
    catch (e){
        if (/** @type {Error} */ (e).message !== 'stopped')
        {
            throw e;
        }
        return true;
    }
    finally
    {
        onSlabStep(null);
    }
};

test('a thread that ends at any store of a slab\'s change, said gone: no slot given twice, every'
    + ' value of the others kept, the counts as the slabs say', ()=>{
    /** What a stopped thread does to the slabs, a step of it at a time. */
    const changes = /** @type {[string, (s: any, them: any, kept: number[]) => void][]} */ ([
        ['a slab made', s=>s.place(40)],
        ['a slab filled, off its list', s=>{
            for (let n = 0; n < 12; n++)
            {
                s.place(40);
            }
        }],
        ['another\'s value given, its slab on its list again', (s, them, kept)=>s.give(kept[0])],
        ['another\'s last value given, its slab with it', (s, them, kept)=>{
            for (const at of kept.splice(0))
            {
                s.give(at);
            }
        }],
    ]);
    for (const [what, change] of changes)
    {
        for (let n = 1; ; n++)
        {
            const { ids, memory, openings: [a, b, c] } = spansOf(64 * KIB, 3);
            const bytes = new Uint8Array(/** @type {SharedArrayBuffer} */ (memory.memory));
            // Another's values: a slab full and off its list, one with room on it.
            /** @type {number[]} */
            const kept = Array.from({ length: 12 + 3 }, ()=>b.place(40));
            const other = [...kept];
            const id = a.ownerOf(a.place(PACKED_MOST + 1));
            const stopped = stoppedAt(n, ()=>change(a, b, kept));
            if (stopped)
            {
                // Ended inside the change, it never gave the lock back (word 3 its holder).
                new Int32Array(/** @type {SharedArrayBuffer} */ (memory.memory), memory.at, 4)[3] = id;
            }
            ids.gone(id);
            /** @type {Map<number, number>} */
            const live = new Map(other.filter(at=>b.holds(at)).map(at=>[at, 40]));
            for (let round = 0; round < 40; round++)
            {
                for (const [s, length] of /** @type {[any, number][]} */ ([[c, 512], [b, 40],
                    [c, 40], [c, 8], [b, 240], [c, 1024]]))
                {
                    const at = s.placeIfRoom(length);
                    if (at < 0)
                    {
                        continue;
                    }
                    for (const [from, held] of live)
                    {
                        assert.ok(at + length <= from || from + held <= at,
                            `${what}, stopped at store ${n}: ${at} given inside ${from}`);
                    }
                    live.set(at, s.lengthOf(at));
                    if (length > PACKED_MOST)
                    {
                        // A span over a grain a slab's mark may be left on: written all
                        // over, a grain of it is still no slab whose slot to give.
                        bytes.fill(0xff, at, at + length);
                        for (let inside = at + 24; inside < at + length; inside += 40)
                        {
                            assert.equal(s.giveIfPlaced(inside), false, `${what}, ${n}`);
                        }
                    }
                }
            }
            const packed = [...live.values()].filter(length=>length <= PACKED_MOST);
            assert.deepEqual([b.figures().packed, b.figures().packedBytes],
                [packed.length, packed.reduce((sum, length)=>sum + length, 0)],
                `${what}, stopped at store ${n}: the counts`);
            for (const at of live.keys())
            {
                b.give(at);
            }
            assert.ok(b.empty(), `${what}, stopped at store ${n}: all given back`);
            if (!stopped)
            {
                break;
            }
        }
    }
});

test('a lock broken for a repair passes straight to the repair: a thread that ended giving a slab'
    + ' back leaves its grain to no span placed before the repair', ()=>{
    const { ids, memory, openings: [a, b, c] } = spansOf(64 * KIB, 3);
    const id = a.ownerOf(a.place(PACKED_MOST + 1));
    const value = b.place(40);
    // Its slab given back with its last value, stopped after the grain went to the buddy.
    let stores = 0;
    onSlabStep(()=>{
        if (++stores === 8)
        {
            throw new Error('stopped');
        }
    });
    assert.throws(()=>a.give(value), /stopped/);
    onSlabStep(null);
    const lock = new Int32Array(/** @type {SharedArrayBuffer} */ (memory.memory), memory.at, 4);
    Atomics.store(lock, 3, id);
    // Another thread takes the lock the moment the repair lets it go, if it ever does.
    const exchange = Atomics.compareExchange;
    /** @type {number[]} */
    const placed = [];
    /** @param {any} array @param {number} index @param {number} expected @param {number} replacement */
    const watched = (array, index, expected, replacement)=>{
        const was = exchange(array, index, expected, replacement);
        if (array.buffer === memory.memory && index === memory.at / 4 + 3 && was === id
            && replacement === 0 && placed.length === 0)
        {
            placed.push(c.place(512));
        }
        return was;
    };
    Atomics.compareExchange = /** @type {any} */ (watched);
    try
    {
        ids.gone(id);
    }
    finally
    {
        Atomics.compareExchange = exchange;
    }
    const span = placed[0] ?? c.place(512);
    assert.ok(c.holds(span), 'the span placed is held');
    assert.equal(c.lengthOf(span), 512);
    c.give(span);
    assert.ok(c.empty());
});

test('a slot free in a slab of the opening is said beside the largest free block: spans of a'
    + ' grain, one value of 240 bytes placed, the second placed too', ()=>{
    const { openings: [a, b] } = spansOf(512);
    const first = a.place(240);
    assert.deepEqual([a.figures().largestBytes, a.figures().largestSlotBytes], [0, 240]);
    assert.equal(b.figures().largestSlotBytes, 0, 'another opening\'s slab is not its');
    const second = a.place(240);
    assert.notEqual(second, first);
    assert.deepEqual([a.figures().largestBytes, a.figures().largestSlotBytes], [0, 0]);
    a.give(first);
    assert.equal(a.figures().largestSlotBytes, 240);
});
