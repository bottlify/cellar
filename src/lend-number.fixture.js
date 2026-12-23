/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Prints the bytes a lend's round makes - lent, begun, done, asked for - run by
 * `lend-number.test.js` with V8 inlining nothing, as in a caller too large to inline into.
 */

import { bytesPerCall } from './allocation.fixture.js';
import { createArena } from './arena.js';
import { tableOf } from './identity.fixture.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';

const shape = { slots: 4096, stash: 1 << 20 };
const arena = createArena({ bytes: 1 << 20, most: 1 << 26 });
const lending = createLendingMemory({ memory: arena.memory, ...shape,
    at: arena.take(lendingBytes(shape), 64) });
const from = arena.take(1 << 20, 64);
const table = tableOf();
const lender = openLender(lending, {}, { identity: table.join() });
const borrower = openBorrower(lending, {}, { identity: table.join() });
let k = 0;
let around = 0;
const bytes = await bytesPerCall(()=>{
    const lend = lender.lend(from + (k++ & 63) * 1024, 512);
    const where = borrower.begin(lend);
    borrower.done(lend);
    if (where === -1 || !lender.settled(lend))
    {
        throw new Error('not read');
    }
    return undefined;
}, { calls: 4000, empty: ()=>{
    around++;
    return undefined;
} });
process.stdout.write(`${around > 0 ? bytes.toFixed(1) : 'nothing run'}\n`);
