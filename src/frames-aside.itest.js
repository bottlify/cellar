/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Runs made again and again of a RAM whose free pages lie apart, its frames moved out of their
 * way, while three threads read and write those frames, each a word of its own: no write is lost,
 * whatever a thread was doing as a frame moved, and each finds every frame's own bytes.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { FRAME_CHECK, frameBits, placeOf } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { closeTable } from './frames-space.fixture.js';
import { createMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';
import { test } from './test.fixture.js';

const F = 65536;
const MIB = 1 << 20;
const FRAMES = 512;

/**
 * Runs made while three threads write, each choosing its frames by `seed`.
 *
 * @param {number} seed @param {Worker[]} workers  put here, for its caller to end
 */
const movedUnder = async(seed, workers)=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 8, small: 256 * 1024 });
    const nullFrame = run.place(F);
    const tableAt = run.place(FRAMES * 4);
    const table = new Uint32Array(run.memory.buffer, tableAt, FRAMES);
    closeTable(table);
    const quietAt = run.place(quietBytes({ slots: 8 }));
    const spaceAt = run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count }));
    const quiet = openQuiet({ memory: run.memory, at: quietAt, slots: 8, identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
        at: spaceAt, pageFile: null });
    let frames = 0;
    for (; run.pages.free() > 0; frames++)
    {
        assert.equal(space.map(frames * F, F), 'ok');
        new Uint32Array(run.memory.buffer, placeOf(table, frames * F), 4)
            .set([frames, 0, 0, 0]);
    }
    /** @type {number[]} */
    const left = [];
    for (let frame = 0; frame < frames; frame++)
    {
        frame % 3 === 0 ? space.unmap(frame * F, F) : left.push(frame);
    }
    space.settle();
    const stop = new Int32Array(new SharedArrayBuffer(4));
    workers.push(...[1, 2, 3].map(word=>new Worker(new URL('./frames-aside.worker.fixture.js',
        import.meta.url), { workerData: { memory: run.memory, frames: FRAMES, tableAt, quietAt,
        spaceAt, nullFrame, left, stop, word, seed: seed + word } })));
    const failed = Promise.race(workers.map(worker=>new Promise((_, reject)=>{
        worker.once('error', reject);
    })));
    const toldBy = ()=>Promise.race([failed, Promise.all(workers.map(worker=>new Promise(resolve=>{
        worker.once('message', resolve);
    })))]);
    await toldBy();
    const wanted = 40;
    /** Frames pinned where the last run was: the next is made elsewhere. @type {number[]} */
    let blocks = [];
    for (let round = 0; round < 80; round++)
    {
        const at = run.place(wanted * F);
        new Uint32Array(run.memory.buffer, at, wanted * F / 4).fill(0xeeeeeeee);
        for (const frame of blocks)
        {
            space.release(frame * F, F);
            space.unmap(frame * F, F);
        }
        blocks = [];
        run.give(at);
        // Until none is free: `free()` alone may count a page twice as it changes hands.
        for (let frame = frames; run.pages.free() > 0 && space.map(frame * F, F) === 'ok'; frame++)
        {
            blocks.push(frame);
        }
        assert.ok(blocks.length > wanted, `${blocks.length} mapped`);
        const inRun = (/** @type {number} */ frame)=>{
            const place = placeOf(table, frame * F);
            return place >= at && place < at + wanted * F && (place - at) / F % 8 === round % 8;
        };
        const stay = new Set(blocks.filter(inRun));
        blocks.forEach(frame=>stay.has(frame) || space.unmap(frame * F, F));
        blocks = [...stay];
        blocks.forEach(frame=>assert.equal(space.pin(frame * F, F), 'ok'));
        space.settle();
        await new Promise(resolve=>setTimeout(resolve, 1));
        space.settle();
    }
    const { movedAside } = /** @type {any} */ (space.figures());
    const told = toldBy();
    Atomics.store(stop, 0, 1);
    const said = /** @type {any[]} */ (await told);
    await Promise.all(workers.map(worker=>worker.terminate()));
    assert.deepEqual(said.map(one=>one.wrong), [[], [], []]);
    assert.ok(movedAside > 200 && said.every(one=>one.faults > 0), `${movedAside} moved, ${
        said.map(one=>one.faults)} faults`);
    said[0].added.forEach((/** @type {[number, number]} */ [frame], /** @type {number} */ k)=>{
        for (let tries = 0; (frameBits(table, frame) & FRAME_CHECK) !== 0 && tries < 50; tries++)
        {
            space.fault(frame);
        }
        assert.deepEqual([...new Uint32Array(run.memory.buffer, placeOf(table, frame * F), 4)],
            [frame, ...said.map(one=>one.added[k][1] >>> 0)], `frame ${frame}`);
    });
    run.close();
};

for (const seed of [12345, 777])
{
    test(`frames moved from a run's way under three threads that write lose no write: ${seed}`,
        { timeout: 60_000 }, async()=>{
            /** @type {Worker[]} */
            const workers = [];
            try
            {
                await movedUnder(seed, workers);
            }
            finally
            {
                // One that failed left them writing for ever, and its suite never ended.
                await Promise.all(workers.map(worker=>worker.terminate()));
            }
        });
}
