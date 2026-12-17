/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A journal of many writers against the one writer's and against a bare ring
 * of slots (an index taken by an atomic add, the slot filled, its sequence
 * stamped last by an atomic store: no mark at work, no check, a reader that
 * may be handed a torn slot - the floor a slot ring costs). Records of 16
 * bytes. Prints, as JSON, records a second for 1, 2, 4 and 8 writers on
 * threads of their own (each writing `--count` records, timed from a common
 * start to the last one done), and a reader's cost a record, one thread:
 * the medians and ranges over `--runs`.
 *
 *   node scripts/bench-journal-writers.mjs [--runs N] [--count N]
 */

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createJournalMemory, openJournal } from '../src/journal.js';
import { identitiesBytes, openIdentities } from '../src/identity.js';

const RECORD = 16;
const SLOTS = 4096;

/** The bare ring: a word of claims, then a slot a record (its stamp and four words). */
const bareMemory = ()=>({ buffer: new SharedArrayBuffer(4 + SLOTS * 4 * (1 + RECORD / 4)) });
/** @param {Int32Array} words @param {number} value */
const bareWrite = (words, value)=>{
    const index = Atomics.add(words, 0, 1);
    const at = 1 + (index & (SLOTS - 1)) * (1 + RECORD / 4);
    for (let n = 0; n < RECORD / 4; n++)
    {
        words[at + 1 + n] = value;
    }
    Atomics.store(words, at, index);
};
/** @param {Int32Array} words @param {number} index */
const bareRead = (words, index)=>{
    const at = 1 + (index & (SLOTS - 1)) * (1 + RECORD / 4);
    return Atomics.load(words, at) === index ? words[at + 1] : -1;
};

/**
 * @param {string} kind @param {{ buffer: SharedArrayBuffer | ArrayBuffer }} memory
 * @param {number} count @param {any} [ids]  the table a writer of many joins
 */
function write(kind, memory, count, ids){
    if (kind === 'bare')
    {
        const words = new Int32Array(memory.buffer);
        for (let n = 0; n < count; n++)
        {
            bareWrite(words, n);
        }
        return;
    }
    const journal = openJournal(memory,
        { identity: kind === 'many' ? openIdentities(ids).join() : undefined });
    for (let n = 0; n < count; n++)
    {
        journal.draft(RECORD).setUint32(0, n, true);
        journal.commit();
    }
}

if (!isMainThread)
{
    const { kind, memory, count, gate, ids } = workerData;
    const start = new Int32Array(gate);
    Atomics.add(start, 1, 1);
    Atomics.wait(start, 0, 0);
    const began = performance.now();
    write(kind, memory, count, ids);
    parentPort?.postMessage({ began, ended: performance.now() });
}
else
{
    const args = process.argv.slice(2);
    const option = (/** @type {string} */ name, /** @type {number} */ fallback)=>{
        const at = args.indexOf(name);
        return at >= 0 ? Number(args[at + 1]) : fallback;
    };
    const runs = option('--runs', 5);
    const count = option('--count', 1_000_000);
    /** @param {string} kind */
    const memoryOf = kind=>(kind === 'bare' ? bareMemory()
        : createJournalMemory(kind === 'one' ? { records: SLOTS, bytes: SLOTS * 32 }
            : { writers: 8, records: SLOTS, slotBytes: RECORD }));
    /** @param {number[]} values */
    const spread = values=>{
        const sorted = [...values].sort((a, b)=>a - b);
        return { median: Math.round(sorted[sorted.length >>> 1]), min: Math.round(sorted[0]),
            max: Math.round(sorted[sorted.length - 1]) };
    };
    /** @param {string} kind @param {number} writers */
    const recordsASecond = async(kind, writers)=>{
        const memory = memoryOf(kind);
        const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 8 })), at: 0,
            count: 8 };
        const gate = new SharedArrayBuffer(8);
        const threads = Array.from({ length: writers }, ()=>new Worker(new URL(import.meta.url),
            { workerData: { kind, memory, count, gate, ids } }));
        const times = threads.map(thread=>new Promise((resolve, reject)=>{
            thread.once('message', resolve);
            thread.once('error', reject);
        }));
        const words = new Int32Array(gate);
        while (Atomics.load(words, 1) < writers)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        Atomics.store(words, 0, 1);
        Atomics.notify(words, 0);
        const spans = /** @type {{ began: number, ended: number }[]} */ (await Promise.all(times));
        await Promise.all(threads.map(thread=>thread.terminate()));
        const span = Math.max(...spans.map(s=>s.ended)) - Math.min(...spans.map(s=>s.began));
        return writers * count / span * 1e3;
    };
    /** A reader's ns a record, over records written on this thread. @param {string} kind */
    const readCost = kind=>{
        const memory = memoryOf(kind);
        write(kind, memory, SLOTS,
            { memory: new SharedArrayBuffer(identitiesBytes({ count: 1 })), at: 0, count: 1 });
        let sum = 0;
        const rounds = 200;
        const began = performance.now();
        if (kind === 'bare')
        {
            const words = new Int32Array(memory.buffer);
            for (let round = 0; round < rounds; round++)
            {
                for (let index = 0; index < SLOTS; index++)
                {
                    sum += bareRead(words, index);
                }
            }
        }
        else
        {
            const journal = openJournal(memory);
            const take = (/** @type {DataView} */ view)=>view.getUint32(0, true);
            for (let round = 0; round < rounds; round++)
            {
                for (let sequence = 0; sequence < SLOTS; sequence++)
                {
                    sum += journal.read(sequence, take) ?? 0;
                }
            }
        }
        if (sum < 0)
        {
            throw new Error('unreachable');
        }
        return (performance.now() - began) * 1e6 / (rounds * SLOTS);
    };
    /** @type {Record<string, unknown>} */
    const result = { runs, count, recordBytes: RECORD, slots: SLOTS };
    for (const [kind, writersList] of /** @type {[string, number[]][]} */ ([['one', [1]],
        ['many', [1, 2, 4, 8]], ['bare', [1, 2, 4, 8]]]))
    {
        for (const writers of writersList)
        {
            /** @type {number[]} */
            const rates = [];
            for (let run = 0; run < runs; run++)
            {
                rates.push(await recordsASecond(kind, writers));
            }
            result[`${kind} x${writers} records/s`] = spread(rates);
        }
        result[`${kind} read ns/record`] = spread(Array.from({ length: runs }, ()=>readCost(kind)));
    }
    console.log(JSON.stringify(result, null, 1));
}
