/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A side that asks on and on, each question as the last is answered: the thread that serves it
 * has its event loop's turns still, where the calls of all others come.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createLinkMemory, openLink } from './link.js';

test('a side that asks without a pause leaves the serving thread\'s loop its turns', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 14, words: 8 });
    let served = 0;
    const server = openLink(a, {}, { words: (request, answer)=>{
        served++;
        new Uint8Array(answer.buffer, answer.byteOffset, 1)[0] = 1;
        return 4;
    } });
    const ended = server.serve();
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData.url).then(({ openLink })=>{
            const link = openLink(workerData.end, {});
            const request = new Uint8Array(8);
            const until = performance.now() + 600;
            let asked = 0;
            while (performance.now() < until)
            {
                link.askBytes(request, answer=>answer.length);
                asked++;
            }
            parentPort.postMessage(asked);
        });`, { eval: true, workerData: { end: b,
        url: new URL('./link.js', import.meta.url).href } });
    let longest = 0;
    let last = performance.now();
    let turns = 0;
    const timer = setInterval(()=>{
        const now = performance.now();
        // While it asks: before, the worker starts.
        longest = served > 0 ? Math.max(longest, now - last) : 0;
        turns += served > 0 ? 1 : 0;
        last = now;
    }, 1);
    const asked = await new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    });
    clearInterval(timer);
    server.close();
    await ended;
    await worker.terminate();
    assert.ok(asked > 1000, `${asked} asked`);
    assert.ok(turns > 45 && longest < 200, `${turns} turns, ${longest} ms between two`);
});
