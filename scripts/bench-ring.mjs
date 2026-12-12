/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A ring between two threads, one tree against another in the same two
 * workers: a writer worker and a reader worker stream through a ring of each
 * tree in turn, round by round, the order alternated, so that where the two
 * threads landed and what the machine did meanwhile fall on every tree alike.
 * A ring's cost across threads is mostly the cache lines its two sides pass
 * each other, which no single-thread number shows, and which moves from
 * round to round by twice and more: the ratio of each round to the first
 * tree's neighbouring round says more than either median.
 *
 *   node scripts/bench-ring.mjs <root>[,<root>...] [--mode stream|burst|wake]
 *       [--rounds N] [--size B] [--count N] [--reader-work N] [--writer-work N]
 *
 * `stream`: `count` records of `size` bytes a round, both sides looking again
 * at once where the ring is full or empty, ns a record. `burst`: bursts of 32
 * records and the reader's answer to each burst's last, the median ns of a
 * round trip. `wake`: one record to a reader asleep on its doorbell (2 ms
 * after the last) and its answer. `--reader-work` and `--writer-work` are
 * steps of arithmetic a side does a record, to make it the slower side. A
 * round starts once the cores were 90% idle over 300 ms (Linux), the wait
 * said. Prints each tree's median, range and raw rounds, and the median and
 * quartiles of its rounds' ratios to the first tree's.
 */

import { Worker } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** @param {string} name @param {string} fallback */
const option = (name, fallback)=>{
    const at = process.argv.indexOf(name);
    return at < 0 ? fallback : process.argv[at + 1];
};
const named = (process.argv[2] ?? '.').split(',');
const roots = named.map(root=>pathToFileURL(`${resolve(root)}/`).href);
const mode = option('--mode', 'stream');
const rounds = Number(option('--rounds', '20'));
const size = Number(option('--size', '16'));
const count = Number(option('--count', mode === 'wake' ? '300' : '200000'));
const readerWork = Number(option('--reader-work', '0'));
const writerWork = Number(option('--writer-work', '0'));
const libs = await Promise.all(roots.map(root=>import(`${root}src/index.js`)));

const body = `
    const { workerData, parentPort } = require('node:worker_threads');
    Promise.all(workerData.roots.map(root=>import(root + 'src/index.js'))).then(libs=>{
        const { mode, size, readerWork, writerWork } = workerData;
        const go = new Int32Array(workerData.go);
        const own = new Int32Array(new SharedArrayBuffer(4));
        parentPort.on('message', ({ tree, memory, back, role, count })=>{
            const ring = libs[tree].openRing(memory);
            const answers = libs[tree].openRing(back);
            const record = new Uint8Array(size);
            if (role === 'reader')
            {
                let n = 0;
                let sum = 0;
                const take = (bytes, at, length)=>{
                    let x = length;
                    for (let w = 0; w < readerWork; w++)
                    {
                        x = (x * 1103515245 + 12345) | 0;
                    }
                    sum += x;
                    if (bytes[at] === 1)
                    {
                        answers.writeWaiting(record.subarray(0, 8));
                    }
                };
                Atomics.add(go, 0, 1);
                const started = performance.now();
                while (n < count)
                {
                    const seen = ring.bell.seen();
                    const took = ring.drainAt(take, 1024);
                    if (took === 0 && mode !== 'stream')
                    {
                        ring.bell.wait(seen);
                    }
                    n += took;
                }
                const ns = (performance.now() - started) * 1e6 / count;
                parentPort.postMessage(sum === 0.5 ? 0 : ns);
                return;
            }
            while (Atomics.load(go, 0) === 0)
            {
                // The reader is about to read: both start together.
            }
            Atomics.store(go, 0, 0);
            if (mode === 'stream')
            {
                for (let i = 0; i < count; i++)
                {
                    let x = i;
                    for (let w = 0; w < writerWork; w++)
                    {
                        x = (x * 1103515245 + 12345) | 0;
                    }
                    record[1] = x;
                    while (!ring.write(record))
                    {
                        // Full: looked at again at once, as the reader does.
                    }
                }
                parentPort.postMessage(-1);
                return;
            }
            const burst = mode === 'burst' ? 32 : 1;
            const times = [];
            for (let b = 0; b < count / burst; b++)
            {
                if (mode === 'wake')
                {
                    Atomics.wait(own, 0, 0, 2);
                }
                const started = performance.now();
                for (let k = 0; k < burst; k++)
                {
                    record[0] = k === burst - 1 ? 1 : 0;
                    ring.writeWaiting(record);
                }
                for (;;)
                {
                    const seen = answers.bell.seen();
                    if (answers.drainAt(()=>{}) > 0)
                    {
                        break;
                    }
                    answers.bell.wait(seen);
                }
                times.push((performance.now() - started) * 1e6);
            }
            times.sort((a, b)=>a - b);
            parentPort.postMessage(times[times.length >>> 1]);
        });
        parentPort.postMessage('ready');
    });`;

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
let waitedMs = 0;
/** Waits, up to two minutes, until the cores were 90% idle over 300 ms. */
const quiet = ()=>{
    for (let tries = 0; tries < 400; tries++)
    {
        const before = stat();
        if (before === null)
        {
            return;
        }
        sleep(300);
        const after = /** @type {number[]} */ (stat());
        const spent = after.map((value, k)=>value - before[k]);
        if ((spent[3] + spent[4]) / spent.reduce((a, b)=>a + b, 0) >= 0.9)
        {
            return;
        }
        waitedMs += 300;
    }
    console.log('the machine was never quiet: rounds measured under load');
};

const go = new SharedArrayBuffer(4);
const workerOf = ()=>new Worker(body, { eval: true,
    workerData: { roots, go, mode, size, readerWork, writerWork } });
const reader = workerOf();
const writer = workerOf();
await Promise.all([reader, writer].map(worker=>new Promise(done=>worker.once('message', done))));
/** @type {number[][]} */
const measured = roots.map(()=>[]);
// The first round warms the code up and is not kept.
for (let round = 0; round <= rounds; round++)
{
    const order = roots.map((_, tree)=>tree);
    if (round % 2 === 1)
    {
        order.reverse();
    }
    quiet();
    for (const tree of order)
    {
        const memory = libs[tree].createRingMemory({ capacity: 1 << 16 });
        const back = libs[tree].createRingMemory({ capacity: 1 << 12 });
        const timer = mode === 'stream' ? reader : writer;
        const timed = new Promise(done=>timer.once('message', done));
        const other = new Promise(done=>(timer === reader ? writer : reader).once('message', done));
        reader.postMessage({ tree, memory, back, role: 'reader', count });
        writer.postMessage({ tree, memory, back, role: 'writer', count });
        const value = /** @type {number} */ (await timed);
        await other;
        if (round > 0)
        {
            measured[tree].push(value);
        }
    }
}
/** @param {number[]} values @param {number} at */
const quantile = (values, at)=>{
    const sorted = [...values].sort((a, b)=>a - b);
    return sorted[Math.round(at * (sorted.length - 1))];
};
console.log(`${mode}, ${size} B, ${count} a round, ${rounds} rounds; waited ${
    (waitedMs / 1000).toFixed(1)} s for quiet`);
for (const [tree, values] of measured.entries())
{
    const ratios = values.map((value, k)=>value / measured[0][k]);
    const raw = values.map(value=>value.toFixed(0)).join(' ');
    console.log(`${named[tree]}: median ${quantile(values, 0.5).toFixed(1)}`
        + ` (${quantile(values, 0).toFixed(1)}-${quantile(values, 1).toFixed(1)}), to the first`
        + ` ${quantile(ratios, 0.5).toFixed(3)} (${quantile(ratios, 0.25).toFixed(3)}-`
        + `${quantile(ratios, 0.75).toFixed(3)}); ${raw}`);
}
process.exit(0);
