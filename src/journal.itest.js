/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A journal is written on the hottest paths (a log call, a frame shown):
 * writing a record and reading one back make nothing on the heap, or the
 * collector it calls in costs more than the record.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { NOISE_BYTES, allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { createJournalMemory, openJournal } from './journal.js';

/** Records written, and read, a measured round (`bytesPerCall`). */
const CALLS = 20_000;

/**
 * The bytes `work(n)` makes a call, each call a record (`bytesPerCall`): counted
 * by the heap profiler, not by collections, which a loop starved by the machine's
 * load meets by its time, not by what it makes.
 *
 * @param {(n: number) => void} work
 */
const bytesOf = work=>{
    let n = 0;
    return bytesPerCall(()=>{
        work(n++);
    }, { calls: CALLS, empty: ()=>undefined });
};

test('writing a record and reading it back make nothing on the heap', { timeout: 40_000 },
    async()=>{
        // A view made for each record would be ~100 bytes on the heap a record.
        const journal = openJournal(createJournalMemory({ records: 1024, bytes: 1 << 16 }));
        let sum = 0;
        /** What a reader does with a record: its words added up, as an integer. */
        const take = (/** @type {DataView} */ record)=>
            (record.getUint32(0, true) + record.getUint32(8, true)) | 0;
        const written = await bytesOf(n=>{
            const view = journal.draft(16);
            view.setUint32(0, n, true);
            view.setFloat64(8, n * 0.5, true);
            journal.commit();
        });
        assert.ok(written < NOISE_BYTES, `${written.toFixed(2)} bytes a record written:`
            + ` ${allocatedWhere()}`);
        const read = await bytesOf(n=>{
            sum = (sum + (journal.read((journal.written() - 1 - (n % 512)) >>> 0, take) ?? 0))
                | 0;
        });
        assert.ok(read < NOISE_BYTES, `${read.toFixed(2)} bytes a record read:`
            + ` ${allocatedWhere()}`);
        assert.notEqual(sum, 0, 'the records were read');
    });
