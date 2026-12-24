/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The space of a process that was killed, ended by the run's thread (`run.endSpace`): wherever
 * it stood, its pages, its commit and its slots of the page file are the run's again, and a
 * process after it, of the same name and place, has nothing of it.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { createChannel } from './channel.js';
import { memoryDisk } from './disk.fixture.js';
import { createMemory } from './memory.js';
import { answerKeeper, serveKeeperChannel } from './remote.js';

const F = 65536;
const MIB = 1 << 20;

/** @param {{ at: string, frames?: number }} how  where the process stops for good */
const killed = async({ at, frames = 64 })=>{
    const run = await createMemory({ memory: { hot: 16 * MIB, limit: 32 * MIB }, threads: 8 });
    const keeper = await run.openKeeper({ disk: memoryDisk() });
    await keeper.ready();
    const pageFile = await keeper.openPageFile();
    assert.ok(pageFile);
    const nullFrame = run.place(F);
    const start = async()=>{
        const channel = createChannel({ slots: 4, slotBytes: 256 });
        const server = serveKeeperChannel(channel, answerKeeper({ keeper, pageFile,
            pages: run.memory }));
        const worker = new Worker(new URL('./end-space.worker.fixture.js', import.meta.url));
        const stopped = new Promise((resolve, reject)=>{
            worker.on('error', reject);
            worker.on('message', said=>typeof said?.space === 'number' && resolve(said));
        });
        await run.attach(worker, { extra: { channel, frames, nullFrame, at, prefix: 'frames/9/' } });
        const said = await stopped;
        await run.end(worker);
        server.close();
        return /** @type {{ space: number, id: number }} */ (said);
    };
    return { run, keeper, pageFile, start };
};

for (const at of ['inside', 'fault', 'locked'])
{
    test(`a process killed ${at === 'fault' ? 'in the middle of a fault' : at === 'locked'
        ? 'with the lock of its frames held' : 'inside its section, a frame pinned'}: its space is`
        + ' ended from outside, and one after it on the same place stands whole', async()=>{
        const { run, keeper, pageFile, start } = await killed({ at });
        try
        {
            const first = await start();
            const left = run.pages.figures();
            assert.deepEqual([left.spaces, left.committed], [1, 64], 'nobody ended it');
            assert.ok(left.held > 0 && pageFile.figures().frames > 0);
            assert.equal(await run.endSpace(first.space, { pageFile }), true);
            const after = run.pages.figures();
            assert.deepEqual([after.spaces, after.held, after.committed], [0, 0, 0]);
            assert.equal(pageFile.figures().frames, 0, 'every slot free');
            const second = await start();
            assert.notEqual(second.space, first.space);
            assert.equal(second.space % run.pages.spaces, first.space % run.pages.spaces,
                'the place given again');
            assert.equal(await run.endSpace(first.space, { pageFile }), false, 'late: not its own');
            assert.deepEqual([run.pages.figures().spaces, run.pages.figures().committed], [1, 64]);
            assert.equal(await run.endSpace(second.space, { pageFile }), true);
        }
        finally
        {
            keeper.close();
            run.close();
        }
    });
}
