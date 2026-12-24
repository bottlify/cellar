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
import { mapFrame } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { createMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';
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

test('a space that ended while its end was asked, its place given to another since: the other'
    + ' stands; and of two ends asked at once one ends it', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB, limit: 32 * MIB }, threads: 8 });
    const nullFrame = run.place(F);
    /** A space of this thread's, `backed` frames of it written. @param {number} backed */
    const made = backed=>{
        const table = new Uint32Array(run.memory.buffer, run.place(64 * 4), 64);
        for (let frame = 0; frame < 64; frame++)
        {
            mapFrame(table, nullFrame, frame, -1);
        }
        const quiet = openQuiet({ memory: run.memory, slots: 4, identity: run.identity,
            at: run.place(quietBytes({ slots: 4 })) });
        const at = run.place(framesBytes({ count: 64, pageCount: run.pages.count }));
        const frames = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages,
            quiet, at });
        assert.equal(frames.map(0, backed * F), 'ok');
        return { frames, space: run.spaceOf(at) };
    };
    const first = made(8);
    // Asked, and before it goes on the space ends by its own thread and another is made.
    const late = run.endSpace(first.space);
    first.frames.close({ end: true });
    const second = made(5);
    assert.equal(second.space % run.pages.spaces, first.space % run.pages.spaces);
    assert.equal(await late, false);
    assert.deepEqual([run.pages.figures().spaces, run.pages.figures().committed], [1, 5]);
    assert.equal(second.frames.map(8 * F, F), 'ok', 'it lives');
    second.frames.close();
    const both = await Promise.all([run.endSpace(second.space), run.endSpace(second.space)]);
    assert.deepEqual(both.sort(), [false, true]);
    assert.deepEqual([run.pages.figures().spaces, run.pages.figures().committed], [0, 0]);
    run.close();
});

test('an end that throws leaves nothing of it open here: a thread\'s number that is none, and one'
    + ' whose repair cannot be made; the space stands, and is ended after', async()=>{
    const { run, keeper, pageFile, start } = await killed({ at: 'inside' });
    try
    {
        const { space } = await start();
        const { repairs } = run.identities.figures();
        for (const threads of [[-1], [run.identity.id + 1e9]])
        {
            await assert.rejects(run.endSpace(space, { pageFile, threads }));
            assert.equal(run.identities.figures().repairs, repairs, 'its opening closed');
        }
        assert.equal(run.pages.figures().spaces, 1);
        // A lock met on the way, as `LockHeld` says it.
        const { gone } = run.identities;
        run.identities.gone = ()=>{
            throw new Error('a lock held');
        };
        await assert.rejects(run.endSpace(space, { pageFile, threads: [1] }), /a lock held/);
        run.identities.gone = gone;
        assert.equal(run.identities.figures().repairs, repairs, 'nor after a gone that throws');
        assert.equal(await run.endSpace(space, { pageFile }), true);
        assert.deepEqual([run.pages.figures().spaces, run.pages.figures().committed], [0, 0]);
    }
    finally
    {
        keeper.close();
        run.close();
    }
});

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
