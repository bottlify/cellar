/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An urgent reserve where the run's RAM is wholly held by a space of frames
 * whose page file is the same keeper: the memory refuses the keeper a segment
 * ('held'), and the reserve asks the spaces for the pages through the one way
 * a taker that is no space asks them (`pages.withRoom`), waiting outside the
 * keeper. The space gives at its slow path, putting its coldest frames out
 * through this keeper - here served by the wait's hook on the keeper's own
 * thread. Where nothing serves it, or no frame is cold, the reserve ends in a
 * bounded time with a `NoRoom` that names what it asked; it never hangs. The
 * keeper's index grows ahead of the page file's names, so a put-out under the RAM
 * full of frames finds room for a name new to it, its growth past that asked of the
 * space as a run. A run of pages, which pages given apart do not make, is asked of
 * the space as a run: it puts out the frames in the run it chooses, or the run is
 * refused at once, saying why.
 */

import { replacing, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { createMemory } from './memory.js';
import { framesBytes, openFrames } from './frames.js';
import { openQuiet, quietBytes } from './quiet.js';
import { memoryDisk } from './disk.fixture.js';
import { NULL_FRAME, closeTable, keeperFile } from './frames-space.fixture.js';
import { NoRoom } from './reader.js';
import { createDoorbell, openDoorbell, serveWhileWaiting } from './bell.js';
import { bodyOf } from './cache.fixture.js';
import { reserveFlags } from './shared.js';
import { placeOf } from './frame-table.js';
import { RoomRefused, openPages } from './pages.js';

const KIB = 1024;
const MIB = 1024 * KIB;
const URGENT = { urgent: true };
const FRAMES = 1024;

/**
 * A run whose keeper is also the page file of a space of frames over the run's
 * pages, mapped until no page of the RAM is free; a reader of that keeper on this,
 * the keeper's, thread, which put `names` small bodies first. Not `withFile`, the space
 * is given no page file on this thread: nothing here can put a frame out.
 */
const fullOfFrames = async(names = 0, withFile = true, segmentBytes = 64 * KIB)=>{
    // Small ranges of 256 KiB: a place past 64 KiB is a run of the RAM's pages.
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 4,
        small: 256 * KIB });
    const keeper = await run.openKeeper({ segmentBytes, disk: memoryDisk() });
    await keeper.ready();
    const reader = run.reader({ ownThread: true, reserve: keeper.reserve,
        raise: (/** @type {string} */ name)=>keeper.raise(name), raiseLater: ()=>{},
        drop: (/** @type {string} */ name)=>{
            keeper.drop(name);
        } });
    for (let n = 0; n < names; n++)
    {
        assert.equal(reader.put(`name/${n}`, bodyOf(16, 1)), true);
    }
    assert.equal(run.place(65536), NULL_FRAME);
    const { space, table } = spaceIn(run, withFile ? keeper : null);
    let frames = 0;
    while (run.pages.free() > 0)
    {
        assert.equal(space.map(frames++ * 65536, 65536), 'ok');
    }
    return { run, keeper, reader, space, frames, table };
};

/**
 * A space of `FRAMES` frames over `run`'s pages, its page file `keeper`, its names
 * under `prefix`: a process's. The null frame the run's first place, as `closeTable`
 * has it, one for every space.
 *
 * @param {any} run @param {import('./keeper.js').Keeper | null} keeper @param {string} [prefix]
 */
const spaceIn = (run, keeper, prefix)=>{
    const nullFrame = NULL_FRAME;
    const tableAt = run.place(FRAMES * 4);
    const table = new Uint32Array(run.memory.buffer, tableAt, FRAMES);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
        identity: run.identity });
    const space = openFrames({ memory: run.memory, table, ...prefix === undefined ? {}
        : { prefix }, at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
    nullFrame, pages: run.pages, quiet, pageFile: keeper === null ? null : keeperFile(keeper) });
    return { space, table, quiet };
};

/**
 * `work`'s `NoRoom`, and the ms it took.
 *
 * @param {() => unknown} work
 * @returns {{ error: NoRoom, ms: number }}
 */
const refused = work=>{
    const started = performance.now();
    try
    {
        work();
    }
    catch (e){
        assert.ok(e instanceof NoRoom, String(e));
        return { error: e, ms: performance.now() - started };
    }
    assert.fail('granted');
};

test('the RAM held by a space\'s cold frames: an urgent reserve is granted by the asking thread'
    + ' itself putting them out through the keeper, its own page file', async()=>{
    const { run, reader, space } = await fullOfFrames();
    try
    {
        assert.equal(run.pages.free(), 0);
        assert.equal(reader.reserve('plain', 60 * KIB, 0), null,
            'not urgent: refused at once, as before');
        assert.equal(space.figures().pagesOut, 0);
        // No hook serves the space while the reserve waits: the asker puts out the frames.
        const body = bodyOf(60 * KIB, 7);
        assert.equal(reader.put('urgent', body, 0, URGENT), true);
        assert.deepEqual(reader.with('urgent', got=>got.slice()), body);
        const figures = space.figures();
        assert.equal(figures.gaveForDemand, 0, 'the space never answered at a slow path');
        assert.ok(figures.othersPutOut >= 1, `put out by the asker: ${figures.othersPutOut}`);
        assert.ok(figures.pagesOut >= 1, `put out through the keeper: ${figures.pagesOut}`);
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0],
            'no demand left');
    }
    finally
    {
        run.close();
    }
});

test('the RAM held by a space\'s cold frames, the keeper\'s segments of 16 MiB: an urgent hold and'
    + ' an urgent put of many pages are granted, the room lists and the segment asked of the'
    + ' spaces as one run', async()=>{
    const { run, reader, space } = await fullOfFrames(0, true, 16 * MIB);
    try
    {
        assert.equal(run.pages.free(), 0);
        for (const [name, length] of /** @type {[string, number][]} */ ([['held', MIB],
            ['put', 200 * KIB], ['small', 4096]]))
        {
            const started = performance.now();
            if (name === 'put')
            {
                assert.equal(reader.put(name, bodyOf(length, 5), 0, URGENT), true);
            }
            else
            {
                assert.equal(reader.hold(name, length, URGENT)?.length, length, name);
            }
            // A run another asked (the index's growth ahead) holds the one slot for its
            // bound at most: one wait for it, never a refusal.
            const ms = performance.now() - started;
            assert.ok(ms < 1500, `${name}: ${ms} ms`);
        }
        assert.ok(space.figures().pagesOut >= 1);
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
    }
    finally
    {
        run.close();
    }
});

test('the RAM held by a space\'s cold frames: urgent holds past the 2 MiB a segment\'s first lists'
    + ' cover are granted one after another, each run asked with the lists it needs', async()=>{
    for (const [length, holds] of [[2 * MIB + 1, 2], [2.2 * MIB, 2], [4 * MIB, 1]])
    {
        const { run, reader } = await fullOfFrames(0, true, 16 * MIB);
        try
        {
            for (let n = 0; n < holds; n++)
            {
                const started = performance.now();
                assert.equal(reader.hold(`held/${n}`, Math.floor(length), URGENT)?.length,
                    Math.floor(length));
                const ms = performance.now() - started;
                assert.ok(ms < 900, `${length} bytes, hold ${n}: ${ms} ms`);
            }
            assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
        }
        finally
        {
            run.close();
        }
    }
});

test('a run not had in its caller\'s time is refused with who holds the pages', async()=>{
    const { run } = await fullOfFrames();
    try
    {
        // Its take finds no use for a run made, as one that needs a range more beside it.
        assert.throws(()=>run.pages.withRoom(8, ()=>null, ()=>'none', undefined, undefined,
            performance.now() + 100),
        /not had in its caller's time .* of 127 pages \d+ free, .*\d+ the frames'/);
    }
    finally
    {
        run.close();
    }
});

test('the RAM held by a space whose put-outs nobody serves, or whose frames are all pinned: an'
    + ' urgent reserve ends bounded, NoRoom naming the pages it asked of the spaces', async()=>{
    const unservedRun = await fullOfFrames(0, false);
    try
    {
        // No thread of the run opened frames with a page file, and every frame must be
        // written: nobody can give, said at once.
        const { run, reader } = unservedRun;
        const unserved = refused(()=>reader.reserve('a', 60 * KIB, 0, URGENT));
        assert.equal(unserved.error.reason, 'nothing');
        assert.match(unserved.error.message, /the memory refused the keeper \d+ pages;/);
        assert.match(unserved.error.message,
            /every frame that could be put out must be written, and the run has no page file/);
        assert.ok(unserved.ms < 300, `at once: ${unserved.ms} ms`);
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
    }
    finally
    {
        unservedRun.run.close();
    }
    const { run, reader, space, frames } = await fullOfFrames();
    try
    {
        // The asker puts frames out itself, but none can go: every one pinned.
        assert.equal(space.pin(0, frames * 65536), 'ok');
        const pinned = refused(()=>reader.reserve('b', 60 * KIB, 0, URGENT));
        assert.equal(pinned.error.reason, 'nothing');
        assert.match(pinned.error.message, /no frame of any space can go \(pinned/);
        assert.ok(pinned.ms > 950 && pinned.ms < 1500, `${pinned.ms} ms`);
        assert.equal(space.figures().pagesOut, 0, 'nothing put out');
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
        // By its caller's time where that is shorter, the reason said all the same.
        const began = performance.now();
        assert.throws(()=>run.pages.withRoom(1, ()=>null, ()=>'none', undefined, undefined,
            began + 200), /no frame of any space can go \(pinned/);
        const ms = performance.now() - began;
        assert.ok(ms >= 195 && ms < 400, `${ms} ms`);
        space.release(0, frames * 65536);
    }
    finally
    {
        run.close();
    }
});

test('the RAM wholly in frames: a page put out under a name new to the index, past its records\''
    + ' first chunk and its names\' first room, is put out - the index grew ahead of it', async()=>{
    // A chunk holds 4096 records, and the names' first room 32 Ki units.
    const { run, keeper } = await fullOfFrames(3500);
    try
    {
        assert.equal(run.pages.free(), 0);
        const page = new Uint8Array(run.memory.buffer, 0, 4096);
        for (let n = 0; n < 1000; n++)
        {
            assert.equal(keeper.evict(`page/out/with/a/longer/name/${n}`, page), true,
                `put out ${n}: the index had room for its record and its name`);
        }
        assert.equal(run.pages.free(), 0, 'nothing given back meanwhile: the room was there');
    }
    finally
    {
        run.close();
    }
});

/**
 * `fullOfFrames`'s run with its pages laid out as a consumer met them: every frame
 * pinned but those `loose` names, then those `freed` names unmapped - by their
 * page's place among the frames' pages, lowest first. What the frames' pages are,
 * lowest first, and the frame at each.
 *
 * @param {number[]} freed @param {number[]} loose
 */
const scattered = async(freed, loose)=>{
    const made = await fullOfFrames();
    const { space, frames, table } = made;
    /** @type {number[]} */
    const byPage = [];
    for (let frame = 0; frame < frames; frame++)
    {
        byPage.push(frame);
    }
    const placeOfFrame = (/** @type {number} */ frame)=>placeOf(table, frame * 65536);
    byPage.sort((a, b)=>placeOfFrame(a) - placeOfFrame(b));
    const places = byPage.map(placeOfFrame);
    assert.equal(space.pin(0, frames * 65536), 'ok');
    for (const at of loose)
    {
        space.release(byPage[at] * 65536, 65536);
    }
    for (const at of freed)
    {
        space.release(byPage[at] * 65536, 65536);
        assert.equal(space.unmap(byPage[at] * 65536, 65536), true);
    }
    space.settle();
    return { ...made, byPage, places, placeOfFrame };
};

test('a run of pages the RAM has only scattered: a place of 200 KiB with pages 34, 44, 45 and 46'
    + ' free has the frames give back the page that makes a run, not their coldest', async()=>{
    // 47 makes a run with 44 to 46; 5, 10, 20 and 30 come first round the clock.
    const { run, space, byPage, places, placeOfFrame } = await scattered([34, 44, 45, 46],
        [5, 10, 20, 30, 47]);
    let unserve = ()=>{};
    try
    {
        assert.equal(run.pages.free(), 4);
        unserve = serveWhileWaiting(()=>space.settle());
        assert.equal(run.place(200 * KIB), places[44], 'placed in the run the frames made');
        const { pagesOut, movedAside } = /** @type {any} */ (space.figures());
        assert.deepEqual([pagesOut, movedAside], [0, 1], 'one frame moved: the one in the run');
        for (const loose of [5, 10, 20, 30])
        {
            assert.ok(placeOfFrame(byPage[loose]) >= 0, `the frame at ${loose} stays`);
        }
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
    }
    finally
    {
        unserve();
        run.close();
    }
});

test('a keeper opened before its frames fill the RAM names every page they put out past its'
    + ' index\'s first table and names\' room: the index\'s growth is asked of the frames',
async()=>{
    // 48 MiB hot, a page file of 96: up to 1536 frames out under names of 26 units, past
    // the table's first 1024 slots and the names' first 32 Ki units, with no page free.
    const run = await createMemory({ memory: { hot: 48 * MIB, limit: 144 * MIB }, threads: 4 });
    try
    {
        const keeper = await run.openKeeper({ segmentBytes: 64 * KIB, disk: memoryDisk() });
        await keeper.ready();
        const frames = 2200;
        const nullFrame = run.place(65536);
        const table = new Uint32Array(run.memory.buffer, run.place(frames * 4), frames);
        closeTable(table);
        const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
            slots: 8,
            identity: run.identity });
        const space = openFrames({ memory: run.memory, table, prefix: 'process/1234/frames/',
            at: run.place(framesBytes({ count: frames, pageCount: run.pages.count })), nullFrame,
            pages: run.pages,
            quiet, pageFile: keeperFile(keeper) });
        for (let frame = 0; frame < frames; frame++)
        {
            assert.equal(space.map(frame * 65536, 65536), 'ok', `frame ${frame} mapped, with`
                + ` ${space.figures().pagesOut} out`);
        }
        const figures = space.figures();
        assert.equal(figures.evictFailed, 0);
        assert.ok(figures.pagesOut > 1100, `put out past the first table: ${figures.pagesOut}`);
        assert.equal(keeper.figures().names, figures.pagesOut);
    }
    finally
    {
        run.close();
    }
});

test('the index\'s growth the frames cannot make, every frame pinned: put-outs go on in its margin,'
    + ' and the one past it is refused, the keeper saying why', async()=>{
    const { run, keeper, space, frames } = await fullOfFrames();
    try
    {
        assert.equal(space.pin(0, frames * 65536), 'ok');
        const page = new Uint8Array(run.memory.buffer, 0, 4096);
        let out = 0;
        // The table's 1024 first slots: grown from 512 names on, refused at 1024.
        while (keeper.evict(`page/${out}`, page))
        {
            out++;
            space.settle();
        }
        assert.equal(out, 1023, 'the margin served');
        assert.match(String(keeper.figures().indexRefused), new RegExp('^the memory refused the'
            + ' index \\d+ bytes; every run of 1 page among the pages free and the spaces\''
            + ' frames crosses a frame pinned there$'));
        assert.equal(run.pages.run(), null, 'the ask refused let go of');
        space.release(0, frames * 65536);
    }
    finally
    {
        run.close();
    }
});

/**
 * `work`'s `RoomRefused`, and the ms it took.
 *
 * @param {() => unknown} work
 * @returns {{ error: RoomRefused, ms: number }}
 */
const roomRefused = work=>{
    const started = performance.now();
    try
    {
        work();
    }
    catch (e){
        assert.ok(e instanceof RoomRefused, String(e));
        return { error: e, ms: performance.now() - started };
    }
    assert.fail('placed');
};

test('a run the frames cannot make is refused, saying why: a page that cannot leave between, or'
    + ' fewer pages than it in all, at once;'
    + ' pinned in the way, once no pin ended in a second', async()=>{
    const { run, space, frames } = await scattered([34, 44, 45, 46], []);
    let unserve = ()=>{};
    try
    {
        unserve = serveWhileWaiting(()=>space.settle());
        // Every frame pinned: each run of 4 crosses one.
        const pinned = roomRefused(()=>run.place(200 * KIB));
        assert.equal(pinned.error.why, 'pinned');
        assert.match(pinned.error.message, new RegExp('every run of 4 pages among the pages free'
            + ' and the spaces\' frames crosses a frame pinned there\\. Of \\d+ pages '));
        assert.ok(pinned.ms > 950 && pinned.ms < 1500, `a pin may end: ${pinned.ms} ms`);
        // More than the free pages and the frames' together.
        const short = roomRefused(()=>run.place(16 * MIB));
        assert.equal(short.error.why, 'short');
        assert.match(short.error.message, new RegExp('4 pages free, \\d+ in the spaces\''
            + ' frames and \\d+ the keeper may give, fewer than the run of 256$'));
        assert.ok(short.ms < 500, `at once: ${short.ms} ms`);
        // Free to leave, but a place of the memory's own lies in the frames' pages: no run of
        // 80 lies among them.
        space.release(0, frames * 65536);
        const split = run.place(128 * KIB);
        const apart = roomRefused(()=>run.place(80 * 64 * KIB));
        assert.equal(apart.error.why, 'apart');
        assert.match(apart.error.message, /crosses a page that cannot leave/);
        // How they lie, counted here from the outside.
        const kinds = Array.from({ length: run.pages.count }, (_, k)=>{
            const page = run.pages.first + k;
            return !run.pages.taken(page) ? 'free' : run.pages.framed(page) ? 'frame' : 'other';
        });
        const stretches = kinds.join(' ').split(/other(?: other)*/);
        const longest = Math.max(...stretches.map(one=>one.split(' ').filter(Boolean).length));
        const of = (/** @type {string} */ kind)=>kinds.filter(one=>one === kind).length;
        assert.ok(longest < 80);
        assert.ok(apart.error.message.endsWith(`. Of ${kinds.length} pages ${of('free')} free, ${
            of('frame')} the frames' and ${of('other')} others' in ${stretches.length - 1}`
            + ` stretches, the longest without others' ${longest}`), apart.error.message);
        assert.ok(apart.ms < 500, `at once: ${apart.ms} ms`);
        assert.equal(space.figures().pagesOut, 0, 'no frame put out for a run refused');
        run.give(split);
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
        assert.equal(run.pages.run(), null, 'no run left asked');
    }
    finally
    {
        unserve();
        run.close();
    }
});

/**
 * A run whose RAM is held by two spaces, a process each, their frames interleaved
 * page by page: each frame mapped in turn, one of each, until no page is free. The
 * frames of both by their page, lowest first, each as its space and its address.
 */
const twoSpaces = async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 4,
        small: 256 * KIB });
    const keeper = await run.openKeeper({ segmentBytes: 64 * KIB, disk: memoryDisk() });
    await keeper.ready();
    assert.equal(run.place(65536), NULL_FRAME);
    const made = [spaceIn(run, keeper, 'a/'), spaceIn(run, keeper, 'b/')];
    /** @type {{ space: number, at: number, place: number }[]} */
    const byPage = [];
    // Each space's first map takes its state page too: the last free page may be no
    // frame's, left free.
    for (let frame = 0; run.pages.free() > 1; frame++)
    {
        for (let k = 0; k < 2 && run.pages.free() > 1; k++)
        {
            assert.equal(made[k].space.map(frame * 65536, 65536), 'ok');
            byPage.push({ space: k, at: frame * 65536,
                place: placeOf(made[k].table, frame * 65536) });
        }
    }
    byPage.sort((x, y)=>x.place - y.place);
    for (let n = 1; n < byPage.length; n++)
    {
        assert.notEqual(byPage[n].space, byPage[n - 1].space, 'interleaved page by page');
    }
    const spaces = made.map(one=>one.space);
    const unserve = serveWhileWaiting(()=>{
        spaces[0].settle();
        spaces[1].settle();
    });
    return { run, spaces, byPage, quiets: made.map(one=>one.quiet), unserve };
};

test('two spaces\' frames interleaved page by page: a run of 4 is made of both, the asking thread'
    + ' clearing the frames of each out of the run chosen', async()=>{
    const { run, spaces, byPage, unserve } = await twoSpaces();
    try
    {
        // Two pages free apart: no run of 4 but of the frames of both.
        for (const n of [20, 40])
        {
            assert.equal(spaces[byPage[n].space].unmap(byPage[n].at, 65536), true);
        }
        spaces[0].settle();
        spaces[1].settle();
        const at = run.place(200 * KIB);
        assert.ok(at > 0, 'placed');
        // Each space's own count: a frame of B put out by A's thread is B's put-out. Out of the
        // way once as many pages are free as the run is long, one is moved and not written.
        const out = spaces.map(one=>one.figures().pagesOut
            + /** @type {any} */ (one.figures()).movedAside);
        assert.ok(out[0] >= 1 && out[1] >= 1, `frames of both out of the way: ${out}`);
        assert.ok(out[0] + out[1] <= 4, `no more than the run holds: ${out}`);
        assert.equal(run.pages.run(), null);
    }
    finally
    {
        unserve();
        run.close();
    }
});

test('two spaces interleaved, one\'s frames all pinned: every run of 4 crosses one, and the run'
    + ' is refused as pinned after a second, though the other cannot see those pins', async()=>{
    const { run, spaces, byPage, unserve } = await twoSpaces();
    try
    {
        const theirs = byPage.filter(frame=>frame.space === 1);
        for (const frame of theirs)
        {
            assert.equal(spaces[1].pin(frame.at, 65536), 'ok');
        }
        const n = byPage.findIndex(frame=>frame.space === 0);
        assert.equal(spaces[0].unmap(byPage[n].at, 65536), true);
        spaces[0].settle();
        const pinned = roomRefused(()=>run.place(200 * KIB));
        assert.equal(pinned.error.why, 'pinned', pinned.error.message);
        assert.ok(pinned.ms > 950 && pinned.ms < 1500, `${pinned.ms} ms`);
        assert.equal(spaces[0].figures().pagesOut, 0, 'nothing put out for a run refused');
        assert.equal(run.pages.run(), null);
        for (const frame of theirs)
        {
            spaces[1].release(frame.at, 65536);
        }
    }
    finally
    {
        unserve();
        run.close();
    }
});

test('a run asked and never taken holds the account no longer than its bound: let go of, a run'
    + ' asked after it is made, not timed out waiting for it', async()=>{
    const { run, space } = await scattered([34, 44, 45, 46], [5, 10, 20, 30, 47]);
    let unserve = ()=>{};
    try
    {
        unserve = serveWhileWaiting(()=>space.settle());
        // Asked as the index asks, not waited for, and never taken: the space makes it.
        assert.ok(run.pages.askRun(1) !== 0);
        space.settle();
        await new Promise(resolve=>{
            setTimeout(resolve, 1100);
        });
        const started = performance.now();
        assert.equal(run.place(200 * KIB) > 0, true, 'placed');
        assert.ok(performance.now() - started < 500, 'not after a wait of its own');
        assert.equal(run.pages.run(), null);
    }
    finally
    {
        unserve();
        run.close();
    }
});

test('a space whose page file holds nothing - a keeper with no disk - answers a map past the RAM'
    + ' failed, counted as the page file\'s refusal, never later for ever', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 4,
        small: 256 * KIB });
    try
    {
        const keeper = await run.openKeeper({ segmentBytes: 64 * KIB });
        assert.equal(run.place(65536), NULL_FRAME);
        const { space } = spaceIn(run, keeper);
        let frame = 0;
        while (run.pages.free() > 0)
        {
            assert.equal(space.map(frame++ * 65536, 65536), 'ok');
        }
        /** @type {string[]} */
        const answers = [];
        for (let k = 0; k < 3; k++)
        {
            answers.push(space.map(frame * 65536, 65536));
        }
        assert.deepEqual(answers, ['failed', 'failed', 'failed']);
        const figures = space.figures();
        assert.ok(figures.putOutRefused >= 1, `the page file's refusal: ${figures.putOutRefused}`);
        assert.equal(figures.later, 0, 'never later');
    }
    finally
    {
        run.close();
    }
});

test('a space\'s want of others\' pages ends with its wait: none given in its time, waitRoom'
    + ' answers false and the want is taken off the demand, none left behind', async()=>{
    const { run, spaces, byPage, quiets, unserve } = await twoSpaces();
    unserve();
    try
    {
        // B's frames all pinned: nothing of its own to put out, so it puts out A's, whose
        // thread is inside its section: those put-outs wait for quiet, and B wants the pages.
        const theirs = byPage.filter(frame=>frame.space === 1);
        for (const frame of theirs)
        {
            assert.equal(spaces[1].pin(frame.at, 65536), 'ok');
        }
        quiets[0].enter(quiets[0].join());
        let answer = 'ok';
        for (let frame = FRAMES / 2; answer === 'ok'; frame++)
        {
            answer = spaces[1].map(frame * 65536, 65536);
            if (answer === 'ok')
            {
                assert.equal(spaces[1].pin(frame * 65536, 65536), 'ok');
                theirs.push({ space: 1, at: frame * 65536, place: -1 });
            }
        }
        assert.equal(answer, 'later');
        assert.ok(run.pages.demand() > 0, 'wanted of A');
        // A's thread never leaves its section: nothing comes.
        assert.equal(spaces[1].waitRoom(30), false);
        quiets[0].leave(run.identity.place - 1);
        assert.equal(run.pages.demand(), 0, 'the want withdrawn');
        assert.ok(spaces[1].figures().wantsWithdrawn >= 1);
        for (const frame of theirs)
        {
            spaces[1].release(frame.at, 65536);
        }
    }
    finally
    {
        run.close();
    }
});

test('a frame put out, then the RAM filled with bodies that can leave and frames, the index'
    + ' unable to grow: the frame faulted back comes back, never a final refusal', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 4,
        small: 256 * KIB });
    const keeper = await run.openKeeper({ segmentBytes: 64 * KIB, disk: memoryDisk() });
    await keeper.ready();
    const reader = run.reader({ ownThread: true, reserve: keeper.reserve,
        raise: (/** @type {string} */ name)=>keeper.raise(name), raiseLater: ()=>{},
        drop: (/** @type {string} */ name)=>{
            keeper.drop(name);
        } });
    try
    {
        assert.equal(run.place(65536), NULL_FRAME);
        const { space } = spaceIn(run, keeper);
        for (let f = 0; f < 8; f++)
        {
            assert.equal(space.map(f * 65536, 65536), 'ok');
        }
        space.evictNow(3 * 65536, 65536);
        space.settle();
        assert.equal(space.figures().pagesOut, 1);
        // Hot bodies, written to the disk on the way, until the RAM has no page free;
        // then frames, put out among them, until none maps.
        let bodies = 0;
        while (reader.put(`b/${bodies}`, bodyOf(60 * KIB, bodies & 0xff)))
        {
            bodies++;
        }
        assert.ok(bodies > 50, `${bodies} bodies`);
        for (let f = 8; f < FRAMES && space.map(f * 65536, 65536) === 'ok'; f++)
        {
            // Mapped while the space puts its own frames out for them.
        }
        let answer = space.fault(3);
        for (let sweeps = 0; answer === 'later' && sweeps < 4; sweeps++)
        {
            keeper.sweep();
            answer = space.fault(3);
        }
        assert.equal(answer, 'ok', JSON.stringify(space.figures()));
    }
    finally
    {
        run.close();
    }
});

test('an urgent hold and a place asked inside another wait of the keeper\'s own thread, the frames'
    + ' another thread\'s and pinned: the keeper makes the run at once', async()=>{
    for (const nested of [false, true])
    {
        const run = await createMemory({ memory: { hot: 16 * MIB, limit: 48 * MIB }, threads: 4,
            small: 256 * KIB });
        const keeper = await run.openKeeper({ segmentBytes: 64 * KIB, disk: memoryDisk() });
        await keeper.ready();
        const reader = run.reader({ ownThread: true, reserve: keeper.reserve,
            raise: (/** @type {string} */ name)=>keeper.raise(name), raiseLater: ()=>{},
            drop: (/** @type {string} */ name)=>{
                keeper.drop(name);
            } });
        assert.equal(run.place(65536), NULL_FRAME);
        // The space of another thread: this one has no opening of it on the run's pages.
        const identity = run.identities.join();
        const { at, first, count } = run.pages;
        const { space } = spaceIn({ ...run, identity,
            pages: openPages({ memory: run.memory, at, first, count, identity }),
            place: run.place }, null);
        for (let n = 0; n < 80; n++)
        {
            assert.equal(reader.put(`body/${n}`, bodyOf(60 * KIB, 1)), true);
        }
        let frames = 0;
        while (run.pages.free() > 0)
        {
            assert.equal(space.map(frames++ * 65536, 65536), 'ok');
        }
        assert.equal(space.pin(0, frames * 65536), 'ok');
        /** @type {number[]} */
        const took = [];
        const ask = ()=>{
            for (const work of [()=>reader.hold('held', MIB, URGENT)?.length,
                ()=>run.place(MIB)])
            {
                const started = performance.now();
                assert.ok(work());
                took.push(performance.now() - started);
            }
        };
        if (nested)
        {
            const unserve = serveWhileWaiting(()=>{
                if (took.length === 0)
                {
                    ask();
                }
            });
            const bell = openDoorbell(createDoorbell());
            // A wait of 1 ms may be over before it served, on a loaded machine.
            for (let n = 0; n < 1000 && took.length === 0; n++)
            {
                bell.wait(bell.seen(), 1);
            }
            unserve();
        }
        else
        {
            ask();
        }
        assert.equal(took.length, 2);
        assert.ok(took.every(ms=>ms < 500), `nested ${nested}: ${took.map(Math.round)} ms`);
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
        space.release(0, frames * 65536);
        run.close();
    }
});

test('a run asked of a keeper none of whose bodies can leave, only copies with no disk: it says it'
    + ' may give nothing, and again what it may once one can', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4, small: 256 * KIB });
    const keeper = await run.openKeeper({ segmentBytes: 64 * KIB });
    const reader = run.reader({ ownThread: true, reserve: keeper.reserve,
        raise: (/** @type {string} */ name)=>keeper.raise(name), raiseLater: ()=>{},
        drop: (/** @type {string} */ name)=>{
            keeper.drop(name);
        } });
    let bodies = 0;
    while (run.pages.free() > 4)
    {
        assert.equal(reader.put(`copy/${bodies++}`, bodyOf(60 * KIB, 1),
            reserveFlags({ disk: 'run', onlyCopy: true })), true);
    }
    assert.ok(run.pages.spare() > 0);
    const started = performance.now();
    assert.throws(()=>run.place(MIB), RoomRefused);
    assert.ok(performance.now() - started < 500, 'refused at once');
    assert.equal(run.pages.spare(), 0, 'none of it can leave');
    keeper.drop('copy/0');
    assert.equal(reader.put('free', bodyOf(20 * KIB, 1)), true);
    assert.ok(run.pages.spare() > 0, 'what it holds changed');
    run.close();
});

test('a body of some pages that needs a segment more, the RAM all cold frames: the run made for it is'
    + ' its own, its lists\' page with it where none has room', async()=>{
    for (const lists of ['none yet', 'of another segment'])
    {
        const { run, reader, space } = await fullOfFrames(lists === 'none yet' ? 0 : 1, true,
            16 * MIB);
        /** The runs asked of the spaces, by how long. @type {number[]} */
        const runs = [];
        const { askRun } = run.pages;
        // Held memory has segments of its own: none is there to grow.
        const body = replacing(run.pages, 'askRun', (/** @type {number} */ length)=>{
            runs.push(length);
            return askRun(length);
        }, ()=>reader.hold('run', 4 * 65536, { urgent: true }));
        const said = `${lists}: runs of ${runs} asked, ${space.figures().pagesOut} pages out`;
        assert.equal(body?.length, 4 * 65536, said);
        assert.equal(runs.at(-1), lists === 'none yet' ? 5 : 4, said);
        assert.ok(space.figures().pagesOut <= 6, said);
        run.close();
    }
});

test('an urgent reserve that needs a segment of its own, its lists in a page there is, the RAM all'
    + ' cold frames: its page is asked, and a try that rings its own bell does not keep the wait'
    + ' from sleeping', async()=>{
    const { run, reader, space } = await fullOfFrames(1, true, 16 * MIB);
    const stay = reserveFlags({ onlyCopy: true, disk: 'never' });
    for (let n = 0; reader.put(`stay/${n}`, bodyOf(4096, 1), stay); n++)
    {
        // Until the keeper has no room of its own left.
    }
    const pages = run.pages;
    const free = pages.free();
    let looks = 0;
    const coming = pages.coming;
    try
    {
        const started = performance.now();
        const body = replacing(pages, 'coming', (/** @type {any[]} */ ...args)=>{
            looks++;
            return coming.apply(pages, /** @type {any} */ (args));
        }, ()=>reader.reserve('needed', 4096, 0, URGENT));
        assert.equal(body?.length, 4096);
        assert.ok(performance.now() - started < 500, 'not a second waited');
        assert.ok(looks < 100, `${looks} looks`);
        assert.ok(free === 0 && space.figures().pagesOut >= 1, 'a page for it');
        reader.abandon('needed');
    }
    finally
    {
        run.close();
    }
});

test('a run asked by a thread that does not wait for it, as a keeper\'s of its arena, keeps the'
    + ' next run of that thread from no page: it gives way to it', async()=>{
    const { run } = await fullOfFrames();
    // Asked, and its page chosen: left to be found at a later take, as the arena leaves it.
    assert.ok(run.pages.askRun(1) !== 0);
    const started = performance.now();
    const at = run.place(2 * MIB);
    assert.ok(at > 0);
    assert.ok(performance.now() - started < 900, `${performance.now() - started} ms`);
    run.close();
});

test('a page whose every put-out goes to another is refused in a few seconds from its ask, not'
    + ' waited for anew at each', async()=>{
    const { run, space, frames } = await fullOfFrames();
    assert.equal(space.pin(5 * 65536, 2 * 65536), 'ok');
    let asks = 0;
    let stands = '';
    const began = performance.now();
    assert.throws(()=>run.pages.withRoom(1, ()=>{
        assert.ok(performance.now() - began < 20_000, `no refusal in ${asks} asks`);
        // Another thread's faults, which take each page as it comes free.
        if (++asks === 3)
        {
            // Told while it waits still, to any thread that asks.
            stands = run.pages.stands();
        }
        space.settle();
        for (let frame = 0; frame < frames && run.pages.free() > 0; frame++)
        {
            space.fault(frame);
        }
        return null;
    }, ()=>'no page'), e=>{
        assert.ok(e instanceof RoomRefused);
        assert.equal(e.why, 'timed-out', e.message);
        assert.match(e.message, /asked \d+ times; 1 wait: thread \d+ for 1; of \d+ pages/);
        return true;
    });
    assert.match(stands, /^1 wait: thread \d+ for 1; of \d+ pages \d+ free, \d+ on their way back,/);
    assert.match(stands, /\d+ the frames', \d+ the cache's \(\d+ it may give\), \d+ placed, 0 taken/);
    assert.match(stands, /space 0: \d+ frames, 2 pins, \d+ going out, \d+ being written, \d+ waiting/);
    assert.ok(stands.includes(`thread ${run.identity.id} for 1`), stands);
    assert.match(run.pages.stands(), /^0 wait; /);
    const took = performance.now() - began;
    assert.ok(took > 4000 && took < 8000, `${Math.round(took)} ms, ${asks} asks`);
});

test('a taker whose every look another\'s refusal overtakes is refused in a bound from its ask',
    async()=>{
        // Every frame pinned, no page file: nothing can go, and the taker would be refused at once.
        const { run, space, frames } = await fullOfFrames(0, false);
        assert.equal(space.pin(0, frames * 65536), 'ok');
        // The account's count of takers refused (`H_REFUSALS`).
        const refusals = new Int32Array(run.memory.buffer, run.pages.at, 38);
        let asks = 0;
        const began = performance.now();
        assert.throws(()=>run.pages.withRoom(1, ()=>{
            assert.ok(performance.now() - began < 20_000, `no refusal in ${asks} asks`);
            asks++;
            Atomics.add(refusals, 37, 1);
            return null;
        }, ()=>'no page'), RoomRefused);
        assert.ok(asks > 1, 'it looked again');
        const took = performance.now() - began;
        assert.ok(took < 8000, `${Math.round(took)} ms, ${asks} asks`);
    });
