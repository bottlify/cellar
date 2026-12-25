/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The cache's floor over two threads: a program in a worker takes every page it is let have, while
 * the keeper's thread puts bodies; none is refused, none waits, and the program has all but the
 * floor. With no page file, so nothing of the program's can go to make the room.
 */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

import { createMemory } from './memory.js';
import { test } from './test.fixture.js';

const MIB = 1 << 20;

test('a program on its own thread fills the RAM as bodies are put: each has its room of the floor',
    async()=>{
        /** @type {number[]} */
        const frames = [];
        for (const floor of [0, 4 * MIB])
        {
            const run = await createMemory({ memory: { hot: 64 * MIB, cacheFloor: floor },
                threads: 4, diskRoom: 0 });
            const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, disk: null,
                coldAfterMs: 1e6 });
            const reader = run.reader({ ...keeper.calls });
            const told = new SharedArrayBuffer(16);
            const words = new Int32Array(told);
            const worker = new Worker(new URL('./held-spare.worker.fixture.js', import.meta.url));
            /** @param {string} word */
            const heard = async word=>{
                for (let [message] = await once(worker, 'message'); message !== word;)
                {
                    [message] = await once(worker, 'message');
                }
            };
            const ready = heard('ready');
            await run.attach(worker, { extra: { told } });
            await ready;
            try
            {
                worker.postMessage('fill');
                let put = 0;
                let longest = 0;
                const done = heard('said');
                for (let n = 0; n < 500; n++)
                {
                    const began = performance.now();
                    put += reader.put(`code/${n}`, new Uint8Array(3000).fill(n & 255)) ? 1 : 0;
                    longest = Math.max(longest, performance.now() - began);
                    n % 25 === 0 && await new Promise(resolve=>setTimeout(resolve, 1));
                }
                await done;
                frames.push(words[1]);
                if (floor > 0)
                {
                    assert.equal(put, 500);
                    assert.ok(longest < 50, `a put took ${longest} ms`);
                    const { cached, floorLacks } = run.pages.figures();
                    assert.ok(cached <= 64, `${cached} pages`);
                    assert.equal(floorLacks, 64 - cached);
                    for (let n = 0; n < 500; n++)
                    {
                        assert.equal(reader.look(`code/${n}`), 'hot', `code ${n}`);
                        assert.ok(reader.with(`code/${n}`,
                            (/** @type {Uint8Array} */ b)=>b.every(byte=>byte === (n & 255))));
                    }
                }
            }
            finally
            {
                await worker.terminate();
                run.close();
            }
        }
        assert.ok(frames[0] - frames[1] <= 66 && frames[1] > 700, `${frames} frames`);
    });
