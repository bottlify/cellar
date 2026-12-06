/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Drop by a prefix raced by readers on other threads: the keeper's thread
 * puts a round of names under one prefix, drops the prefix while two workers
 * enter and read bodies under it, and puts the next round, the room of a
 * body left by its last reader taken again by the next. No read may see bytes
 * that are not its name's, no name may be found once the drop that took it
 * returned, and the counts must add up: each body put either went at its drop
 * or was led away while read and went as its reader left, nothing left placed.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { Worker } from 'node:worker_threads';
import { cacheOf } from './cache.fixture.js';
import { bodyFor } from './drop-prefix.fixture.js';

const KIB = 1024;
const ROUNDS = 3000;
const NAMES = 24;
const ROUND = 0;
const DROPPED = 1;
const STOP = 2;
const READS = 3;
const READERS = 2;

test('drop by a prefix raced by readers entering its bodies on two other threads',
    { timeout: 40_000 }, async()=>{
        const { keeper, reader } = await cacheOf({ budget: 256 * KIB, segmentBytes: 64 * KIB,
            coldAfterMs: 1e9, goneAfterMs: 1e9 });
        const words = new SharedArrayBuffer(16);
        const control = new Int32Array(words);
        const workers = Array.from({ length: READERS }, (_, n)=>new Worker(
            new URL('./drop-prefix.worker.fixture.js', import.meta.url),
            { workerData: { shared: keeper.shared, words, names: NAMES,
                seed: 0x2545f491 + n * 7919 } }));
        const done = Promise.all(workers.map(worker=>new Promise((resolve, reject)=>{
            worker.on('message', resolve);
            worker.on('error', reject);
        })));
        const totals = { bodies: 0, waiting: 0, went: 0, ledAway: 0 };
        try
        {
            for (let round = 0; round < ROUNDS; round++)
            {
                for (let i = 0; i < NAMES; i++)
                {
                    const name = `p/${round}/${i}`;
                    assert.equal(reader.put(name, bodyFor(name)), true, name);
                }
                Atomics.store(control, ROUND, round);
                // The reader inside some of them, a few reads or a millisecond.
                const reads = Atomics.load(control, READS);
                const until = performance.now() + 1;
                while (Atomics.load(control, READS) < reads + 3 && performance.now() < until)
                {
                    // spin
                }
                const ledAway = keeper.figures().droppedRead;
                const gone = keeper.figures().gone;
                const answer = reader.dropPrefix('p/');
                Atomics.store(control, DROPPED, round + 1);
                const led = keeper.figures().droppedRead - ledAway;
                // Those of the round went now or were led away; the rest found
                // are bodies of earlier rounds still read, waiting again.
                assert.equal(answer.bodies - answer.waiting + led, NAMES, `round ${round}`);
                assert.equal(keeper.figures().gone - gone, NAMES, `round ${round}: gone`);
                assert.ok(answer.waiting >= led);
                for (let i = 0; i < NAMES; i++)
                {
                    assert.equal(reader.look(`p/${round}/${i}`), null, `p/${round}/${i}`);
                }
                totals.bodies += answer.bodies;
                totals.waiting += answer.waiting;
                totals.went += answer.bodies - answer.waiting;
                totals.ledAway += led;
                if (round % 16 === 15)
                {
                    keeper.sweep();
                }
            }
        }
        finally
        {
            Atomics.store(control, STOP, 1);
        }
        const results = /** @type {any[]} */ (await done);
        await Promise.all(workers.map(worker=>worker.terminate()));
        /** @param {string} what */
        const sum = what=>results.reduce((all, result)=>all + result.counts[what], 0);
        assert.deepEqual(results.flatMap(result=>result.failures), []);
        assert.equal(sum('foundDropped'), 0);
        assert.equal(sum('torn'), 0);
        assert.equal(totals.went + totals.ledAway, ROUNDS * NAMES, 'every body put went once');
        assert.ok(totals.ledAway > 0, `no drop met a reader: ${JSON.stringify(totals)}`);
        for (const result of results)
        {
            assert.ok(result.counts.hits > ROUNDS / 4, `a reader's hits ${result.counts.hits}`);
        }
        assert.equal(keeper.figures().dropMarked, 0);
        assert.equal(keeper.figures().entered, 0, 'every reader left');
        keeper.sweep();
        assert.deepEqual(keeper.under('p/'), { bodies: 0, bytes: 0, hotBytes: 0, placedBytes: 0 },
            'nothing left placed');
    });
