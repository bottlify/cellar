/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A lending made in a range of a run's memory: its stash is not written as it is made, so it costs
 * its process no memory till a lend is copied there, and what lay in the range before is no matter.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from './test.fixture.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';
import { createMemory } from './memory.js';

const MIB = 1 << 20;
const SMAPS = '/proc/self/smaps_rollup';
const resident = ()=>Number(/^Rss:\s+(\d+)/m.exec(readFileSync(SMAPS, 'utf8'))?.[1]) / 1024;

test('a lending made costs no resident page of its stash',
    { skip: !existsSync(SMAPS) && 'no smaps_rollup here' }, async()=>{
        const run = await createMemory({ memory: { hot: 128 * MIB }, threads: 2 });
        const make = (/** @type {number} */ stash)=>createLendingMemory({ memory: run.memory,
            at: run.place(lendingBytes({ slots: 64, stash })), slots: 64, stash });
        make(4096);
        resident();
        const before = resident();
        const { at, stash } = make(16 * MIB);
        const after = resident();
        assert.ok(after - before < 2, `${after - before} MiB for a stash of 16 not used`);
        new Uint8Array(run.memory.buffer, at, stash).fill(1);
        assert.ok(resident() - after > 13, 'the measure sees what is written');
        run.close();
    });

test('a lending made where other bytes lay lends and copies as in fresh memory', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 2 });
    const shape = { slots: 64, stash: 64 * 1024 };
    const at = run.place(lendingBytes(shape));
    new Uint8Array(run.memory.buffer, at, lendingBytes(shape)).fill(0xff);
    const lending = createLendingMemory({ memory: run.memory, at, ...shape });
    const from = run.place(MIB);
    const bytes = new Uint8Array(run.memory.buffer, from, MIB);
    const lender = openLender(lending, {}, { identity: run.identity });
    const other = run.identity.identities.join();
    const borrower = openBorrower(lending, {}, { identity: other });
    for (let round = 0; round < 40; round++)
    {
        const length = 1 + round * 1511;
        bytes.fill(round + 1, 0, length);
        const lend = lender.lend(from, length);
        // Written over before it is read: copied into the stash first.
        lender.claim(from, length);
        bytes.fill(0xee, 0, length);
        const seen = new Uint8Array(length);
        assert.equal(borrower.copyInto(lend, seen), true, `round ${round}`);
        assert.ok(seen.every(byte=>byte === round + 1), `round ${round}`);
    }
    assert.ok(lender.figures().stashed > 0, 'copied into the stash');
    run.close();
});
