/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A ring of bytes as an audio path uses it: 10 ms chunks of 48 kHz stereo
 * float PCM (3 840 bytes) written, and read in pieces that are no chunk's -
 * each piece read ahead (`peek`), copied into the reader's scratch (`copy`)
 * and consumed. One thread, no wait: the ring's own work. Read twice: into a
 * Uint8Array scratch (bytes moved one at a time) and into a Float32Array one
 * (samples, a quarter of the moves). Prints the time a chunk and the
 * throughput of each, the median and range over the runs, as JSON.
 *
 *   node scripts/bench-ring-bytes.mjs [--runs N] [--floats-first]
 */

import { createRingMemory, openByteRing } from '../src/index.js';

const args = process.argv.slice(2);
const runsAt = args.indexOf('--runs');
const runs = runsAt >= 0 ? Number(args[runsAt + 1]) : 7;
const CHUNK = 3840;
const CHUNKS = 200_000;

/**
 * The time a chunk, in ns, of each run reading into `scratch`.
 * @param {Uint8Array | Float32Array} scratch @param {Uint8Array | Float32Array} chunk
 */
const measure = (scratch, chunk)=>{
    /** @type {number[]} */
    const nsPerChunk = [];
    for (let run = 0; run < runs; run++)
    {
        const ring = openByteRing(createRingMemory({ capacity: 1 << 16, mode: 'bytes' }));
        let step = 0;
        let sum = 0;
        const started = performance.now();
        for (let n = 0; n < CHUNKS; n++)
        {
            ring.write(chunk);
            for (let left = CHUNK; left > 0;)
            {
                // Uneven pieces of whole samples: 700 to 900 bytes.
                const piece = Math.min(left, 700 + (step++ % 5) * 48);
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
    const median = sorted[sorted.length >>> 1];
    return { nsPerChunk: { median: Math.round(median), min: Math.round(sorted[0]),
        max: Math.round(sorted.at(-1) ?? 0) },
    megabytesPerSecond: Math.round(CHUNK / median * 1e3) };
};

const order = args.includes('--floats-first') ? ['floats', 'bytes'] : ['bytes', 'floats'];
/** @type {Record<string, unknown>} */
const result = { runs, chunkBytes: CHUNK };
for (const kind of order)
{
    result[kind] = kind === 'bytes'
        ? measure(new Uint8Array(1024), Uint8Array.from({ length: CHUNK }, (_, k)=>k & 255))
        : measure(new Float32Array(256), Float32Array.from({ length: CHUNK / 4 }, (_, k)=>k / 960));
}
console.log(JSON.stringify(result));
