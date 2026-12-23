/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A copy between two views of one run's memory made over buffers before and after it
 * grew (`copyWithinRun`): within the memory, nothing made a copy; refused, nothing
 * copied, for views of another memory or a range past a view.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { createMemory } from './memory.js';
import { RUN_MAGIC, copyWithinRun, markRun } from './same-memory.js';
import { zero } from './bytes.js';
import { bytesPerCall } from './allocation.fixture.js';
import { createLendingMemory, lendingBytes, openBorrower } from './lending.js';

const MIB = 1 << 20;

/**
 * A run with a view placed before its memory grew and one placed after, past the end of
 * the buffer the first was made over.
 */
const grownRun = async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB, reserve: 64 * MIB } });
    const before = run.memory.buffer;
    const ring = new Uint8Array(before, run.place(65536), 65536);
    const reaching = run.place(32 * MIB, { reaching: true });
    const at = reaching + 32 * MIB - 65536;
    run.reach(reaching, at - reaching, at - reaching + 65536);
    const after = run.memory.buffer;
    assert.ok(after !== before && at >= before.byteLength, 'the memory grew past the first');
    const room = new Uint8Array(after, at, 65536);
    return { run, ring, room };
};

test('a view of the memory before it grew and one after copy within it, both ways', async()=>{
    const { run, ring, room } = await grownRun();
    ring.set(Uint8Array.from({ length: 4096 }, (_, i)=>i * 7), 100);
    assert.equal(copyWithinRun(room, 9, ring, 100, 4000), true);
    assert.deepEqual(room.subarray(9, 4009), ring.subarray(100, 4100));
    room.fill(5, 0, 300);
    assert.equal(copyWithinRun(ring, 0, room, 0, 300), true, 'into the older view');
    assert.ok(ring.subarray(0, 300).every(byte=>byte === 5));
    // Overlapping, within one view: as copyWithin moves bytes.
    room.set([1, 2, 3, 4], 1000);
    assert.equal(copyWithinRun(room, 1002, room, 1000, 4), true);
    assert.deepEqual([...room.subarray(1000, 1006)], [1, 2, 1, 2, 3, 4]);
    run.close();
});

test('views of another memory, of a plain buffer, or a range past a view are refused, nothing'
    + ' copied', async()=>{
    const { run, ring, room } = await grownRun();
    const other = await createMemory({ memory: { hot: 16 * MIB } });
    const foreign = new Uint8Array(other.memory.buffer, other.place(65536), 65536);
    foreign.fill(3);
    room.fill(0);
    assert.equal(copyWithinRun(room, 0, foreign, 0, 100), false, 'another run');
    assert.equal(copyWithinRun(foreign, 0, room, 0, 100), false, 'into another run');
    assert.equal(copyWithinRun(room, 0, new Uint8Array(100).fill(3), 0, 100), false, 'own bytes');
    const plain = new Uint8Array(new SharedArrayBuffer(1 << 16)).fill(3);
    assert.equal(copyWithinRun(room, 0, plain, 0, 100), false, 'a plain shared buffer');
    assert.equal(copyWithinRun(room, 65500, ring, 0, 100), false, 'past the target');
    assert.equal(copyWithinRun(room, 0, ring, 65500, 100), false, 'past the source');
    assert.equal(copyWithinRun(room, -1, ring, 0, 100), false, 'before the target');
    assert.ok(room.every(byte=>byte === 0), 'nothing copied');
    other.close();
    run.close();
});

test('a copy across the grow makes nothing', async()=>{
    const { run, ring, room } = await grownRun();
    let n = 0;
    const bytes = await bytesPerCall(()=>{
        const at = (n++ & 31) * 1024;
        copyWithinRun(room, at, ring, at, 1024);
        return undefined;
    }, { calls: 4000, empty: ()=>{
        n++;
        return undefined;
    } });
    assert.ok(bytes < 1, `${bytes.toFixed(2)} bytes a copy`);
    run.close();
});

test('a borrower\'s read of the memory into a view of it made after a grow makes nothing',
    async()=>{
        const { run, ring, room } = await grownRun();
        const slots = 8;
        const stash = 4096;
        const at = run.place(lendingBytes({ slots, stash }));
        const lending = createLendingMemory({ memory: run.memory, at, slots, stash });
        const borrower = openBorrower(lending, {}, { identity: run.identity });
        ring.set(Uint8Array.from({ length: 2048 }, (_, i)=>i * 3));
        borrower.readInto(ring.byteOffset, 2048, room, 10);
        assert.deepEqual(room.subarray(10, 2058), ring.subarray(0, 2048));
        let n = 0;
        const bytes = await bytesPerCall(()=>{
            const from = (n++ & 31) * 1024;
            borrower.readInto(ring.byteOffset + from, 1024, room, from);
            return undefined;
        }, { calls: 4000, empty: ()=>{
            n++;
            return undefined;
        } });
        assert.ok(bytes < 1, `${bytes.toFixed(2)} bytes a read`);
        // A scalar read into the reader's own bytes, outside the memory: byte by byte.
        const word = new Uint8Array(4);
        borrower.readInto(ring.byteOffset + 3, 4, word, 0);
        assert.deepEqual([...word], [9, 12, 15, 18]);
        const short = await bytesPerCall(()=>{
            borrower.readInto(ring.byteOffset + (n++ & 1023), 4, word, 0);
            return undefined;
        }, { calls: 4000, empty: ()=>{
            n++;
            return undefined;
        } });
        assert.ok(short < 1, `${short.toFixed(2)} bytes a scalar read`);
        borrower.close();
        run.close();
    });

test('a copy at any two places of a run, overlapping or not, moves the bytes `copyWithin` does',
    async()=>{
        const { run, ring } = await grownRun();
        const older = new Uint8Array(ring.buffer, ring.byteOffset + 1, 200);
        const newer = new Uint8Array(run.memory.buffer, ring.byteOffset + 1, 200);
        const model = new Uint8Array(200);
        for (let from = 40; from < 48; from++)
        {
            for (let at = 0; at < 90; at++)
            {
                for (const length of [0, 1, 2, 3, 4, 5, 7, 8, 11, 30, 41])
                {
                    for (let k = 0; k < 200; k++)
                    {
                        model[k] = older[k] = k + at;
                    }
                    model.copyWithin(at, from, from + length);
                    assert.equal(copyWithinRun(newer, at, older, from, length), true);
                    assert.ok(model.every((byte, k)=>byte === newer[k]),
                        `${length} bytes from ${from} to ${at}`);
                }
            }
        }
        run.close();
    });

test('a copy and a zeroing far up a memory make no number on the heap', async()=>{
    // A place past 2^31 is one in Node, past 2^30 in a browser: sparse, few pages touched.
    const buffer = new SharedArrayBuffer(3 * 2 ** 30);
    markRun(new Int32Array(buffer, 0, 16));
    Atomics.store(new Int32Array(buffer, 0, 1), 0, RUN_MAGIC);
    const low = new Uint8Array(buffer, MIB, 65536);
    const high = new Uint8Array(buffer, 5 * 2 ** 29, 65536);
    // Another buffer of the same run, as a grow answers.
    const other = new SharedArrayBuffer(5 * 2 ** 29);
    new Int32Array(other).set(new Int32Array(buffer, 0, 16));
    const before = new Uint8Array(other, MIB, 65536);
    let n = 0;
    const empty = ()=>{
        n++;
        return undefined;
    };
    for (const [what, body] of /** @type {[string, () => undefined][]} */ ([
        ['copy', ()=>{
            copyWithinRun(high, (n++ & 1023) * 4, low, 8, 254);
            return undefined;
        }],
        ['copy between two buffers', ()=>{
            copyWithinRun(high, (n++ & 1023) * 4, before, 8, 254);
            return undefined;
        }],
        ['zeroing', ()=>{
            zero(high, n++ & 1023, 300);
            return undefined;
        }]]))
    {
        // What its optimized code makes, which on a loaded machine comes late: the code before it
        // makes a number of the view's own place, and the collection a reading begins with drops
        // code optimized for objects of the tests before.
        let bytes = Infinity;
        for (let reading = 0; reading < 8 && bytes >= 1; reading++)
        {
            for (let turn = 0; turn < 20; turn++)
            {
                for (let call = 0; call < 2000; call++)
                {
                    body();
                }
                await new Promise(resolve=>setTimeout(resolve, 2));
            }
            bytes = await bytesPerCall(body, { calls: 4000, empty });
        }
        assert.ok(bytes < 1, `${bytes.toFixed(2)} bytes a ${what}`);
    }
});
