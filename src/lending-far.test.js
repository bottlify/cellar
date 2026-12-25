/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A lending whose stash lies past the buffer the memory's first views share, as a process that
 * starts late places it: a claim's copy goes into the stash whole, wherever the lent bytes lie.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { bufferReaching } from './bytes.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';
import { createMemory } from './memory.js';

test('a lend claimed before it is read is read as it was, its stash past the memory\'s first'
    + ' buffer', async()=>{
    const run = await createMemory({ memory: { hot: 96 << 20 }, threads: 4 });
    const ram = run.place(3 << 20);
    const first = bufferReaching(run.memory, ram + (3 << 20)).byteLength;
    run.place(40 << 20);
    const shape = { slots: 64, stash: 1 << 20 };
    const at = run.place(lendingBytes(shape));
    assert.ok(at > first, `a lending at ${at}, the first buffer of ${first}`);
    const lending = createLendingMemory({ memory: run.memory, at, ...shape });
    const lender = openLender(lending, { base: 0 }, { identity: run.identity });
    const borrower = openBorrower(lending, { base: 0 }, { identity: run.identity });
    const bytes = new Uint8Array(bufferReaching(run.memory, ram + (3 << 20)), ram, 3 << 20);
    for (const length of [4, 40, 5000, 200_000])
    {
        bytes.fill(7, 0, length);
        const lend = lender.lend(ram, length);
        lender.claim(ram, length);
        bytes.fill(9, 0, length);
        const read = new Uint8Array(length);
        borrower.copyInto(lend, read);
        assert.ok(read.every(byte=>byte === 7), `${length} bytes as they were lent`);
    }
    borrower.close();
    lender.close();
    run.close();
});
