/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The cache's concurrency gate: threads read, write and drop names of one
 * pool at once while the keeper, short of room and with a clock that makes
 * everything idle at once, cools bodies to the disk, brings them back, drops
 * them and lets segments go. No thread may read a body that is not its name's
 * or that changes while it is inside, nor a name's version older than one it
 * saw (`concurrency.worker.fixture.js`); the keeper's figures show the moves
 * happened, the table was made anew, names put once left the index and were
 * packed and records went back to be taken by other names under them, so
 * the gate cannot pass on a cache that moved nothing. Once the threads are
 * gone every name is dropped, and no room may be left held: a body or a
 * reservation the keeper lost track of.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createChannel } from './channel.js';
import { answerKeeper, serveKeeperChannel } from './remote.js';
import { openTestKeeper } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { H_TABLE_GENERATION, viewIndex } from './shared.js';

const KIB = 1024;
const THREADS = 4;
const POOL = 120;
/** Names each thread owns: with the pool, past the first table's half, so it grows. */
const OWNED = 150;
/** Hot reads, writes and hot reads of owned names each thread makes at least: a fourth of 1000 and one. */
const LEAST = 251;
/**
 * Names each thread puts once and drops at least, where a gate is of the
 * names packed: of 100 units or so, as many as make the names dropped
 * outweigh those held some times over.
 */
const UNIQUE = 800;
/** Turns each thread makes at least. */
const OPERATIONS = 6000;
/**
 * A gate's load: its turns, the names put once it needs, and the share of
 * turns that put or drop them. A gate of reads makes its turns; a gate of
 * the names packed makes as few as reach `UNIQUE`, most of them puts and
 * drops: one gate of both took two minutes on a slow machine.
 */
const READS = { operations: OPERATIONS, unique: 0, onceShare: 0 };
const PACKS = { operations: 0, unique: UNIQUE, onceShare: 40 };

/**
 * Runs the threads over a keeper of `options` and checks what every gate
 * checks; answers the keeper's figures and what the threads counted.
 *
 * @param {Partial<import('./keeper.js').KeeperOptions>} options
 * @param {typeof READS} load
 */
async function gate(options, load){
    /** @type {Worker[]} */
    const workers = [];
    const keeper = await openTestKeeper({
        budget: 512 * KIB, disk: memoryDisk(), ...options,
    });
    await new Promise(resolve=>setTimeout(resolve, 0));
    const sweeping = setInterval(()=>keeper.sweep(), 1);
    // Saved as a run saves: a name dropped that was on the disk leaves the
    // index once its going is saved.
    const saving = setInterval(()=>keeper.save(), 20);
    const links = [];
    const done = [];
    for (let t = 0; t < THREADS; t++)
    {
        const memory = createChannel();
        links.push(serveKeeperChannel(memory, answerKeeper({ keeper })));
        const worker = new Worker(new URL('./concurrency.worker.fixture.js', import.meta.url), {
            workerData: { channel: memory, shared: keeper.shared, seed: 0x9e3779b9 + t * 7919,
                ...load, least: load.unique > 0 ? 0 : LEAST,
                pool: POOL, thread: t,
                threads: THREADS, owned: OWNED },
        });
        workers.push(worker);
        done.push(new Promise((resolve, reject)=>{
            worker.on('message', message=>{
                if (message.done)
                {
                    resolve(message);
                }
            });
            worker.on('error', reject);
        }));
    }
    /** @type {any[]} */
    let results;
    try
    {
        results = await Promise.all(done);
    }
    finally {
        clearInterval(sweeping);
        clearInterval(saving);
        for (const link of links)
        {
            link.close();
        }
        await Promise.all(workers.map(worker=>worker.terminate()));
    }

    const figures = keeper.figures();
    const failures = results.flatMap(result=>result.failures);
    assert.deepEqual(failures, [], `${results.reduce((sum, r)=>sum + r.failed, 0)} bad reads`);
    /** @param {string} what */
    const sum = what=>results.reduce((all, result)=>all + result.counts[what], 0);
    if (load.unique === 0)
    {
        assert.ok(sum('hits') > 1000, `hits ${sum('hits')}`);
        assert.ok(sum('written') > 1000, `written ${sum('written')}`);
        assert.ok(sum('ownHits') > 1000, `owned names read ${sum('ownHits')}`);
        // How often a write meets a read is the scheduler's: the path ran, and
        // cache.test.js drives it by hand.
        assert.ok(figures.replaced > 0, `written anew while read ${figures.replaced}`);
        // Tables the keeper made anew, larger or of names left, while the threads read.
        const tables = viewIndex(keeper.shared).header[H_TABLE_GENERATION];
        assert.ok(tables > 0, 'the first table was never made anew');
    }
    else
    {
        // The names put once left the index and were packed while read, and
        // their records were taken again.
        assert.ok(figures.namesPacked > 0, `names packed ${figures.namesPacked}`);
        assert.ok(figures.freeRecords > 0 || figures.records < sum('onceWritten'),
            `records ${figures.records} for ${sum('onceWritten')} names put once:`
            + ' none taken again');
    }

    // Every name dropped, the threads gone: nothing may stay placed.
    const names = [...Array.from({ length: POOL }, (_, i)=>`n${i}`),
        ...Array.from({ length: THREADS * OWNED }, (_,
            i)=>`o${i % THREADS}-${Math.floor(i / THREADS)}`),
        ...results.flatMap(result=>result.once)];
    for (const name of names)
    {
        keeper.drop(name);
    }
    keeper.sweep();
    const left = keeper.figures();
    assert.equal(left.placedBytes, 0, JSON.stringify(left));
    assert.equal(left.hot + left.cold, 0, JSON.stringify(left));
    return figures;
}

/** Short of room, and a clock that makes everything idle at once. */
const COOLING = { segmentBytes: 64 * KIB, coldAfterMs: 5, goneAfterMs: 200, releaseAfterMs: 10 };
/** Nothing idles out: a record the index leads to wrongly is read, not missed. */
const HOT = { budget: 64 * 1024 * KIB, segmentBytes: 1024 * KIB, coldAfterMs: 1e9,
    goneAfterMs: 1e9, releaseAfterMs: 1e9 };

test('threads on one pool never read a body the keeper gave away', { timeout: 40_000 }, async()=>{
    const figures = await gate(COOLING, READS);
    // The moves the gate is for happened, many times over.
    assert.ok(figures.cooled > 100, `cooled ${figures.cooled}`);
    assert.ok(figures.raised > 10, `raised ${figures.raised}`);
    assert.ok(figures.segmentsLetGo > 0, `segments let go ${figures.segmentsLetGo}`);
    // Bodies of a segment of their own, of under 64 KiB, among them.
    assert.ok(figures.letGoBytes < figures.segmentsLetGo * 64 * KIB,
        `${figures.letGoBytes} bytes let go`);
    assert.ok(figures.segmentBytes <= 512 * KIB);
});

test('threads never read a name older than one they saw, the bodies kept hot', { timeout: 40_000 },
    async()=>{
        await gate(HOT, READS);
    });

test('names put once leave the index and are packed while threads read them, bodies cooling',
    { timeout: 40_000 }, async()=>{
        await gate(COOLING, PACKS);
    });

test('names put once leave the index and are packed while threads read them, bodies hot',
    { timeout: 40_000 }, async()=>{
        await gate(HOT, PACKS);
    });
