/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A ring of bytes as an audio path uses it: 10 ms chunks of 48 kHz stereo
 * float PCM (3 840 bytes) written, and read in pieces that are no chunk's -
 * each piece read ahead (`peek`), copied into the reader's scratch (`copy`)
 * and consumed. One thread, no wait: the ring's own work. Prints the time a
 * chunk and the throughput, the median and range over the runs, as JSON.
 *
 *   node scripts/bench-ring-bytes.mjs [--runs N]
 */

import { createRingMemory, openByteRing } from '../src/index.js';

const args = process.argv.slice(2);
const runsAt = args.indexOf('--runs');
const runs = runsAt >= 0 ? Number(args[runsAt + 1]) : 7;
const CHUNK = 3840;
const CHUNKS = 200_000;

/** @type {number[]} */
const nsPerChunk = [];
for (let run = 0; run < runs; run++)
{
    const ring = openByteRing(createRingMemory(1 << 16, undefined, null, 'bytes'));
    const chunk = Uint8Array.from({ length: CHUNK }, (_, k)=>k & 255);
    const scratch = new Uint8Array(1024);
    let step = 0;
    let sum = 0;
    const started = performance.now();
    for (let n = 0; n < CHUNKS; n++)
    {
        ring.write(chunk);
        for (let left = CHUNK; left > 0;)
        {
            const piece = Math.min(left, 700 + (step++ % 5) * 50);
            ring.peek(0, piece);
            ring.copy(scratch, 0, piece);
            sum += scratch[0];
            ring.consume(piece);
            left -= piece;
        }
    }
    const ns = (performance.now() - started) * 1e6 / CHUNKS;
    if (sum < 0)
    {
        throw new Error('unreachable');
    }
    nsPerChunk.push(ns);
}
const sorted = [...nsPerChunk].sort((a, b)=>a - b);
const median = sorted[sorted.length >> 1];
console.log(JSON.stringify({ runs, chunkBytes: CHUNK, nsPerChunk: { median: Math.round(median),
    min: Math.round(sorted[0]), max: Math.round(sorted.at(-1) ?? 0) },
megabytesPerSecond: Math.round(CHUNK / median * 1e3) }));
