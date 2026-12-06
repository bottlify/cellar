/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The editor's effect stage: one frame cut into stripes, one effect thread
 * against four, the same bytes written in both. Every job fills a frame of
 * `FRAME` bytes `REPEATS` times; the teams are started and warmed before the
 * timed rounds, which alternate one and four so the machine's mood falls on
 * both. This compares the threads, not Cellar: the frame is a shared
 * `SharedArrayBuffer` and each thread writes its stripe in place.
 *
 *   node scripts/bench-editor.mjs [rounds]
 *
 * Prints the raw times, their medians and ranges, and the machine's
 * description.
 */

import { Worker } from 'node:worker_threads';
import { cpus, arch, totalmem } from 'node:os';
import { createTableMemory, openTable } from '../src/index.js';

const ROUNDS = Number(process.argv[2] ?? 7);
const FRAME = 4 << 20;
const REPEATS = 10;

/** @param {number[]} values */
const median = values=>[...values].sort((x, y)=>x - y)[values.length >>> 1];
/** @param {number[]} values */
const range = values=>[Math.min(...values), Math.max(...values)];

const tableMemory = createTableMemory({ rows: 1, columns: ['epoch', 'progress'] });
openTable(tableMemory).set(0, 0, 7);
const view = new Uint8Array(new SharedArrayBuffer(FRAME));

/**
 * @param {number} count
 */
const team = async count=>{
    /** @type {Worker[]} */
    const workers = [];
    for (let n = 0; n < count; n++)
    {
        workers.push(new Worker(new URL('../src/editor.worker.fixture.js', import.meta.url),
            { workerData: { table: tableMemory } }));
    }
    /**
     * @param {number} epoch
     * @returns {Promise<number>} ms the job took
     */
    const run = epoch=>{
        const stripe = Math.ceil(view.length / count);
        const started = performance.now();
        const answers = workers.map((worker, n)=>new Promise((resolve, reject)=>{
            const cleanup = ()=>{
                worker.off('message', onMessage);
                worker.off('error', onError);
            };
            /** @param {any} message */
            function onMessage(message){
                cleanup();
                resolve(message);
            }
            /** @param {Error} error */
            function onError(error){
                cleanup();
                reject(error);
            }
            worker.on('message', onMessage);
            worker.on('error', onError);
            worker.postMessage({ frame: 0, view, epoch, repeats: REPEATS,
                start: n * stripe, end: Math.min(view.length, (n + 1) * stripe) });
        }));
        return Promise.all(answers).then(results=>{
            if (!results.every(answer=>!answer.stale))
            {
                throw new Error('a stripe was stale');
            }
            return performance.now() - started;
        });
    };
    await run(7);
    return { run, stop: ()=>Promise.all(workers.map(worker=>worker.terminate())) };
};

const one = await team(1);
const four = await team(4);
try
{
    /** @type {number[]} */
    const timesOne = [];
    /** @type {number[]} */
    const timesFour = [];
    for (let round = 0; round < ROUNDS; round++)
    {
        const order = round % 2 === 0 ? [one, four] : [four, one];
        for (const crew of order)
        {
            (crew === one ? timesOne : timesFour).push(await crew.run(7));
        }
    }
    console.log(JSON.stringify({
        frameBytes: FRAME, repeats: REPEATS, rounds: ROUNDS,
        node: process.version, arch: arch(), cpu: cpus()[0]?.model ?? '',
        memoryMiB: Math.round(totalmem() / 2 ** 20),
        one: { raw: timesOne, median: median(timesOne), range: range(timesOne) },
        four: { raw: timesFour, median: median(timesFour), range: range(timesFour) },
    }, null, 2));
}
finally
{
    await Promise.all([one.stop(), four.stop()]);
}
