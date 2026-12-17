/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Many writers on threads of their own, and readers following them, over
 * rings from fewer slots than writers to 4 096: every record a reader accepts
 * is whole (its checksum) and is the one its writer was answered (its writer
 * and count at that sequence), and every sequence a reader passed was read
 * or said lost - never skipped.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createJournalMemory, openJournal } from './journal.js';
import { identitiesBytes, openIdentities } from './identity.js';

const WORKER = new URL('./journal-slots.worker.fixture.js', import.meta.url);

/** @param {object} data @returns {Promise<any>} */
const run = data=>new Promise((resolve, reject)=>{
    const worker = new Worker(WORKER, { workerData: data });
    worker.once('message', resolve);
    worker.once('error', reject);
});

/**
 * @param {number} writers @param {number} slots @param {number} count each writer's
 *     records @param {number} readers
 */
async function stress(writers, slots, count, readers = 2){
    const memory = createJournalMemory({ writers, records: slots, slotBytes: 96 });
    const done = new SharedArrayBuffer(4);
    const total = writers * count;
    const reading = Array.from({ length: readers }, ()=>run({ role: 'reader', memory, done,
        total }));
    const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: writers })), at: 0,
        count: writers };
    const written = await Promise.all(Array.from({ length: writers }, (_, id)=>run({
        role: 'writer', memory, id, count, ids })));
    Atomics.store(new Int32Array(done), 0, 1);
    const read = await Promise.all(reading);
    /** Each sequence's writer and count, as the writers were answered: -1 for none. */
    const byWriter = new Int32Array(total).fill(-1);
    const byCount = new Int32Array(total).fill(-1);
    let dropped = 0;
    for (const [id, { sequences }] of written.entries())
    {
        for (const [n, sequence] of /** @type {Float64Array} */ (sequences).entries())
        {
            if (sequence < 0)
            {
                dropped++;
                continue;
            }
            assert.equal(byWriter[sequence], -1, `sequence ${sequence} answered twice`);
            byWriter[sequence] = id;
            byCount[sequence] = n;
        }
    }
    const said = `${writers} writers, ${slots} slots, ${total} records (${dropped} dropped)`;
    for (const one of read)
    {
        assert.ok(one.accepted > 0, `${said}: a reader read nothing`);
        assert.equal(one.bad, 0, `${said}: records accepted torn`);
        assert.equal(one.accepted + one.lost, one.end - one.start,
            `${said}: every sequence passed was read or said lost`);
        for (let sequence = 0; sequence < one.end; sequence++)
        {
            if (one.writers[sequence] !== -1)
            {
                assert.deepEqual([one.writers[sequence], one.counts[sequence]],
                    [byWriter[sequence], byCount[sequence]],
                    `${said}: sequence ${sequence} is the record its writer was answered`);
            }
        }
        // Where a reader stopped short of the end, the record there was dropped:
        // no writer was answered its sequence.
        if (one.end !== total)
        {
            assert.equal(byWriter[one.end], -1, `${said}: stopped at ${one.end}, a record done`);
        }
    }
    console.log(`${said}: read ${read.map(one=>`${one.accepted} + ${one.lost} lost`).join(', ')}`);
    return { dropped, read };
}

test('many writers: every record accepted is whole and its writer\'s, every one passed read'
    + ' or said lost', { timeout: 40_000 }, async()=>{
    for (const writers of [2, 4, 8])
    {
        for (const slots of [writers / 2, 16, 4096])
        {
            await stress(writers, slots, 20_000);
        }
    }
});

test('many writers into a ring they never lap: nothing dropped, nothing lost', { timeout: 40_000 },
    async()=>{
        const { dropped, read } = await stress(4, 4096, 1000);
        assert.equal(dropped, 0);
        for (const one of read)
        {
            assert.deepEqual([one.accepted, one.lost], [4000, 0]);
        }
    });

test('a writer terminated mid-run and said gone: the losses stop', { timeout: 40_000 }, async()=>{
    // Terminated at any point of its commit; where that was at work on its slot,
    // only gone gives the slot back.
    let atWork = 0;
    const rounds = 40;
    for (let round = 0; round < rounds; round++)
    {
        const memory = createJournalMemory({ writers: 2, records: 8, slotBytes: 8 });
        const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 2 })), at: 0,
            count: 2 };
        // A terminated writer never leaves its call: gone waits 5 ms for it,
        // not the second a live thread is given.
        const table = openIdentities({ ...ids, boundMs: 5 });
        const refused = new Int32Array(new SharedArrayBuffer(4));
        const worker = new Worker(WORKER, { workerData: { role: 'endless', memory, ids,
            words: refused } });
        const { writer } = /** @type {{ writer: number }} */ (await new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        }));
        await new Promise(resolve=>setTimeout(resolve, 2 + (round % 5)));
        await worker.terminate();
        const journal = /** @type {import('./journal.js').SlotJournal} */ (openJournal(memory,
            { identity: table.join() }));
        atWork += journal.gone(writer) ? 1 : 0;
        const from = journal.written();
        for (let n = 0; n < 3 * journal.records; n++)
        {
            journal.draft(4).setUint32(0, n, true);
            assert.notEqual(journal.commit(), -1, `round ${round}: record ${n} dropped after gone`);
        }
        for (let n = 2 * journal.records; n < 3 * journal.records; n++)
        {
            assert.equal(journal.read((from + n) >>> 0, view=>view.getUint32(0, true)), n,
                `round ${round}: record ${n} read`);
        }
    }
    console.log(`a writer terminated ${rounds} times, ${atWork} of them at work on its slot`);
});
