/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Runs made again and again of a RAM whose free pages lie apart, its frames moved out of their
 * way, while another thread reads and writes those frames: no write of it is lost, whatever it
 * was doing as a frame moved, and it finds each frame's own bytes.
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

test('frames moved out of a run\'s way under a thread that writes them lose no write', {
    timeout: 60_000 }, async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4, small: 256 * 1024 });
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
        new Uint32Array(run.memory.buffer, placeOf(table, frames * F), 2).set([frames, 0]);
    }
    const left = [];
    for (let frame = 0; frame < frames; frame++)
    {
        frame % 3 === 0 ? space.unmap(frame * F, F) : left.push(frame);
    }
    space.settle();
    const stop = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(new URL('./frames-aside.worker.fixture.js', import.meta.url), {
        workerData: { memory: run.memory, frames: FRAMES, tableAt, quietAt, spaceAt, nullFrame,
            left, stop } });
    const failed = new Promise((_, reject)=>{
        worker.once('error', reject);
    });
    await Promise.race([failed, new Promise(resolve=>{
        worker.once('message', resolve);
    })]);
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
        for (let frame = frames; run.pages.free() > 0; frame++)
        {
            assert.equal(space.map(frame * F, F), 'ok');
            blocks.push(frame);
        }
        const inRun = (/** @type {number} */ frame)=>{
            const place = placeOf(table, frame * F);
            return place >= at && place < at + wanted * F && (place - at) / F % 8 === round % 8;
        };
        const stay = blocks.filter(inRun);
        blocks.forEach(frame=>inRun(frame) || space.unmap(frame * F, F));
        blocks = stay;
        blocks.forEach(frame=>assert.equal(space.pin(frame * F, F), 'ok'));
        space.settle();
        await new Promise(resolve=>setTimeout(resolve, 1));
        space.settle();
    }
    const { movedAside } = /** @type {any} */ (space.figures());
    const told = new Promise(resolve=>{
        worker.once('message', resolve);
    });
    Atomics.store(stop, 0, 1);
    const { added, wrong, faults } = /** @type {any} */ (await Promise.race([failed, told]));
    await worker.terminate();
    assert.deepEqual(wrong, []);
    assert.ok(movedAside > 200 && faults > 0, `${movedAside} moved, ${faults} faults`);
    for (const [frame, count] of added)
    {
        for (let tries = 0; (frameBits(table, frame) & FRAME_CHECK) !== 0 && tries < 50; tries++)
        {
            space.fault(frame);
        }
        assert.deepEqual([...new Uint32Array(run.memory.buffer, placeOf(table, frame * F), 2)],
            [frame, count >>> 0], `frame ${frame}`);
    }
    run.close();
});
