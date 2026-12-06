/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A lending's cycle as bottlify's core measures its own (one thread, no wait),
 * so the two compare: N = 200 000 cycles after one warm-up pass of each mode,
 * each lending 64 KiB at (i & 31) * 64 KiB over 4 MiB - one lend out at a time,
 * 32 addresses round robin, the stash never full.
 * - in place: lend, borrow reading byte 0, then a claim of the range once it
 *   is done (core's old lending: 106-108 ns a cycle);
 * - stash: lend, a claim before it is read (a stash copy of 64 KiB), then the
 *   borrow (core's old lending: about 2410 ns).
 * Prints ns a cycle, the median and range over the runs, as JSON.
 *
 *   node scripts/bench-lending.mjs [--runs N]
 */

import { createArena } from '../src/arena.js';
import { tableOf } from '../src/identity.fixture.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from '../src/lending.js';

const args = process.argv.slice(2);
const runsAt = args.indexOf('--runs');
const runs = runsAt >= 0 ? Number(args[runsAt + 1]) : 3;
const N = 200_000;
const PIECE = 1 << 16;

const arena = createArena({ bytes: 1 << 20, most: 1 << 26 });
const stash = 1 << 20;
const lending = createLendingMemory({ memory: arena.memory,
    at: arena.take(lendingBytes({ slots: 64, stash }), 64), slots: 64, stash });
const from = arena.take(32 * PIECE, 64);
const ids = tableOf(2);
const lender = openLender(lending, {}, { identity: ids.join() });
const borrower = openBorrower(lending, {}, { identity: ids.join() });
let sum = 0;
/** @param {Uint8Array} bytes @param {number} offset */
const use = (bytes, offset)=>{
    sum += bytes[offset];
};

const modes = {
    'in place: lend, borrow reading byte 0, claim': (/** @type {number} */ i)=>{
        const address = from + (i & 31) * PIECE;
        const slot = lender.lend(address, PIECE);
        borrower.borrow(slot, use);
        lender.claim(address, PIECE);
    },
    'stash: lend, claim before the read (a 64 KiB copy), borrow': (/** @type {number} */ i)=>{
        const address = from + (i & 31) * PIECE;
        const slot = lender.lend(address, PIECE);
        lender.claim(address, PIECE);
        borrower.borrow(slot, use);
    },
};

/** @param {(i: number) => void} cycle */
const timed = cycle=>{
    /** @type {number[]} */
    const ns = [];
    for (let run = 0; run < runs; run++)
    {
        const started = performance.now();
        for (let i = 0; i < N; i++)
        {
            cycle(i);
        }
        ns.push((performance.now() - started) * 1e6 / N);
    }
    ns.sort((a, b)=>a - b);
    return { median: Math.round(ns[ns.length >>> 1]), min: Math.round(ns[0]),
        max: Math.round(ns[ns.length - 1]) };
};

for (const cycle of Object.values(modes))
{
    for (let i = 0; i < N; i++)
    {
        cycle(i);
    }
}
/** @type {Record<string, unknown>} */
const result = { runs, cycles: N };
for (const [name, cycle] of Object.entries(modes))
{
    result[name] = timed(cycle);
}
if (sum < 0)
{
    throw new Error('unreachable: keeps the reads');
}
console.log(JSON.stringify(result, null, 1));
