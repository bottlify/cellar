/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's clock: a thread short of pages is answered by the run as a whole, not by
 * the space that holds the pages at its own next slow path. It opens any space by its
 * place on the account (`openFrames({ pages, space })`) and puts out that space's cold
 * frames through its own page file, by the space's own put-out under its lock - so a
 * space whose threads all sleep gives, and a space with nothing that can go is said at
 * once, never waited for.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { createMemory } from './memory.js';
import { RoomRefused } from './pages.js';
import { framesBytes, openFrames } from './frames.js';
import { openQuiet, quietBytes } from './quiet.js';
import { memoryDisk } from './disk.fixture.js';
import { bodyOf } from './cache.fixture.js';
import { NULL_FRAME, closeTable, keeperFile, readByte, writeByte } from './frames-space.fixture.js';

const KIB = 1024;
const MIB = 1024 * KIB;
const F = 65536;
const FRAMES = 1024;

/**
 * A run of 8 MiB of RAM, its keeper with a disk, and spaces over its pages, each opened
 * on this thread by its host: `files[k]` whether space `k` is given the keeper as its
 * page file. The first given one is this thread's way to put out frames for a take
 * that is no space's.
 *
 * @param {boolean[]} files
 */
const runOf = async files=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 4,
        small: 256 * KIB });
    const keeper = await run.openKeeper({ segmentBytes: 64 * KIB, disk: memoryDisk() });
    await keeper.ready();
    assert.equal(run.place(F), NULL_FRAME);
    const spaces = files.map((file, k)=>{
        const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
        closeTable(table);
        const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
            slots: 8,
            identity: run.identity });
        const space = openFrames({ memory: run.memory, table, prefix: `s${k}/`,
            at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
            nullFrame: NULL_FRAME,
            pages: run.pages, quiet, pageFile: file ? keeperFile(keeper) : null });
        return { space, table, quiet,
            /** @param {number} address */
            read: address=>readByte(run.memory, table, space, address),
            /** @param {number} address @param {number} value */
            write: (address, value)=>writeByte(run.memory, table, space, address, value) };
    });
    return { run, keeper, spaces };
};

/**
 * Space `s` mapped frame by frame until no page of the RAM is free, each frame written
 * with a byte of its own: how many it mapped.
 *
 * @param {any} run @param {{ space: import('./frames.js').Frames,
 *     write: (address: number, value: number) => void }} s
 */
const fill = (run, s)=>{
    let frames = 0;
    while (run.pages.free() > 0)
    {
        assert.equal(s.space.map(frames * F, F), 'ok');
        s.write(frames * F + frames, (frames * 7 + 1) & 255);
        frames++;
    }
    return frames;
};

/** `work`'s answer and the ms it took. @template T @param {() => T} work */
const timed = work=>{
    const started = performance.now();
    const answer = work();
    return { answer, ms: performance.now() - started };
};

test('a space whose threads all sleep holds the RAM: another\'s map past it gets a page at once by'
    + ' putting out the sleeper\'s cold frame, which reads back whole at the sleeper\'s fault',
async()=>{
    // B first: this thread's way to put frames out is B's page file; A sleeps from now on.
    const { run, spaces: [b, a] } = await runOf([true, true]);
    try
    {
        const mapped = fill(run, a);
        const { answer, ms } = timed(()=>b.space.map(0, F));
        assert.equal(answer, 'ok', 'a page now, A never called');
        assert.ok(ms < 500, `at once: ${ms} ms`);
        // Two: a page for B's frames' state, and one for the frame.
        assert.equal(b.space.figures().othersPutOut, 2);
        assert.equal(a.space.figures().pagesOut, 2, 'A\'s frames on the disk, by B\'s thread');
        assert.equal(run.pages.demand(), 0, 'nothing asked of A');
        b.write(5, 99);
        // A wakes: every frame as it wrote it, the one put out read back by its own fault.
        for (let frame = 0; frame < mapped; frame++)
        {
            assert.equal(a.read(frame * F + frame), (frame * 7 + 1) & 255, `A's frame ${frame}`);
        }
        assert.ok(a.space.figures().pagesIn >= 2, 'read back from the page file');
        assert.equal(b.read(5), 99);
    }
    finally
    {
        run.close();
    }
});

test('a space left a few frames beside one that holds the rest of the RAM keeps them: its page'
    + ' comes of the other\'s, not of its own that it needs next, round and round', async()=>{
    const { run, spaces: [b, a] } = await runOf([true, true]);
    try
    {
        const mapped = fill(run, a);
        const NEEDED = 6;
        for (let frame = 0; frame < NEEDED; frame++)
        {
            assert.equal(b.space.map(frame * F, F), 'ok');
            b.write(frame * F, frame + 1);
        }
        for (let round = 0; round < 50; round++)
        {
            for (let frame = 0; frame < NEEDED; frame++)
            {
                assert.equal(b.read(frame * F), frame + 1);
            }
        }
        assert.equal(b.space.figures().pagesOut, 0, 'its own stay');
        for (let frame = 0; frame < mapped; frame++)
        {
            assert.equal(a.read(frame * F + frame), (frame * 7 + 1) & 255, `A's frame ${frame}`);
        }
    }
    finally
    {
        run.close();
    }
});

test('two spaces with a few frames each, and no more to be had, come to as many as each needs:'
    + ' the second is not left with one, nor takes what the first needs again and again', async()=>{
    const { run, spaces: [b, a] } = await runOf([true, true]);
    try
    {
        const LEFT = 14;
        const NEEDED = 5;
        while (run.pages.free() > LEFT)
        {
            run.place(F);
        }
        // All that is left is the first's, more than it goes on to need.
        for (let frame = 0; run.pages.free() > 0; frame++)
        {
            assert.equal(a.space.map(frame * F, F), 'ok');
        }
        for (const one of [a, b])
        {
            for (let frame = 0; frame < NEEDED; frame++)
            {
                assert.equal(one.space.map(frame * F, F), 'ok');
                one.write(frame * F, frame + 1);
            }
        }
        const out = ()=>a.space.figures().pagesOut + b.space.figures().pagesOut;
        const round = ()=>{
            for (const one of [a, b])
            {
                for (let frame = 0; frame < NEEDED; frame++)
                {
                    assert.equal(one.read(frame * F), frame + 1);
                }
            }
        };
        for (let k = 0; k < 10; k++)
        {
            round();
        }
        const settled = out();
        for (let k = 0; k < 40; k++)
        {
            round();
        }
        assert.equal(out(), settled, 'each has its own by then');
    }
    finally
    {
        run.close();
    }
});

test('a space that goes round for pages it has not says so: frames put out and straight back, and'
    + ' the most of them in a second', async()=>{
    const { run, spaces: [b] } = await runOf([true]);
    try
    {
        while (run.pages.free() > 5)
        {
            run.place(F);
        }
        for (let frame = 0; frame < 8; frame++)
        {
            assert.equal(b.space.map(frame * F, F), 'ok');
        }
        const before = b.space.figures();
        for (let k = 0; k < 20; k++)
        {
            for (let frame = 0; frame < 8; frame++)
            {
                b.read(frame * F);
            }
        }
        const { cameStraightBack, cameBackMost, pagesIn } = b.space.figures();
        assert.ok(cameStraightBack - before.cameStraightBack > 100, `${cameStraightBack}`);
        assert.ok(cameStraightBack <= pagesIn);
        assert.ok(cameBackMost > 50 && cameBackMost <= cameStraightBack, `${cameBackMost}`);
    }
    finally
    {
        run.close();
    }
});

test('a space opened by its place alone is the space its host opened: the same frames, its names'
    + ' and its parts read from its head; a place no space holds is refused', async()=>{
    const { run, spaces: [a] } = await runOf([true]);
    try
    {
        assert.equal(a.space.map(0, 2 * F), 'ok');
        a.write(3, 44);
        let framer = -1;
        for (let page = run.pages.first; page < run.pages.first + run.pages.count && framer < 0;
            page++)
        {
            framer = run.pages.framer(page);
        }
        assert.ok(framer >= 0, 'a frame\'s page names its space');
        const byPlace = openFrames({ pages: run.pages, space: framer, pageFile: null });
        assert.equal(byPlace.figures().resident, 2);
        assert.equal(byPlace.entryBytes, a.space.entryBytes);
        byPlace.close();
        assert.equal(byPlace.figures().mapped, a.space.figures().mapped, 'the same counters');
        assert.throws(()=>openFrames({ pages: run.pages, space: framer + 1 }),
            /no space at place/);
    }
    finally
    {
        run.close();
    }
});

test('a run of 4 is made of a sleeping space\'s frames by the thread that asks: placed at once,'
    + ' the sleeper never called', async()=>{
    const { run, spaces: [, a] } = await runOf([true, true]);
    try
    {
        fill(run, a);
        const { answer, ms } = timed(()=>run.place(200 * KIB));
        assert.ok(answer > 0, 'placed');
        assert.ok(ms < 500, `at once, not after a wait: ${ms} ms`);
        assert.ok(a.space.figures().pagesOut >= 4,
            `A's frames put out: ${a.space.figures().pagesOut}`);
        assert.equal(run.pages.run(), null, 'the run let go of');
    }
    finally
    {
        run.close();
    }
});

test('a thread with no page file short of pages others\' frames hold: failed at once, the cause'
    + ' counted, nothing asked of a space that may sleep', async()=>{
    const { run, spaces: [a, b] } = await runOf([true, false]);
    try
    {
        fill(run, a);
        const { answer, ms } = timed(()=>b.space.map(0, F));
        assert.equal(answer, 'failed');
        assert.ok(ms < 500, `at once: ${ms} ms`);
        assert.equal(b.space.figures().noPageFile, 1, 'said: no page file here');
        assert.equal(run.pages.demand(), 0, 'nothing asked');
        assert.equal(a.space.figures().pagesOut, 0);
    }
    finally
    {
        run.close();
    }
});

test('every frame of every space pinned: a map past the RAM fails at once, and a run is refused'
    + ' as pinned once none was let go of in a second', async()=>{
    const { run, spaces: [b, a] } = await runOf([true, true]);
    try
    {
        const mapped = fill(run, a);
        assert.equal(a.space.pin(0, mapped * F), 'ok');
        const { answer, ms } = timed(()=>b.space.map(0, F));
        assert.equal(answer, 'failed');
        assert.ok(ms < 500, `at once: ${ms} ms`);
        assert.equal(b.space.figures().refused, 1);
        assert.equal(run.pages.demand(), 0, 'nothing asked');
        const started = performance.now();
        assert.throws(()=>run.place(200 * KIB), (/** @type {any} */ e)=>e instanceof RoomRefused
            && e.why === 'pinned', 'every run crosses a frame pinned there');
        const waited = performance.now() - started;
        assert.ok(waited > 950 && waited < 1500, `${waited} ms`);
        a.space.release(0, mapped * F);
    }
    finally
    {
        run.close();
    }
});

test('the keeper\'s cold bodies give pages to a space\'s want: at its sweep, whole segments let go'
    + ' of, the space maps, and every body reads back from the disk', async()=>{
    const { run, keeper, spaces: [a] } = await runOf([true]);
    try
    {
        const reader = run.reader(keeper.calls);
        // Bodies of a segment each (past a quarter of 64 KiB), a page of the RAM each.
        const bodies = 24;
        for (let n = 0; n < bodies; n++)
        {
            assert.equal(reader.put(`body/${n}`, bodyOf(60 * KIB, n + 1)), true);
        }
        const mapped = fill(run, a);
        assert.equal(a.space.pin(0, mapped * F), 'ok');
        // A sweep says what the keeper may give: its segments' pages.
        keeper.sweep();
        assert.ok(run.pages.spare() >= bodies, `the keeper's spare: ${run.pages.spare()}`);
        // Nothing of any space can go: the space wants of the keeper, not refused.
        assert.equal(a.space.map(mapped * F, F), 'later');
        assert.ok(run.pages.demand() > 0, 'wanted');
        keeper.sweep();
        assert.ok(keeper.figures().gaveForDemand >= 1,
            `the keeper gave: ${keeper.figures().gaveForDemand}`);
        assert.equal(run.pages.demand(), 0, 'the want met');
        assert.equal(a.space.map(mapped * F, F), 'ok', 'mapped on what the keeper gave');
        a.space.release(0, mapped * F);
        const cooled = keeper.figures().cooled;
        assert.ok(cooled >= 1, `bodies cooled to the disk for it: ${cooled}`);
        for (let n = 0; n < bodies; n++)
        {
            const got = reader.with(`body/${n}`, bytes=>bytes.slice(), { wait: true });
            assert.ok(got !== undefined && Buffer.compare(got, bodyOf(60 * KIB, n + 1)) === 0,
                `body ${n} read back whole`);
        }
    }
    finally
    {
        run.close();
    }
});
