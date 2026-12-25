/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A window read by threads that run as generated code does, while another puts its frames out and
 * back for want of RAM: no write of theirs is lost to a page that is not there.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { FRAME_BYTES as F, frameAt, mapFrame } from './frame-table.js';
import { createMemory } from './memory.js';
import { framesBytes, openFrames } from './frames.js';
import { openQuiet, quietBytes } from './quiet.js';

const MIB = 1 << 20;
/** The program's frames, read all the while; as many again pass through the RAM beside them. */
const FRAMES = 180;
const COUNT = 480;
/** The last of those others: with the program's, fewer than the commit limit. */
const LAST = 470;

test('threads that read a window by plain accesses, then by its flags, while its frames go to the'
    + ' disk and come back, lose no write', { timeout: 60_000 }, async()=>{
    const run = await createMemory({ memory: { hot: 40 * MIB, window: 64 * MIB,
        limit: 120 * MIB }, threads: 8 });
    const nullFrame = run.place(F);
    const tableAt = run.place(COUNT * 4);
    const quietAt = run.place(quietBytes({ slots: 8 }));
    const at = run.place(framesBytes({ count: COUNT, pageCount: run.pages.count }));
    const flagsAt = run.place(COUNT * 16);
    const stopAt = run.place(4);
    const readingAt = run.place(4);
    const table = new Uint32Array(run.memory.buffer, tableAt, COUNT);
    for (let frame = 0; frame < COUNT; frame++)
    {
        mapFrame(table, nullFrame, frame, -1);
    }
    const quiet = openQuiet({ memory: run.memory, at: quietAt, slots: 8, identity: run.identity });
    /** @type {Map<string, Uint8Array>} */
    const disk = new Map();
    const space = openFrames({ memory: run.memory, table, at, nullFrame, pages: run.pages, quiet,
        window: { flags: { at: flagsAt, bit: 128 } }, pageFile: {
            evict: (name, view)=>{
                disk.set(name, view.slice());
                return true;
            },
            restore: (name, view)=>{
                view.set(/** @type {Uint8Array} */ (disk.get(name)));
                return true;
            },
            drop: name=>disk.delete(name),
        } });
    const window = /** @type {{ at: number, bytes: number }} */ (space.window);
    /** @param {number} frame */
    const mapped = async frame=>{
        for (let said = space.map(frame * F, F); said !== 'ok'; said = space.map(frame * F, F))
        {
            assert.equal(said, 'later');
            space.settle();
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
    };
    for (let frame = 0; frame < FRAMES; frame++)
    {
        await mapped(frame);
    }
    // The rest of the RAM another's, homes past the program's first among it.
    for (let k = 0; k < 330; k++)
    {
        run.pages.placed(run.pages.take()?.page ?? 0);
    }
    // A word of each frame its own, on another page of the frame.
    const workers = [4096 * 3, 4096 * 12].map(mine=>new Worker(new URL(
        './frames-window.worker.fixture.js', import.meta.url), { workerData: { memory: run.memory,
        quietAt, at: window.at, stateAt: space.windowStateAt, flagsAt, frames: FRAMES, stopAt,
        mine, readingAt } }));
    /** @type {any[]} */
    let said;
    try
    {
        const heard = workers.map(worker=>new Promise((resolve, reject)=>{
            worker.on('message', resolve);
            worker.on('error', reject);
        }));
        // Read by plain accesses first; then more is mapped than the RAM holds, round after round.
        while (Atomics.load(new Int32Array(run.memory.buffer), readingAt / 4) < workers.length)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        // For 4 s, and on until enough went out and came back, on a machine busy with others.
        const from = performance.now();
        const enough = ()=>{
            const { pagesOut, pagesIn } = space.figures();
            const ms = performance.now() - from;
            return ms > 30_000 || (ms > 4000 && pagesOut > 500 && pagesIn > 100);
        };
        for (let next = FRAMES; !enough(); next = next === LAST ? FRAMES : next + 1)
        {
            space.unmap(next * F, F);
            await mapped(next);
            new Int32Array(run.memory.buffer, frameAt(table, next), F / 4).fill(-next);
            // One of the program's back, wherever it went.
            for (let asks = 0; asks < 50 && space.fault(next % FRAMES) === 'later'; asks++)
            {
                space.settle();
                await new Promise(resolve=>setTimeout(resolve, 0));
            }
        }
        Atomics.store(new Int32Array(run.memory.buffer), stopAt / 4, 1);
        said = /** @type {any[]} */ (await Promise.all(heard));
    }
    finally
    {
        await Promise.all(workers.map(worker=>worker.terminate()));
    }
    const { pagesOut, pagesIn, homeWaits } = space.figures();
    assert.equal(homeWaits, 0, 'no keeper to wait for');
    assert.ok(pagesOut > 500 && pagesIn > 100, `${pagesOut} out, ${pagesIn} in`);
    for (const one of said)
    {
        assert.equal(one.wrong, 0, one.first);
        assert.ok(one.plain > 10_000 && one.tested > 10_000 && one.away > 100, JSON.stringify(one));
    }
    assert.equal(space.audit().wrong, 0);
    run.close();
});
