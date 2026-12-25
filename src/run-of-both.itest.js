/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run that only frames and bodies together make, asked by a thread that can put neither out: the
 * thread that has both, asleep in another wait outside every section, answers for the two.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { waitFor } from './bell.js';
import { bodyOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { framesBytes, openFrames } from './frames.js';
import { closeTable } from './frames-space.fixture.js';
import { createMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';

const MIB = 1 << 20;
const F = 65536;
const FRAMES = 512;
const WANTED = 30;

const ASKER = `const { workerData, parentPort } = require('node:worker_threads');
import(workerData.memoryAt).then(({ openMemory })=>{
    const run = openMemory(workerData.memory);
    const done = new Int32Array(workerData.done);
    const started = performance.now();
    let page = 0;
    let said = '';
    try
    {
        ({ page } = run.pages.withRoom(${WANTED}, ()=>run.pages.takeRun(${WANTED}), ()=>'no run'));
    }
    catch (e){
        said = String(e);
    }
    const ms = performance.now() - started;
    Atomics.store(done, 0, 1);
    Atomics.notify(done, 0);
    parentPort.postMessage({ page, said, ms });
});`;

test('a run of frames and bodies together, chosen by the keeper: the thread that sleeps with both'
    + ' puts the frames out too, and the asker has it soon', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 4,
        small: 256 * 1024 });
    assert.equal(run.place(F), F);
    const keeper = await run.openKeeper({ segmentBytes: MIB, disk: memoryDisk() });
    await keeper.ready();
    const reader = run.reader(keeper.calls);
    const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
        slots: 8, identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages, quiet,
        at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
        pageFile: { evict: ()=>true, restore: ()=>false, drop: ()=>true } });
    // By turns, 20 frames and 18 bodies of a page: neither alone lies in a row of 30.
    let frame = 0;
    let bodies = 0;
    while (run.pages.free() > 4)
    {
        for (let k = 0; k < 20 && run.pages.free() > 2; k++)
        {
            space.map(frame++ * F, F);
        }
        for (let k = 0; k < 18 && run.pages.free() > 4; k++)
        {
            reader.put(`b/${bodies}`, bodyOf(60 * 1024, bodies++ & 255));
        }
    }
    while (run.pages.free() > 0)
    {
        space.map(frame++ * F, F);
    }
    keeper.sweep();
    const done = new SharedArrayBuffer(8);
    const asker = new Worker(ASKER, { eval: true, workerData: { memory: run.memory, done,
        memoryAt: new URL('./memory.js', import.meta.url).href } });
    try
    {
        const answer = new Promise(resolve=>asker.once('message', resolve));
        waitFor(new Int32Array(done), 0, 0, 1, performance.now() + 8000, 0);
        const { page, said, ms } = await answer;
        assert.ok(page > 0, `${Math.round(ms)} ms: ${said}`);
        assert.ok(ms < 700, `${ms} ms`);
    }
    finally
    {
        await asker.terminate();
        run.close();
    }
});
