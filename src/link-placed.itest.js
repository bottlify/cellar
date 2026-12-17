/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Values far longer than the other side gathers one in, between two threads: each side
 * places what it sends past that in its own arena's ranges of the run's memory, and the
 * other reads it there (docs/link.md, "Values longer than the other side gathers").
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { createArena } from './arena.js';
import { createLinkMemory, linkBytes, openLink } from './link.js';
import { regionArena } from './link-placed.fixture.js';

/** A ring of 4 KiB, a place of 8 KiB to gather in. */
const SHAPE = { capacity: 4096, gather: 8192 };
const REGION = 16 << 20;

/** `count` bytes of a pattern. @param {number} count @param {number} seed */
const bytesOf = (count, seed)=>Uint8Array.from({ length: count }, (_, k)=>(k * 31 + seed) & 255);

test('2.2 MB of bytes and 500 KB of strings cross to a worker whole, a 2 MB answer comes back,'
    + ' over a link that gathers 8 KiB, and every range is given back', async()=>{
    const run = createArena({ most: 2 * REGION + (4 << 20) });
    const ends = createLinkMemory({ ...SHAPE, memory: run.memory, at: run.take(linkBytes(SHAPE)) });
    const mine = regionArena(run.memory, run.take(REGION), REGION);
    const region = { at: run.take(REGION), bytes: REGION };
    const worker = new Worker(new URL('./link-placed.worker.fixture.js', import.meta.url),
        { workerData: { end: ends.b, region } });
    const link = openLink(ends.a, {}, { arena: mine });
    const serving = link.serve();
    try
    {
        const big = bytesOf(2_200_000, 3);
        assert.deepEqual(await link.call('t', 'echo', [big]), big, '2.2 MB there and back');
        const texts = Object.fromEntries(Array.from({ length: 50 },
            (_, k)=>[`key ${k}`, `${k} ü ${'abcdefgh'.repeat(1250)}`]));
        assert.deepEqual(await link.call('t', 'echo', [texts]), texts, '500 KB of strings');
        assert.deepEqual(await link.call('t', 'make', [2_000_000, 9]), bytesOf(2_000_000, 9),
            'an answer of 2 MB');
        assert.equal(link.figures().placed, 2, 'the two long calls placed');
        assert.equal(mine.held(), 0, 'every range of the calls given back');
        // Read and marked so before this call went: the pump that takes it sees that first.
        const theirs = await link.call('t', 'held', []);
        assert.equal(theirs.placed, 3, 'the three long answers placed');
        assert.equal(theirs.held, 0, 'every range of the answers given back');
        assert.ok(theirs.takes >= 3);
    }
    finally
    {
        link.close();
        await serving.catch(()=>{});
        await worker.terminate();
    }
});
