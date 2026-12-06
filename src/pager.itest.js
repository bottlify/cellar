/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pages of one memory put out and read back from two threads at once through
 * the remote keeper (`pager.worker.fixture.js`), the keeper on this thread
 * serving both: one puts its pages out while the other reads back pages put
 * out before.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { Worker } from 'node:worker_threads';
import { cacheOf } from './cache.fixture.js';
import { createChannel } from './channel.js';
import { memoryDisk } from './disk.fixture.js';
import { answerKeeper, serveKeeperChannel } from './remote.js';

const SIZE = 4096;
const COUNT = 300;

/** The bytes page `n` holds, as the worker makes them. @param {number} n */
const pageBytes = n=>Uint8Array.from({ length: SIZE }, (_, i)=>(i * 7 + n * 13) & 255);

test('one thread puts pages out while another reads others back, through one keeper',
    async()=>{
        const { keeper } = await cacheOf({ disk: memoryDisk() });
        const pages = new SharedArrayBuffer(2 * COUNT * SIZE);
        const ram = new Uint8Array(pages);
        // The pages the reading thread reads back, put out here first.
        for (let n = COUNT; n < 2 * COUNT; n++)
        {
            ram.set(pageBytes(n), n * SIZE);
            assert.equal(keeper.evict(`page/${n}`, ram.subarray(n * SIZE, (n + 1) * SIZE)), true);
        }
        ram.fill(0, COUNT * SIZE);
        const answer = answerKeeper({ keeper, pages: ram });
        const run = (/** @type {string} */ role, /** @type {number} */ from)=>{
            const channel = createChannel({ slots: 4, slotBytes: 256 });
            const served = serveKeeperChannel(channel, answer);
            const worker = new Worker(new URL('./pager.worker.fixture.js', import.meta.url),
                { workerData: { channel, pages, role, from, count: COUNT, size: SIZE } });
            return new Promise((resolve, reject)=>{
                worker.once('message', resolve);
                worker.once('error', reject);
            }).finally(()=>{
                served.close();
                return worker.terminate();
            });
        };
        const [out, back] = await Promise.all([run('out', 0), run('in', COUNT)]);
        assert.deepEqual(out, { done: COUNT, wrong: 0 }, 'every page put out');
        assert.deepEqual(back, { done: COUNT, wrong: 0 }, 'every page back, byte for byte');
        // The pages the first thread put out are the keeper's now: read back here.
        for (let n = 0; n < COUNT; n++)
        {
            const view = ram.subarray(n * SIZE, (n + 1) * SIZE);
            assert.equal(keeper.restore(`page/${n}`, view), true);
            assert.deepEqual(view, pageBytes(n), `page ${n}`);
        }
    });
