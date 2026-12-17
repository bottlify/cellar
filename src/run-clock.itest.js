/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's clock's gate: a space's own thread faults and writes its frames while the
 * main thread, short of pages for a space of its own whose frames are pinned, puts the
 * same frames out from under it through its own page file - one put-out under the
 * space's lock, whoever does it. Seeded; every read the worker makes is checked against
 * its model (`run-clock.worker.fixture.js`), so a frame lost or torn by a put-out that
 * raced a fault is seen.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { Worker } from 'node:worker_threads';
import { createChannel } from './channel.js';
import { FRAME_BYTES } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { closeTable, keeperFile } from './frames-space.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { openKeeper } from './keeper.js';
import { openPages, pagesAccountBytes } from './pages.js';
import { openQuiet, quietBytes } from './quiet.js';
import { answerKeeper, serveKeeperChannel } from './remote.js';

const F = FRAME_BYTES;
const FRAMES = 64;
const RAM = 24;
const SLOTS = 8;
/** The memory's first page: the account, the identities and quiet; its second the null frame. */
const FIRST = 2;

for (const seed of [1, 2, 3])
{
    test(`seed ${seed}: a space's thread faults its frames while another thread puts them out`
        + ' for pages of its own; no frame lost or torn', async()=>{
        const keeper = await openKeeper({ budget: 4 << 20, segmentBytes: 1 << 16,
            disk: memoryDisk() });
        await keeper.ready();
        const memory = new WebAssembly.Memory({ initial: FIRST, maximum: FIRST + RAM,
            shared: true });
        const identitiesAt = Math.ceil(pagesAccountBytes({ count: RAM }) / 64) * 64;
        const quietAt = identitiesAt + Math.ceil(identitiesBytes({ count: SLOTS }) / 64) * 64;
        assert.ok(quietAt + quietBytes({ slots: SLOTS }) <= F);
        const identity = openIdentities({ memory, at: identitiesAt, count: SLOTS, boundMs: 5 })
            .join();
        const pages = openPages({ memory, at: 0, first: FIRST, count: RAM, identity });
        const quiet = openQuiet({ memory, at: quietAt, slots: SLOTS, identity });
        const channel = createChannel({ slots: 4, slotBytes: 256 });
        const server = serveKeeperChannel(channel, answerKeeper({ keeper, pages: memory }));
        const done = new SharedArrayBuffer(4);
        const worker = new Worker(new URL('./run-clock.worker.fixture.js', import.meta.url),
            { workerData: { memory, frames: FRAMES, ram: RAM, first: FIRST, channel,
                identitiesAt, quietAt, slots: SLOTS, seed: seed * 7919, ops: 1500, own: 19,
                nullFrame: F, done } });
        /** @type {Promise<any>} */
        const result = new Promise((resolve, reject)=>{
            worker.on('message', message=>{
                if (message.ready !== true)
                {
                    resolve(message);
                }
            });
            worker.once('error', reject);
        });
        try
        {
            // Its own space once the worker's is made and holds most of the RAM.
            await new Promise(resolve=>{
                worker.once('message', resolve);
            });
            const metaBytes = Math.ceil(FRAMES * 4 / 64) * 64 + framesBytes({ count: FRAMES,
                pageCount: RAM });
            const meta = /** @type {{ page: number }} */ (pages.takeRun(Math.ceil(metaBytes / F)));
            pages.placed(meta.page, Math.ceil(metaBytes / F));
            const table = new Uint32Array(memory.buffer, meta.page * F, FRAMES);
            closeTable(table);
            const space = openFrames({ memory, table, nullFrame: F, pages, quiet,
                at: meta.page * F + Math.ceil(FRAMES * 4 / 64) * 64,
                pageFile: keeperFile(keeper), prefix: 'asker/' });
            // Its frames pinned as they are mapped, four at most, the oldest let go of: it
            // has nothing of its own to put out, so each map is the run's clock's.
            /** @type {number[]} */
            const pinned = [];
            let frame = 0;
            let maps = 0;
            while (Atomics.load(new Int32Array(done), 0) === 0)
            {
                const answer = space.map(frame * F, F);
                if (answer === 'ok' && space.pin(frame * F, F) === 'ok')
                {
                    maps++;
                    pinned.push(frame);
                    frame = (frame + 1) % FRAMES;
                    if (pinned.length > 4)
                    {
                        const oldest = /** @type {number} */ (pinned.shift());
                        space.release(oldest * F, F);
                        space.unmap(oldest * F, F);
                    }
                }
                else
                {
                    assert.notEqual(answer, 'failed', 'the asker refused');
                    space.settle();
                }
                // The worker's page file is served here.
                await new Promise(resolve=>{
                    setImmediate(resolve);
                });
            }
            const { wrong, figures } = await result;
            assert.deepEqual(wrong, []);
            const mine = space.figures();
            assert.ok(mine.othersPutOut > 0,
                `the asker put the sleeper's frames out: ${maps} maps`);
            assert.ok(figures.pagesIn > 0, 'the worker read them back');
            assert.ok(figures.pagesOut >= mine.othersPutOut, 'put out as the worker\'s own');
            for (const one of pinned)
            {
                space.release(one * F, F);
            }
        }
        finally
        {
            await worker.terminate();
            server.close();
            await server.ended;
            keeper.close();
        }
    });
}
