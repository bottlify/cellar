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
import { CHECK, CLOSED, ENTRY_BITS, FRAME_BYTES, OUT, SEAM, TRIMMED, deltaOf, isUnmapped,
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
    assert.equal(table[3] & 3, SEAM, 'frame 4 is not mapped: a seam');
    assert.equal(table[1] & 3, CHECK | SEAM, 'unmapped');
    assert.equal(placeOf(table, 2 * FRAME_BYTES + 7), 5 * FRAME_BYTES + 7);
    assert.equal(placeOf(table, 3 * FRAME_BYTES + 1), 6 * FRAME_BYTES + 1);
    assert.equal(placeOf(table, FRAME_BYTES), -1);
    // Mapped apart: the frame before carries the seam.
    mapFrame(table, NULL, 3, 1 * FRAME_BYTES);
    assert.equal(table[2] & 3, SEAM);
});

test('deltas wrap mod 2^32: a high frame mapped low', ()=>{
    const table = tableOf(0x10000);
    mapFrame(table, NULL, 0xffff, 2 * FRAME_BYTES);
    assert.equal(deltaOf(table[0xffff]), (2 * FRAME_BYTES - 0xffff * FRAME_BYTES) >>> 0);
    assert.equal(placeOf(table, 0xffff * FRAME_BYTES + 3), 2 * FRAME_BYTES + 3);
    assert.equal(table[0xffff] & SEAM, SEAM, 'the space\'s last frame is followed by none');
});

test('paged out and trimmed come with CHECK, and the frame before gets a seam', ()=>{
    const table = tableOf(4);
    mapFrame(table, NULL, 0, 4 * FRAME_BYTES);
    mapFrame(table, NULL, 1, 5 * FRAME_BYTES);
    assert.equal(table[0] & 3, 0);
    for (const bit of [OUT, TRIMMED, CLOSED])
    {
        mapFrame(table, NULL, 1, bit === OUT ? -1 : 5 * FRAME_BYTES, bit);
        assert.equal(table[1] & (CHECK | bit), CHECK | bit, `bit ${bit} with CHECK`);
        // A window read from frame 0's entry into frame 1 meets the test too.
        assert.notEqual(table[0] & 3, 0, `the window across into a frame with bit ${bit}`);
        assert.equal(placeOf(table, FRAME_BYTES), -1);
    }
    mapFrame(table, NULL, 1, -1, OUT);
    assert.equal(isUnmapped(table[1], 1, NULL), false, 'paged out is not unmapped');
    mapFrame(table, NULL, 1, -1);
    assert.equal(isUnmapped(table[1], 1, NULL), true);
    assert.throws(()=>mapFrame(table, NULL, 1, -1, SEAM), /bits/);
    assert.throws(()=>mapFrame(table, NULL, 1, 100), /frame 1/);
});

test('a frame closed and opened: CHECK follows while no other reason holds it', ()=>{
    const table = tableOf(4);
    mapFrame(table, NULL, 0, 4 * FRAME_BYTES);
    mapFrame(table, NULL, 1, 5 * FRAME_BYTES);
    markFrameClosed(table, NULL, 1, true);
    assert.equal(table[1] & (CHECK | CLOSED), CHECK | CLOSED);
    assert.equal(table[0] & SEAM, SEAM);
    markFrameClosed(table, NULL, 1, false);
    assert.equal(table[1] & ENTRY_BITS & ~SEAM, 0);
    assert.equal(table[0] & 3, 0, 'the seam gone with it');
    // Trimmed and closed: opened, it stays CHECK for the trim.
    mapFrame(table, NULL, 1, 5 * FRAME_BYTES, TRIMMED | CLOSED);
    markFrameClosed(table, NULL, 1, false);
    assert.equal(table[1] & (CHECK | CLOSED | TRIMMED), CHECK | TRIMMED);
    // An unmapped frame keeps its CHECK whatever is said of its pages.
    markFrameClosed(table, NULL, 2, false);
    assert.equal(table[2] & CHECK, CHECK);
});

test('seams marked over a range as the entries say', ()=>{
    const table = tableOf(6);
    for (let frame = 0; frame < 6; frame++)
    {
        table[frame] = (8 * FRAME_BYTES) | SEAM;
    }
    markSeams(table, 0, 5);
    assert.deepEqual([...table].map(entry=>entry & 3), [0, 0, 0, 0, 0, SEAM]);
});
