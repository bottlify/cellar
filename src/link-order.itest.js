/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Records of a side that serves on its event loop come in the order they were sent, whatever each
 * waited for: room in the ring, room in the stash, or its time there and a copy.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createLinkMemory, openLink } from './link.js';

/** Numbers below 1, the same for one seed. @param {number} seed */
const randomOf = seed=>()=>{
    seed = seed * 48271 % 2147483647;
    return seed / 2147483647;
};

for (const seed of [1, 7, 1234, 99991])
{
    test(`records of any size, told and called, come in the order sent (seed ${seed})`,
        { timeout: 60_000 }, async()=>{
            const { a, b } = createLinkMemory({ capacity: 1 << 14, stash: 1 << 15 });
            const random = randomOf(seed);
            const server = openLink(a, {}, { unsentLimit: 1 << 26 });
            const ended = server.serve();
            const worker = new Worker(`
                const { parentPort, workerData } = require('node:worker_threads');
                import(workerData.url).then(({ openLink })=>{
                    let seed = workerData.seed + 1;
                    const random = ()=>(seed = seed * 48271 % 2147483647) / 2147483647;
                    const taken = [];
                    const take = (n, bytes)=>{
                        taken.push(n);
                        bytes.every(one=>one === (n & 255)) || taken.push('torn');
                        // Some are kept a while, and with them their room.
                        return random() < 0.1 ? new Promise(done=>setTimeout(done, 5)) : n;
                    };
                    const link = openLink(workerData.end, { t: { take } });
                    const turn = ()=>{
                        const until = performance.now() + (random() < 0.05 ? 70 : 0);
                        while (performance.now() < until);
                        link.pump();
                        taken.length < 600 ? setTimeout(turn, 0) : parentPort.postMessage(taken);
                    };
                    turn();
                });`, { eval: true, workerData: { end: b, seed,
                url: new URL('./link.js', import.meta.url).href } });
            const came = new Promise((resolve, reject)=>{
                worker.once('message', resolve);
                worker.once('error', reject);
            });
            let longest = 0;
            for (let n = 0; n < 600;)
            {
                const began = performance.now();
                for (const end = Math.min(600, n + 1 + Math.floor(random() * 20)); n < end; n++)
                {
                    const size = Math.floor(random() < 0.5 ? random() * 200 : random() * 9000);
                    const bytes = new Uint8Array(size).fill(n);
                    random() < 0.5 ? server.tell('t', 'take', [n, bytes])
                        : server.call('t', 'take', [n, bytes]).catch(()=>{});
                }
                longest = Math.max(longest, performance.now() - began);
                await new Promise(resolve=>setTimeout(resolve, random() * 3));
            }
            const taken = await came;
            await worker.terminate();
            server.close();
            await ended.catch(()=>{});
            assert.deepEqual(taken, Array.from({ length: 600 }, (_, n)=>n));
            assert.ok(longest < 60, `the sender's loop stood ${longest} ms`);
        });
}
