/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The wait a benchmark's round makes before it starts: until the machine's
 * cores were idle enough over 300 ms (Linux, `/proc/stat`), so that a round
 * measures the code, not what else the machine ran meanwhile. Where nothing
 * says how idle the cores are, it does not wait.
 */

import { readFileSync } from 'node:fs';

/** The cores' counts of time, idle ones fourth and fifth (Linux), or null. */
const stat = ()=>{
    try
    {
        return readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1)
            .map(Number);
    }
    catch {
        return null;
    }
};

/** @param {number} ms */
const sleep = ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Waits until the cores were idle `share` of 300 ms, up to `maxMs`: the ms it
 * waited, and whether the cores were idle by then (true where nothing says).
 *
 * @param {number} [share] @param {number} [maxMs]
 * @returns {{ waitedMs: number, quiet: boolean }}
 */
export function quiet(share = 0.9, maxMs = 120_000){
    let waitedMs = 0;
    for (;;)
    {
        const before = stat();
        if (before === null)
        {
            return { waitedMs, quiet: true };
        }
        sleep(300);
        const after = /** @type {number[]} */ (stat());
        const spent = after.map((value, k)=>value - before[k]);
        if ((spent[3] + spent[4]) / spent.reduce((a, b)=>a + b, 0) >= share)
        {
            return { waitedMs, quiet: true };
        }
        waitedMs += 300;
        if (waitedMs >= maxMs)
        {
            return { waitedMs, quiet: false };
        }
    }
}

/** The value a share `at` of the way up `values`. @param {number[]} values @param {number} at */
export const quantile = (values, at)=>{
    const sorted = [...values].sort((a, b)=>a - b);
    return sorted[Math.round(at * (sorted.length - 1))];
};
