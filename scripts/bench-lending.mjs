/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A lending's own costs, one thread, no wait: a lend, its begin and done
 * (borrowed in place) and a claim that finds it done; a claim that overlaps
 * nothing, with 0, 1 and 64 lends out (what it walks); and a claim's stash
 * path, a range of 64 KiB and 1 MiB copied into the stash. Prints ns a
 * call, the median and range over the runs, as JSON.
 *
 *   node scripts/bench-lending.mjs [--runs N]
 */

import { createArena } from '../src/arena.js';
import { tableOf } from '../src/identity.fixture.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from '../src/lending.js';

const args = process.argv.slice(2);
const runsAt = args.indexOf('--runs');
const runs = runsAt >= 0 ? Number(args[runsAt + 1]) : 3;

const arena = createArena({ bytes: 1 << 20, most: 1 << 26 });
const stash = 1 << 22;
const lending = createLendingMemory({ memory: arena.memory,
    at: arena.take(lendingBytes({ slots: 256, stash }), 64), slots: 256, stash });
const from = arena.take(1 << 21, 64);
const ids = tableOf(2);
const lender = openLender(lending, {}, { identity: ids.join() });
const borrower = openBorrower(lending, {}, { identity: ids.join() });
const use = ()=>{};

/** @param {() => void} call @param {number} calls */
const timed = (call, calls)=>{
    /** @type {number[]} */
    const ns = [];
    for (let run = 0; run < runs; run++)
    {
        const started = performance.now();
        for (let n = 0; n < calls; n++)
        {
            call();
        }
        ns.push((performance.now() - started) * 1e6 / calls);
    }
    ns.sort((a, b)=>a - b);
    return { median: Math.round(ns[ns.length >>> 1]), min: Math.round(ns[0]),
        max: Math.round(ns[ns.length - 1]) };
};

/** @type {Record<string, unknown>} */
const result = { runs };
result['lend, begin, done and a claim that finds it done'] = timed(()=>{
    const slot = lender.lend(from, 256);
    borrower.borrow(slot, use);
    lender.claim(from, 256);
}, 200_000);
// Lends out stay out here: a lend held holds every one after it (lend order).
for (const out of [0, 1, 64])
{
    const held = Array.from({ length: out }, (_, n)=>lender.lend(from + (1 << 20) + n * 64, 64));
    result[`a claim of nothing lent, ${out} out`] = timed(()=>lender.claim(from, 64), 200_000);
    for (const slot of held)
    {
        borrower.borrow(slot, use);
    }
}
for (const length of [1 << 16, 1 << 20])
{
    result[`a claim that stashes ${length >>> 10} KiB`] = timed(()=>{
        const slot = lender.lend(from, length);
        lender.claim(from, 1);
        borrower.borrow(slot, use);
    }, length === 1 << 16 ? 20_000 : 2000);
}
console.log(JSON.stringify(result, null, 1));
