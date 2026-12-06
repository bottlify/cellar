/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The frame table's format: what a reader testing `entry & 3` finds for every
 * state a writer leaves a frame in.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { FRAME_BYTES, FRAME_CHECK, FRAME_CLOSED, FRAME_ENTRY_BITS, FRAME_OUT, FRAME_SEAM,
    FRAME_TRIMMED, deltaOf, isUnmapped, readPlace,
    mapFrame, markFrameClosed, markSeams, placeOf } from './frame-table.js';

const NULL = 15 * FRAME_BYTES;

/** A table of `count` frames, every one unmapped. @param {number} count */
const tableOf = count=>{
    const table = new Uint32Array(new SharedArrayBuffer(count * 4));
    for (let frame = 0; frame < count; frame++)
    {
        mapFrame(table, NULL, frame, -1);
    }
    return table;
};

test('a mapped frame is its delta alone; frames that follow one another have no seam', ()=>{
    const table = tableOf(8);
    mapFrame(table, NULL, 2, 5 * FRAME_BYTES);
    mapFrame(table, NULL, 3, 6 * FRAME_BYTES);
    assert.equal(table[2] & 3, 0, 'frame 3 follows frame 2: no bit');
    assert.equal(table[3] & 3, FRAME_SEAM, 'frame 4 is not mapped: a seam');
    assert.equal(table[1] & 3, FRAME_CHECK | FRAME_SEAM, 'unmapped');
    assert.equal(placeOf(table, 2 * FRAME_BYTES + 7), 5 * FRAME_BYTES + 7);
    assert.equal(placeOf(table, 3 * FRAME_BYTES + 1), 6 * FRAME_BYTES + 1);
    assert.equal(placeOf(table, FRAME_BYTES), -1);
    // Mapped apart: the frame before carries the seam.
    mapFrame(table, NULL, 3, 1 * FRAME_BYTES);
    assert.equal(table[2] & 3, FRAME_SEAM);
});

test('deltas wrap mod 2^32: a high frame mapped low', ()=>{
    const table = tableOf(0x10000);
    mapFrame(table, NULL, 0xffff, 2 * FRAME_BYTES);
    assert.equal(deltaOf(table[0xffff]), (2 * FRAME_BYTES - 0xffff * FRAME_BYTES) >>> 0);
    assert.equal(placeOf(table, 0xffff * FRAME_BYTES + 3), 2 * FRAME_BYTES + 3);
    assert.equal(table[0xffff] & FRAME_SEAM, FRAME_SEAM,
        'the space\'s last frame is followed by none');
});

test('paged out and trimmed come with FRAME_CHECK, and the frame before gets a seam', ()=>{
    const table = tableOf(4);
    mapFrame(table, NULL, 0, 4 * FRAME_BYTES);
    mapFrame(table, NULL, 1, 5 * FRAME_BYTES);
    assert.equal(table[0] & 3, 0);
    for (const bit of [FRAME_OUT, FRAME_TRIMMED, FRAME_CLOSED])
    {
        mapFrame(table, NULL, 1, bit === FRAME_OUT ? -1 : 5 * FRAME_BYTES, bit);
        assert.equal(table[1] & (FRAME_CHECK | bit), FRAME_CHECK | bit, `bit ${bit} with CHECK`);
        // A window read from frame 0's entry into frame 1 meets the test too.
        assert.notEqual(table[0] & 3, 0, `the window across into a frame with bit ${bit}`);
        assert.equal(placeOf(table, FRAME_BYTES), -1);
    }
    mapFrame(table, NULL, 1, -1, FRAME_OUT);
    assert.equal(isUnmapped(table[1], 1, NULL), false, 'paged out is not unmapped');
    mapFrame(table, NULL, 1, -1);
    assert.equal(isUnmapped(table[1], 1, NULL), true);
    assert.throws(()=>mapFrame(table, NULL, 1, -1, FRAME_SEAM), /bits/);
    assert.throws(()=>mapFrame(table, NULL, 1, 100), /frame 1/);
});

test('a frame closed and opened: FRAME_CHECK follows while no other reason holds it', ()=>{
    const table = tableOf(4);
    mapFrame(table, NULL, 0, 4 * FRAME_BYTES);
    mapFrame(table, NULL, 1, 5 * FRAME_BYTES);
    markFrameClosed(table, NULL, 1, true);
    assert.equal(table[1] & (FRAME_CHECK | FRAME_CLOSED), FRAME_CHECK | FRAME_CLOSED);
    assert.equal(table[0] & FRAME_SEAM, FRAME_SEAM);
    markFrameClosed(table, NULL, 1, false);
    assert.equal(table[1] & FRAME_ENTRY_BITS & ~FRAME_SEAM, 0);
    assert.equal(table[0] & 3, 0, 'the seam gone with it');
    // Trimmed and closed: opened, it stays FRAME_CHECK for the trim.
    mapFrame(table, NULL, 1, 5 * FRAME_BYTES, FRAME_TRIMMED | FRAME_CLOSED);
    markFrameClosed(table, NULL, 1, false);
    assert.equal(table[1] & (FRAME_CHECK | FRAME_CLOSED | FRAME_TRIMMED),
        FRAME_CHECK | FRAME_TRIMMED);
    // An unmapped frame keeps its FRAME_CHECK whatever is said of its pages.
    markFrameClosed(table, NULL, 2, false);
    assert.equal(table[2] & FRAME_CHECK, FRAME_CHECK);
});

test('seams marked over a range as the entries say', ()=>{
    const table = tableOf(6);
    for (let frame = 0; frame < 6; frame++)
    {
        table[frame] = (8 * FRAME_BYTES) | FRAME_SEAM;
    }
    markSeams(table, 0, 5);
    assert.deepEqual([...table].map(entry=>entry & 3), [0, 0, 0, 0, 0, FRAME_SEAM]);
});

test('the reader\'s contract over every state a frame is left in: a place, fault or real',
    ()=>{
        const table = new Uint32Array(new SharedArrayBuffer(16));
        const physical = 9 * FRAME_BYTES;
        const address = FRAME_BYTES + 0x1234;
        const open = ()=>true;
        const shut = ()=>false;
        for (const reasons of [0, FRAME_CLOSED, FRAME_OUT, FRAME_TRIMMED,
            FRAME_CLOSED | FRAME_OUT, FRAME_CLOSED | FRAME_TRIMMED, FRAME_OUT | FRAME_TRIMMED,
            FRAME_CLOSED | FRAME_OUT | FRAME_TRIMMED])
        {
            // Mapped, with the next frame following it or not (SEAM).
            for (const next of [physical + FRAME_BYTES, -1])
            {
                mapFrame(table, NULL, 2, next);
                mapFrame(table, NULL, 1, reasons & FRAME_OUT ? -1 : physical, reasons);
                const entry = table[1];
                const said = `reasons ${reasons}, next ${next}`;
                if (reasons === 0)
                {
                    assert.equal(readPlace(table, NULL, address, shut), physical + 0x1234, said);
                    // The guest's own mask of its entry word, a word's bits, not a position.
                    // eslint-disable-next-line style/no-bit-align
                    assert.equal((address + (entry & ~3)) >>> 0, physical + 0x1234,
                        `${said}: the fast path's own sum`);
                }
                else if ((reasons & (FRAME_OUT | FRAME_TRIMMED)) !== 0)
                {
                    assert.equal(readPlace(table, NULL, address, open), 'fault', said);
                }
                else
                {
                    assert.equal(readPlace(table, NULL, address, open), physical + 0x1234, said);
                    assert.equal(readPlace(table, NULL, address, shut), 'real', said);
                    // What a slow path that masked & ~3 would read: off by the reason's bits.
                    // eslint-disable-next-line style/no-bit-align
                    assert.notEqual((address + (entry & ~3)) >>> 0, physical + 0x1234, said);
                }
            }
        }
        mapFrame(table, NULL, 1, -1);
        assert.equal(readPlace(table, NULL, address, open), 'real', 'unmapped');
    });
