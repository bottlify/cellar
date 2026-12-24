/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run of pages in a RAM whose free ones lie apart, the program's written frames between them:
 * the frames in the way are moved to free pages elsewhere, with a page file and with none, and
 * each keeps its bytes and its closed pages.
 */

import assert from 'node:assert/strict';
import { serveWhileWaiting } from './bell.js';
import { memoryDisk } from './disk.fixture.js';
import { FRAME_CLOSED, frameBits, markFrameClosed } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { closeTable, keeperFile } from './frames-space.fixture.js';
import { createMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';

import { test } from './test.fixture.js';

const F = 65536;
const MIB = 1 << 20;
const FRAMES = 512;

/**
 * A run of 16 MiB full of a space's frames, each filled with its number, then every third let go
 * of: `free` pages, no two together.
 *
 * @param {{ filed?: boolean }} [how]
 */
const cut = async({ filed = false } = {})=>{
    const run = await createMemory({ memory: { hot: 16 * MIB, ...filed ? { limit: 48 * MIB } : {} },
        threads: 4, small: 256 * 1024 });
    const keeper = filed ? await run.openKeeper({ segmentBytes: F, disk: memoryDisk() }) : null;
    await keeper?.ready();
    const nullFrame = run.place(F);
    const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
        identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
        at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
        pageFile: keeper === null ? null : keeperFile(keeper) });
    /** @type {number[]} */
    const held = [];
    for (let frame = 0; run.pages.free() > 0; frame++)
    {
        assert.equal(space.map(frame * F, F), 'ok');
        held.push(frame);
    }
    const bytesAt = (/** @type {number} */ frame)=>{
        assert.equal(space.pin(frame * F, F), 'ok');
        const at = space.where(frame * F);
        const bytes = new Uint8Array(run.memory.buffer, at, F);
        return { at, bytes };
    };
    /** Each frame's page, to tell those in a row. @type {Map<number, number>} */
    const pageOf = new Map();
    for (const frame of held)
    {
        const { at, bytes } = bytesAt(frame);
        bytes.fill(frame & 0xff);
        new Uint32Array(run.memory.buffer, at, 1)[0] = frame;
        pageOf.set(frame, at / F);
        space.release(frame * F, F);
    }
    const byPage = [...held].sort((a, b)=>Number(pageOf.get(a)) - Number(pageOf.get(b)));
    for (let k = 0; k < byPage.length; k += 3)
    {
        assert.equal(space.unmap(byPage[k] * F, F), true);
    }
    space.settle();
    const left = byPage.filter((_, k)=>k % 3 !== 0);
    return { run, space, quiet, table, nullFrame, left, pageOf,
        /** Every frame left holds what was written to it. */
        whole(){
            for (const frame of left)
            {
                const { at, bytes } = bytesAt(frame);
                assert.equal(new Uint32Array(run.memory.buffer, at, 1)[0], frame);
                assert.ok(bytes.subarray(4).every(byte=>byte === (frame & 0xff)), `frame ${frame}`);
                space.release(frame * F, F);
            }
        } };
};

for (const filed of [false, true])
{
    test(`written frames in a run's way are moved to pages free elsewhere, ${filed
        ? 'and not to the page file there is' : 'where no page file is'}`, async()=>{
        const { run, space, whole, left } = await cut({ filed });
        const free = run.pages.free();
        const wanted = 40;
        assert.ok(free >= wanted && free < 100, `${free} pages free`);
        const unserve = serveWhileWaiting(()=>space.settle());
        const at = run.place(wanted * F);
        const { movedAside, pagesOut, evicting } = /** @type {any} */ (space.figures());
        assert.equal(run.pages.free(), free - wanted);
        assert.ok(movedAside >= wanted / 2 && movedAside <= wanted, `${movedAside} moved`);
        assert.deepEqual([pagesOut, evicting], [0, 0]);
        new Uint8Array(run.memory.buffer, at, wanted * F).fill(0xee);
        whole();
        assert.equal(run.pages.figures().held, left.length);
        // And again while the free pages do, the frames moved before moved once more.
        const more = run.place((free - wanted) * F);
        new Uint8Array(run.memory.buffer, more, (free - wanted) * F).fill(0xdd);
        whole();
        assert.equal(run.pages.free(), 0);
        unserve();
        run.close();
    });
}

test('more than the pages free is refused with no page file, every frame where it was', async()=>{
    const { run, space, whole, left, pageOf } = await cut();
    const unserve = serveWhileWaiting(()=>space.settle());
    assert.throws(()=>run.place((run.pages.free() + 1) * F), { name: 'RoomRefused' });
    assert.equal(/** @type {any} */ (space.figures()).movedAside, 0);
    for (const frame of left)
    {
        assert.equal(space.pin(frame * F, F), 'ok');
        assert.equal(space.where(frame * F) / F, pageOf.get(frame));
        space.release(frame * F, F);
    }
    whole();
    unserve();
    run.close();
});

test('pages given back that a reader holds up count as free: the run waits for them', async()=>{
    const { run, space, quiet, whole, left } = await cut();
    // Another thread's section, and the pages freed after it began.
    const slot = quiet.join();
    quiet.enter(slot);
    const gone = left.splice(0, 40);
    gone.forEach(frame=>space.unmap(frame * F, F));
    space.settle();
    const free = run.pages.free();
    const page = run.pages.askRun(free + 30);
    assert.equal(run.pages.movesAside(), true);
    space.settle();
    assert.equal(run.pages.runRefused(page), 0);
    quiet.leave(slot);
    const unserve = serveWhileWaiting(()=>space.settle());
    run.pages.dropRun();
    run.place((free + 30) * F);
    whole();
    unserve();
    run.close();
});

test('a frame pinned is moved round, and one closed stays closed where it goes', async()=>{
    const { run, space, whole, left, table, nullFrame } = await cut();
    // Every tenth of those left pinned: rows of 14 pages lie between them.
    const pinned = left.filter((_, k)=>k % 10 === 0);
    for (const frame of pinned)
    {
        assert.equal(space.pin(frame * F, F), 'ok');
    }
    const places = pinned.map(frame=>space.where(frame * F));
    const closed = left.filter((_, k)=>k % 10 === 5);
    closed.forEach(frame=>markFrameClosed(table, nullFrame, frame, true));
    const unserve = serveWhileWaiting(()=>space.settle());
    run.place(12 * F);
    assert.ok(/** @type {any} */ (space.figures()).movedAside > 0);
    assert.deepEqual(pinned.map(frame=>space.where(frame * F)), places, 'no pin moved');
    assert.ok(closed.every(frame=>(frameBits(table, frame) & FRAME_CLOSED) !== 0));
    whole();
    unserve();
    run.close();
});
