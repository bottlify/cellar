/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { Worker } from 'node:worker_threads';
import { FRAME_BYTES as F } from './frame-table.js';
import { fileByte, fileSource, keeperFile, openSpace, spaceOf, whole } from './frames.fixture.js';

test('a reader serves while a competing repair holds the lock, then publishes once', async()=>{
    const s = await spaceOf(8, 6);
    assert.equal(s.space.source(0, F, fileSource().source), 'ok');
    const free = s.pages.free();
    const flags = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(new URL('./frames-giveup.worker.fixture.js', import.meta.url),
        { workerData: { memory: s.memory, frames: 8, ram: 6, flags: flags.buffer } });
    const result = new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    });
    // The reader inside its fill, its page taken.
    while (Atomics.load(flags, 0) !== 1)
    {
        Atomics.wait(flags, 0, 0, 10);
    }
    const dead = openSpace(s.memory, 8, 6, null);
    // The repair, holding the frames' lock, lets the reader go on and waits for it to
    // serve a turn, then writes what it counted.
    const repairer = openSpace(s.memory, 8, 6, keeperFile(s.keeper), { before: {
        at: 'pages.commitNow', run: ()=>{
            Atomics.store(flags, 0, 2);
            Atomics.notify(flags, 0);
            while (Atomics.load(flags, 0) !== 3)
            {
                Atomics.wait(flags, 0, 2, 10);
            }
        } } });
    repairer.space.gone(dead.identity.id);
    assert.equal(await result, 'ok');
    await worker.terminate();
    s.space.settle();
    assert.equal(s.space.figures().restoring, 0, 'finished');
    assert.equal(s.pages.free(), free - 1, 'its page published');
    assert.equal(s.read(9), fileByte(0, 9));
    whole(s, 'after the read');
});
