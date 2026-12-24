/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The bodies of the ordering gate's race of a space's end (`ordering.cases.fixture.js`): one
 * thread makes a space, ends it and at once has other bytes where its head lay, as the next
 * taker of those pages would, while others short of pages look at every space of the run and
 * take their locks. A byte of the next taker's changed, or a look that met its bytes, is torn.
 */

import { mapFrame } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { createMemory, openMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';

const F = 65536;
const FRAMES = 32;
/** The frames each side maps, more in all than the pages left to them. */
const MAPPED = 4;
const LEFT = 7;
const SLOTS = 8;
/** The next taker's word, no lock's holder and no count. */
const THEIRS = -1;
const TABLE_BYTES = FRAMES * 8;

/** A page file that keeps nothing: what the frames hold is nobody's question here. */
const nowhere = { evict: ()=>true, restore: ()=>true, drop: ()=>true };

/** The run of a race, all but a few of its pages taken. */
export const endsMemory = async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20, limit: 12 << 20 },
        threads: SLOTS });
    const nullFrame = run.place(F);
    const bytes = Math.ceil((TABLE_BYTES + quietBytes({ slots: SLOTS })
        + framesBytes({ count: FRAMES, pageCount: run.pages.count })) / 64 + 2) * 64;
    const heads = Array.from({ length: 4 }, ()=>run.place(bytes));
    while (run.pages.free() > LEFT)
    {
        run.place(F);
    }
    return { memory: run.memory, nullFrame, heads, bytes };
};
/** @typedef {Awaited<ReturnType<typeof endsMemory>>} EndsMemory */

/**
 * A space of `run`'s thread, everything of it in the `bytes` at `head`.
 *
 * @param {ReturnType<typeof openMemory>} run @param {EndsMemory} where @param {number} head
 */
const spaceIn = (run, { nullFrame }, head)=>{
    const { buffer } = run.memory;
    const table = new Uint32Array(buffer, head, FRAMES);
    for (let frame = 0; frame < FRAMES; frame++)
    {
        mapFrame(table, nullFrame, frame, -1);
    }
    const quietAt = head + TABLE_BYTES;
    const at = quietAt + Math.ceil(quietBytes({ slots: SLOTS }) / 64) * 64;
    return openFrames({ memory: run.memory, table, at, nullFrame, pages: run.pages,
        quiet: openQuiet({ memory: run.memory, at: quietAt, slots: SLOTS,
            identity: run.identity }), pageFile: nowhere });
};

/** Makes spaces and ends them. @param {EndsMemory} where @param {() => boolean} stopped */
export const ending = (where, stopped)=>{
    const run = openMemory(where.memory);
    const words = new Int32Array(where.memory.buffer, where.heads[0], where.bytes / 4);
    let written = 0;
    let torn = 0;
    while (!stopped())
    {
        words.fill(0);
        let met = false;
        try
        {
            const space = spaceIn(run, where, where.heads[0]);
            for (let tries = 0; tries < 100 && space.map(0, MAPPED * F) === 'later'; tries++)
            {
                space.settle();
            }
            while (!space.close({ end: true }))
            {
                // One looks still.
            }
        }
        catch {
            // A look at the space before this one wrote in this one's words.
            met = true;
        }
        words.fill(THEIRS);
        let changed = met;
        for (let looks = 0; looks < 4; looks++)
        {
            for (let i = 0; i < words.length; i++)
            {
                changed ||= Atomics.load(words, i) !== THEIRS;
            }
        }
        torn += changed ? 1 : 0;
        written++;
    }
    return { written, torn };
};

/**
 * Short of pages all the while: each map puts frames of the other spaces out.
 *
 * @param {EndsMemory} where @param {() => boolean} stopped @param {number} id
 * @param {boolean} bare  the look not said (`Pages.lookIn`), the case's control
 */
export const lookingOn = (where, stopped, id, bare)=>{
    const run = openMemory(where.memory);
    if (bare)
    {
        run.pages.lookIn = ()=>false;
    }
    const space = spaceIn(run, where, where.heads[1 + id]);
    let read = 0;
    let torn = 0;
    while (!stopped())
    {
        try
        {
            space.map(0, MAPPED * F);
            space.unmap(0, MAPPED * F);
            space.settle();
        }
        catch {
            torn++;
        }
        read++;
    }
    return { read, torn, met: space.figures().othersPutOut };
};
