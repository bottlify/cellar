/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A virtual space over one memory: frames mapped to its pages, trimmed and
 * touched, evicted to a keeper and read back on the access that needs them,
 * pinned, viewed in place - each a case a thread meets, one at a time.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { FRAME_CHECK, FRAME_BYTES, FRAME_OUT, FRAME_TRIMMED, placeOf } from './frame-table.js';
import { FIRST_PAGE, STOPPED, closeTable, keeperFile, layoutOf, memoryFor, openSpace, spaceOf,
    whole } from './frames.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { openKeeper } from './keeper.js';
import { openPages, pageArena } from './pages.js';
import { openFrames } from './frames.js';
import { openQuiet } from './quiet.js';
import { identity, tableOf } from './identity.fixture.js';

const F = FRAME_BYTES;

test('frames mapped to zeroed pages, a range one run; read and written through the table',
    async()=>{
        const s = await spaceOf(16, 8);
        assert.equal(s.space.map(2 * F, 3 * F), 'ok');
        assert.equal(s.taken(), 3);
        assert.equal(s.table[2] & 3, 0, 'frame 3 follows: no seam');
        assert.equal(s.table[4] & 3, 2, 'frame 5 is not mapped: a seam');
        assert.equal(placeOf(s.table, 3 * F) - placeOf(s.table, 2 * F), F, 'one run');
        s.write(3 * F + 5, 77);
        assert.equal(s.read(3 * F + 5), 77);
        assert.equal(s.space.map(2 * F, F), 'ok', 'mapped already: nothing more');
        assert.equal(s.taken(), 3);
        assert.throws(()=>s.read(9 * F), /real/);
        assert.equal(s.space.unmap(3 * F, F), true);
        assert.equal(s.taken(), 2, 'no thread inside a section: given back at once');
        assert.equal(s.space.map(3 * F, F), 'ok');
        assert.equal(s.read(3 * F + 5), 0, 'a page given before comes back zeroed');
        assert.deepEqual([s.space.figures().mapped, s.space.figures().freed], [4, 1]);
    });

test('a trim marks frames, an access says one is used; one still trimmed later goes first',
    async()=>{
        const s = await spaceOf(8, 8);
        assert.equal(s.space.map(0, 4 * F), 'ok');
        for (let frame = 0; frame < 4; frame++)
        {
            s.write(frame * F, frame + 1);
        }
        assert.equal(s.space.trim(2), 2);
        assert.equal(s.table[0] & (FRAME_CHECK | FRAME_TRIMMED), FRAME_CHECK | FRAME_TRIMMED);
        assert.equal(s.space.trim(2), 2, 'the next pass goes on where the last stopped');
        assert.equal(s.read(0), 1, 'frame 0 used: a soft fault, no disk');
        assert.equal(s.table[0] & FRAME_CHECK, 0);
        assert.equal(s.space.figures().touched, 1);
        s.space.trim(0);
        // Frames 1 (trimmed first), 2 and 3: the two oldest go.
        assert.equal(s.space.evictCold(2), 2);
        assert.equal(s.table[1] & (FRAME_CHECK | FRAME_OUT), FRAME_CHECK | FRAME_OUT);
        assert.equal(s.table[2] & (FRAME_CHECK | FRAME_OUT), FRAME_CHECK | FRAME_OUT);
        assert.equal(s.table[3] & FRAME_OUT, 0, 'trimmed last: still in memory');
        assert.equal(s.table[0] & FRAME_OUT, 0, 'used: never a candidate');
        assert.equal(s.onDisk(), 2);
        assert.equal(s.taken(), 2);
        assert.equal(s.read(F), 2, 'read back on the access');
        assert.equal(s.read(2 * F), 3);
        assert.equal(s.onDisk(), 0, 'the disk\'s copy dropped once back');
        assert.equal(s.space.figures().pagesIn, 2);
    });

test('a reader after an eviction never reads the frame as live; one that held the delta'
    + ' before keeps its write', async()=>{
    const s = await spaceOf(4, 4);
    const executor = s.quiet.join();
    assert.equal(s.space.map(0, 2 * F), 'ok');
    s.write(F + 10, 1);
    // An executor inside a section loads frame 1's delta and keeps it.
    s.quiet.enter(executor);
    const held = placeOf(s.table, F + 10);
    assert.equal(s.space.evictNow(F, F), 1);
    assert.equal(placeOf(s.table, F + 10), -1, 'a reader after it: the slow path');
    assert.notEqual(s.table[0] & 3, 0, 'a window from frame 0 into it too');
    assert.equal(s.space.figures().pagesOut, 0, 'not written while the delta may be held');
    assert.equal(s.taken(), 2, 'nor its page given back');
    new Uint8Array(s.memory.buffer)[held] = 99;
    s.quiet.leave(executor);
    assert.equal(s.space.settle(), 0);
    assert.equal(s.space.figures().pagesOut, 1);
    assert.equal(s.taken(), 1);
    assert.equal(s.read(F + 10), 99, 'the write made through the old delta kept');
});

test('an access to a frame whose eviction waits for quiet takes it back, nothing written',
    async()=>{
        const s = await spaceOf(4, 4);
        const executor = s.quiet.join();
        assert.equal(s.space.map(0, F), 'ok');
        s.write(3, 42);
        s.quiet.enter(executor);
        s.space.evictNow(0, F);
        assert.equal(s.space.fault(0), 'ok');
        assert.equal(s.read(3), 42);
        s.quiet.leave(executor);
        s.space.settle();
        const figures = s.space.figures();
        assert.deepEqual([figures.cancelled, figures.pagesOut], [1, 0]);
        assert.equal(s.onDisk(), 0);
    });

test('a restore that outlived a free does nothing, its page given back', async()=>{
    /** @type {() => void} */
    let during = ()=>{};
    const s = await spaceOf(4, 4, { wrap: file=>({ ...file,
        restore: (name, view)=>{
            const read = file.restore(name, view);
            during();
            return read;
        } }) });
    assert.equal(s.space.map(0, F), 'ok');
    s.write(0, 5);
    s.space.evictNow(0, F);
    assert.equal(s.onDisk(), 1);
    during = ()=>{
        assert.equal(s.space.unmap(0, F), true);
    };
    assert.equal(s.space.fault(0), 'ok', 'access again: it finds the frame unmapped');
    assert.equal(s.space.fault(0), 'real');
    assert.equal(s.taken(), 0, 'the page read into is given back');
    assert.equal(s.onDisk(), 0, 'the copy dropped by the free');
    assert.equal(s.space.figures().stale, 1);
});

test('an eviction freed while it is written gives its page back and drops what it wrote',
    async()=>{
        /** @type {() => void} */
        let during = ()=>{};
        const s = await spaceOf(4, 4, { wrap: file=>({ ...file,
            evict: (name, view)=>{
                const written = file.evict(name, view);
                during();
                return written;
            } }) });
        assert.equal(s.space.map(0, F), 'ok');
        during = ()=>{
            assert.equal(s.space.unmap(0, F), true);
        };
        s.space.evictNow(0, F);
        assert.equal(s.taken(), 0);
        assert.equal(s.onDisk(), 0);
        assert.equal(s.space.figures().onDisk, 0);
    });

test('a disk that refuses or throws keeps the frame in memory, mapped, its bytes whole',
    async()=>{
        let refuse = /** @type {'no' | 'throw' | null} */ (null);
        const s = await spaceOf(4, 4, { wrap: file=>({ ...file,
            evict: (name, view)=>{
                if (refuse === 'throw')
                {
                    throw new Error('disk gone');
                }
                return refuse === null && file.evict(name, view);
            } }) });
        assert.equal(s.space.map(0, F), 'ok');
        s.write(100, 7);
        for (const way of /** @type {const} */ (['no', 'throw']))
        {
            refuse = way;
            s.space.evictNow(0, F);
            assert.equal(placeOf(s.table, 100) >= 0, true, `mapped again (${way})`);
            assert.equal(s.read(100), 7);
        }
        assert.equal(s.space.figures().evictFailed, 2);
        assert.equal(s.taken(), 1);
    });

test('a pin reads a frame back first, keeps it from trims and evictions, and is let go of by'
    + ' anyone; one left shows', async()=>{
    const s = await spaceOf(4, 4);
    const other = openSpace(s.memory, 4, 4, keeperFile(s.keeper)).space;
    assert.equal(s.space.map(0, 2 * F), 'ok');
    s.write(F + 1, 9);
    s.space.evictNow(F, F);
    assert.equal(s.space.pin(0, 2 * F), 'ok');
    assert.equal(placeOf(s.table, F + 1) >= 0, true, 'pinned: resident');
    assert.equal(s.space.trim(4), 0, 'pinned frames are not trimmed');
    assert.equal(s.space.evictNow(0, 2 * F), 0, 'nor evicted');
    assert.equal(s.space.unmap(0, F), false, 'nor freed');
    assert.equal(s.space.figures().pinsNow, 2);
    assert.equal(other.release(0, 2 * F), true, 'let go of by another opening');
    assert.equal(other.release(0, F), false, 'none left to let go of');
    assert.equal(s.space.figures().badReleases, 1);
    assert.equal(s.space.pin(0, F), 'ok');
    assert.equal(s.space.figures().pinned, 1, 'a pin never let go of is there to see');
    assert.equal(s.space.pin(2 * F, F), 'real', 'not mapped: nothing pinned');
});

test('a view is one piece where the frames lie in a run, pieces where not, never a copy;'
    + ' frames read back land in one run', async()=>{
    const s = await spaceOf(8, 8);
    assert.equal(s.space.map(0, 3 * F), 'ok');
    const one = s.space.view(100, 3 * F - 200);
    assert.ok(Array.isArray(one) && one.length === 1);
    one[0][0] = 31;
    assert.equal(s.read(100), 31, 'the view is the space\'s bytes');
    assert.equal(s.space.release(100, 3 * F - 200), true);
    // Out and back, the three into one run again.
    assert.equal(s.space.evictNow(0, 3 * F), 3);
    assert.equal(s.taken(), 0);
    s.space.map(5 * F, F);
    const back = s.space.view(0, 3 * F);
    assert.ok(Array.isArray(back) && back.length === 1, 'read back into one run');
    assert.equal(back[0][100], 31);
    s.space.release(0, 3 * F);
    // A frame mapped apart: two pieces.
    s.space.unmap(F, F);
    s.space.map(4 * F, F);
    s.space.map(F, F);
    const apart = s.space.view(0, 2 * F);
    assert.ok(Array.isArray(apart));
    assert.deepEqual(apart.map(piece=>piece.length), [F, F]);
    s.space.release(0, 2 * F);
    assert.equal(s.space.view(6 * F, F), 'real');
});

test('a debug view throws once released', async()=>{
    const s = await spaceOf(4, 4, { debug: true });
    s.space.map(0, F);
    const pieces = /** @type {Uint8Array[]} */ (s.space.view(0, 16));
    pieces[0][3] = 4;
    assert.equal(pieces[0][3], 4);
    assert.equal(pieces[0].subarray(3, 4)[0], 4);
    s.space.release(0, 16);
    assert.throws(()=>pieces[0][3], TypeError);
});

test('no page and nothing to evict is failed and counted; room waiting for quiet is later',
    async()=>{
        const s = await spaceOf(4, 2);
        assert.equal(s.space.map(0, 2 * F), 'ok');
        assert.equal(s.space.pin(0, 2 * F), 'ok');
        assert.equal(s.space.map(2 * F, F), 'failed', 'every frame pinned');
        assert.equal(s.space.figures().refused, 1);
        s.space.release(0, 2 * F);
        const executor = s.quiet.join();
        s.quiet.enter(executor);
        assert.equal(s.space.map(2 * F, F), 'later', 'an eviction waits for the executor');
        s.quiet.leave(executor);
        assert.equal(s.space.map(2 * F, F), 'ok');
        assert.equal(s.taken(), 2);
        assert.equal(s.onDisk(), 1, 'the frame that made room is on the disk');
    });

test('the frames and a keeper on the same pages: one account, the pages the figures say',
    async()=>{
        const frames = 8;
        const ram = 64;
        const memory = memoryFor(frames, ram);
        const { pages, table } = openSpace(memory, frames, ram, null);
        const keeper = await openKeeper({ budget: 2 << 20, segmentBytes: 1 << 16,
            disk: memoryDisk(), memory: pageArena(memory, pages) });
        await keeper.ready();
        const { space } = openSpace(memory, frames, ram, keeperFile(keeper));
        closeTable(table);
        assert.equal(space.map(0, 4 * F), 'ok');
        space.evictNow(0, 2 * F);
        space.settle();
        const figures = space.figures();
        const keeperPages = (keeper.figures().segmentBytes + keeper.figures().indexBytes) / F;
        assert.equal(ram - pages.free(), figures.resident + keeperPages);
        assert.equal(keeper.under('frames/').bodies, figures.onDisk);
        assert.equal(memory.buffer.byteLength <= (FIRST_PAGE + ram) * F, true);
    });

test('a page given back by a thread that never settles again is given by the next that does;'
    + ' an eviction it began is written out by another', async()=>{
    const memory = memoryFor(4, 2);
    const a = openSpace(memory, 4, 2, null);
    closeTable(a.table);
    const b = openSpace(memory, 4, 2, null);
    const x = openSpace(memory, 4, 2, null).quiet;
    assert.equal(a.space.map(0, 2 * F), 'ok');
    const slot = x.join();
    x.enter(slot);
    assert.equal(a.space.unmap(0, F), true, 'frame 0 unmapped while a thread is inside');
    x.leave(slot);
    // Thread a is gone (a worker ended) and never settles again.
    const answers = new Set();
    for (let i = 0; i < 1000; i++)
    {
        answers.add(b.space.map(2 * F, F));
    }
    assert.deepEqual([...answers], ['ok'], `b's map answered ${[...answers]}`);
    // An eviction begun by a thread that then ends: written out by another's settle.
    const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 16,
        disk: memoryDisk() });
    await keeper.ready();
    const gone = openSpace(memory, 4, 2, keeperFile(keeper));
    const other = openSpace(memory, 4, 2, keeperFile(keeper));
    x.enter(slot);
    assert.equal(gone.space.evictNow(F, F), 1);
    x.leave(slot);
    assert.equal(other.space.settle(), 0, 'nothing left waiting');
    assert.equal(other.space.figures().onDisk, 1);
    assert.equal(b.space.settle(), 0);
});

test('two debug views of one range: a release revokes the oldest only', async()=>{
    const s = await spaceOf(4, 4, { debug: true });
    assert.equal(s.space.map(0, F), 'ok');
    const first = /** @type {Uint8Array[]} */ (s.space.view(0, 16));
    const second = /** @type {Uint8Array[]} */ (s.space.view(0, 16));
    assert.equal(s.space.release(0, 16), true);
    assert.throws(()=>first[0][0], TypeError, 'the first view, released');
    assert.doesNotThrow(()=>second[0][0], 'the second view is still pinned');
    assert.equal(s.space.release(0, 16), true);
    assert.throws(()=>second[0][0], TypeError);
});

test('the clock, trims and evictions look at the RAM\'s pages, not the space\'s frames; a fault'
    + ' under pressure looks at a few', async()=>{
    const frames = 2048;
    const ram = 16;
    const s = await spaceOf(frames, ram);
    const looked = ()=>s.space.figures().looked;
    for (let k = 0; k < ram; k++)
    {
        assert.equal(s.space.map(k * 128 * F, F), 'ok');
    }
    let before = looked();
    assert.equal(s.space.trim(64), ram, 'every resident frame trimmed');
    assert.equal(looked() - before, ram, 'a trim looks at the RAM at most, whatever its limit');
    before = looked();
    s.space.trim(5);
    assert.equal(looked() - before, 5, 'and at its limit');
    before = looked();
    assert.equal(s.space.evictCold(2), 2);
    assert.equal(looked() - before, ram, 'evictCold looks at each page once');
    // The RAM full, every frame trimmed: a map evicts the first the clock finds.
    s.space.map(7 * F, F);
    s.space.trim(ram);
    before = looked();
    assert.equal(s.space.map(9 * F, F), 'ok');
    assert.ok(looked() - before <= 2, `a map under pressure looked at ${looked() - before}`);
    s.space.trim(ram);
    before = looked();
    assert.equal(s.space.fault(0), 'ok', 'read back, one evicted for it');
    assert.ok(looked() - before <= 2, `a fault under pressure looked at ${looked() - before}`);
    const figures = s.space.figures();
    assert.equal(figures.resident + figures.giving, ram - s.pages.free());
});

test('a touch, a pin and its release, and a view of a resident run make nothing but the view',
    async()=>{
        const s = await spaceOf(8, 1);
        assert.equal(s.space.map(0, F), 'ok');
        let around = 0;
        const empty = ()=>{
            around++;
            return undefined;
        };
        const touch = await bytesPerCall(()=>{
            s.space.trim(1);
            if (s.space.fault(0) !== 'ok')
            {
                throw new Error('not touched');
            }
            return undefined;
        }, { calls: 4000, empty });
        assert.ok(touch < 16, `${touch.toFixed(1)} bytes a trim and touch: ${allocatedWhere()}`);
        const pinned = await bytesPerCall(()=>{
            if (s.space.pin(0, F) !== 'ok' || !s.space.release(0, F))
            {
                throw new Error('not pinned and released');
            }
            return undefined;
        }, { calls: 4000, empty });
        assert.ok(pinned < 16, `${pinned.toFixed(1)} bytes a pin and release: ${allocatedWhere()}`);
        /** @type {unknown} */
        let shown = null;
        const viewed = await bytesPerCall(()=>{
            shown = s.space.view(0, F);
            if (!Array.isArray(shown) || shown.length !== 1 || !s.space.release(0, F))
            {
                throw new Error('not viewed');
            }
            return undefined;
        }, { calls: 4000, empty });
        assert.ok(shown !== null);
        // What it answers - the array and the one view it holds - made by hand.
        // Kept, as a view's answer is: an array that does not escape is never made.
        /** @type {Uint8Array[]} */
        let kept = [];
        const answered = await bytesPerCall(()=>{
            kept = [new Uint8Array(s.memory.buffer, 2 * F, F)];
            return undefined;
        }, { calls: 4000, empty });
        const held = kept.length;
        assert.ok(viewed < answered + 16, `${viewed.toFixed(1)} bytes a view,`
            + ` ${answered.toFixed(1)} its answer: ${allocatedWhere()}`);
        assert.ok(held > 0);
        assert.ok(around > 0);
    });

test('a thread that ended inside its section holds every page given back until its slot is'
    + ' parted; meanwhile it is named in the figures', async()=>{
    const s = await spaceOf(4, 2);
    const opened = openSpace(s.memory, 4, 2, null);
    const worker = opened.quiet;
    const slot = worker.join();
    assert.equal(s.space.map(0, 2 * F), 'ok');
    worker.enter(slot);
    assert.equal(s.space.unmap(0, F), true);
    // The worker is gone (terminated mid-region), never leaving or parting.
    assert.equal(s.space.map(2 * F, F), 'later');
    const held = s.space.figures().heldBy;
    assert.equal(held.length, 1);
    assert.equal(held[0].slot, slot);
    assert.ok(held[0].behind >= 1);
    // Said gone: waited for the bound, as a thread inside its section is, then parted.
    s.quiet.gone(opened.identity.id);
    assert.equal(s.space.map(2 * F, F), 'ok', 'parted by another thread: the page is given');
    assert.deepEqual(s.space.figures().heldBy, []);
});

test('an opening gone while it held the lock: gone breaks it, named in the figures', async()=>{
    const s = await spaceOf(4, 2);
    const dead = openSpace(s.memory, 4, 2, null).space;
    const { stateAt } = layoutOf(4, 2);
    // What a worker terminated between taking the lock and letting it go leaves.
    Atomics.store(new Int32Array(s.memory.buffer, stateAt, 2), 1, dead.id);
    assert.equal(s.space.figures().lockedBy, dead.id);
    assert.equal(s.space.gone(dead.id), 0);
    assert.equal(s.space.figures().locksBroken, 1);
    assert.equal(s.space.map(0, F), 'ok', 'the lock free again');
    assert.throws(()=>s.space.gone(s.space.id), /not another's/);
});

for (const [said, stop, work] of /** @type {const} */ ([
    ['a map, after the frame recorded its page and before it was placed', 'pages.placed',
        'map'],
    ['a map of two, its second frame recorded and not placed', 'pages.placed#2', 'map'],
    ['a read back, its page recorded and not placed', 'pages.placed', 'restore'],
    ['a write out, giving its page back', 'pages.give', 'evict'],
    ['an eviction begun, its entry out and its ticket not taken', 'quiet.ticket', 'evict'],
    ['an unmap, giving its page back', 'quiet.ticket', 'unmap'],
]))
{
    test(`an opening stopped in ${said}: gone leaves the frames and the pages whole`,
        async()=>{
            const s = await spaceOf(8, 6);
            const [at, nth] = stop.split('#');
            const dead = openSpace(s.memory, 8, 6, keeperFile(s.keeper),
                { stop: { at, nth: Number(nth ?? 1) } }).space;
            assert.equal(s.space.map(0, 3 * F), 'ok');
            s.write(F + 5, 9);
            if (work === 'restore')
            {
                assert.equal(s.space.evictNow(F, F), 1);
            }
            assert.throws(()=>{
                if (work === 'map')
                {
                    dead.map(4 * F, 2 * F);
                }
                else if (work === 'restore')
                {
                    dead.fault(1);
                }
                else if (work === 'evict')
                {
                    dead.evictNow(F, F);
                }
                else
                {
                    dead.unmap(F, F);
                }
            }, STOPPED);
            assert.doesNotThrow(()=>s.space.gone(dead.id));
            whole(s, said);
            if (work !== 'unmap')
            {
                assert.equal(s.read(F + 5), 9, `${said}: frame 1's bytes kept`);
            }
            // Everything goes on: the space maps, evicts and gives back as before.
            assert.equal(s.space.map(6 * F, F), 'ok');
            s.space.evictNow(0, F);
            assert.equal(s.space.unmap(0, 8 * F), true);
            whole(s, `${said}, then all given back`);
            assert.equal(s.taken(), 0);
        });
}

/** A space whose page file counts its writes. @param {number} frames @param {number} ram */
const countingSpace = async(frames, ram)=>{
    const writes = { count: 0 };
    const s = await spaceOf(frames, ram, { wrap: file=>({ ...file,
        evict: (name, view)=>{
            writes.count++;
            return file.evict(name, view);
        } }) });
    return { s, writes };
};

test('discard lets a frame\'s contents go with no write; its next access reads a zeroed page',
    async()=>{
        const { s, writes } = await countingSpace(8, 4);
        assert.equal(s.space.map(0, 2 * F), 'ok');
        s.write(F + 7, 5);
        assert.equal(s.space.discard(F, F), 1);
        assert.equal(writes.count, 0, 'nothing written to the page file');
        assert.equal(s.taken(), 1, 'its page given back');
        assert.equal(s.space.figures().discarded, 1);
        assert.equal(s.read(F + 7), 0, 'read as a zeroed page, mapped again');
        assert.equal(s.taken(), 2);
        // A frame on the disk: its copy dropped, no write.
        s.space.evictNow(0, F);
        assert.equal(s.onDisk(), 1);
        writes.count = 0;
        assert.equal(s.space.discard(0, F), 1);
        assert.equal(s.onDisk(), 0, 'its copy in the page file dropped');
        assert.equal(s.read(3), 0);
        assert.equal(writes.count, 0);
    });

test('discard does not take a pinned frame, and counts it', async()=>{
    const { s } = await countingSpace(8, 4);
    assert.equal(s.space.map(0, F), 'ok');
    s.write(9, 3);
    assert.equal(s.space.pin(0, F), 'ok');
    assert.equal(s.space.discard(0, F), 0);
    assert.equal(s.space.figures().discardPinned, 1);
    assert.equal(s.read(9), 3);
    s.space.release(0, F);
});

test('offered and reclaimed with no pressure: the bytes kept; under pressure the offered go'
    + ' first, with no write, and reclaim says so and reads zeros', async()=>{
    const { s, writes } = await countingSpace(8, 3);
    assert.equal(s.space.map(0, 3 * F), 'ok');
    for (let frame = 0; frame < 3; frame++)
    {
        s.write(frame * F, 10 + frame);
    }
    assert.equal(s.space.offer(F, F), 1);
    assert.equal(s.space.reclaim(F, F), true, 'nothing taken meanwhile');
    assert.equal(s.read(F), 11);
    assert.equal(s.space.offer(2 * F, F), 1);
    assert.equal(s.space.figures().offeredNow, 1);
    // Pressure: a frame more than the RAM holds.
    assert.equal(s.space.map(5 * F, F), 'ok');
    assert.equal(writes.count, 0, 'the offered frame went with no write');
    assert.equal(s.read(0), 10, 'the frames not offered kept their place');
    assert.equal(s.read(F), 11);
    assert.equal(s.space.figures().evictions, 0, 'no other frame evicted');
    assert.equal(s.space.reclaim(2 * F, F), false, 'taken meanwhile');
    assert.equal(s.space.figures().reclaimedLost, 1);
    assert.equal(s.space.figures().offeredNow, 0);
    assert.equal(s.read(2 * F), 0, 'reads zeros');
});

test('discard of a frame being written out cancels the write and drops its copy', async()=>{
    /** @type {() => void} */
    let during = ()=>{};
    const s = await spaceOf(4, 4, { wrap: file=>({ ...file,
        evict: (name, view)=>{
            const written = file.evict(name, view);
            during();
            return written;
        } }) });
    assert.equal(s.space.map(0, F), 'ok');
    s.write(4, 8);
    during = ()=>{
        during = ()=>{};
        assert.equal(s.space.discard(0, F), 1);
    };
    s.space.evictNow(0, F);
    assert.equal(s.onDisk(), 0, 'the copy written dropped');
    assert.equal(s.space.figures().onDisk, 0);
    assert.equal(s.read(4), 0);
});

test('discard of a frame being read back: what is read is stale, the frame reads zeros',
    async()=>{
        /** @type {() => void} */
        let during = ()=>{};
        const s = await spaceOf(4, 4, { wrap: file=>({ ...file,
            restore: (name, view)=>{
                const read = file.restore(name, view);
                during();
                return read;
            } }) });
        assert.equal(s.space.map(0, F), 'ok');
        s.write(4, 8);
        s.space.evictNow(0, F);
        during = ()=>{
            during = ()=>{};
            assert.equal(s.space.discard(0, F), 1);
        };
        assert.equal(s.read(4), 0);
        assert.equal(s.space.figures().stale, 1);
        assert.equal(s.onDisk(), 0);
        assert.equal(s.taken(), 1);
    });

test('an offer taken and never reclaimed costs room made later nothing: the pages looked at a'
    + ' map stay as with nothing offered', async()=>{
    /** @param {boolean} offering */
    const lookedAfter = async offering=>{
        const s = await spaceOf(64, 8);
        assert.equal(s.space.map(0, 8 * F), 'ok', 'the RAM full');
        if (offering)
        {
            assert.equal(s.space.offer(0, F), 1);
        }
        assert.equal(s.space.map(8 * F, F), 'ok');
        if (offering)
        {
            assert.equal(s.space.figures().takeableNow, 0, 'the offer taken: none to take');
            assert.equal(s.space.figures().offeredNow, 1, 'and still offered, lost');
        }
        const before = s.space.figures().looked;
        for (let frame = 9; frame < 29; frame++)
        {
            assert.equal(s.space.map(frame * F, F), 'ok');
        }
        return s.space.figures().looked - before;
    };
    const plain = await lookedAfter(false);
    const offered = await lookedAfter(true);
    assert.ok(offered <= plain + 20, `20 maps looked at ${offered} pages with a lost offer,`
        + ` ${plain} with none`);
});

test('frames over a memory that is not shared are refused at open', ()=>{
    const memory = new WebAssembly.Memory({ initial: FIRST_PAGE, maximum: FIRST_PAGE + 4 });
    const shared = memoryFor(8, 4);
    const { quietAt, tableAt, stateAt } = layoutOf(8, 4);
    assert.throws(()=>openFrames({ memory, table: new Uint32Array(memory.buffer, tableAt, 8),
        at: stateAt, nullFrame: F, pages: openPages({ identity: identity(), memory: shared, at: 0,
            first: FIRST_PAGE,
            count: 4 }), quiet: openQuiet({ memory: shared, at: quietAt, slots: 8,
            identity: tableOf(8).join() }) }),
    /not shared/);
});

test('frames whose table, state and pages are not apart in one memory are refused at open',
    ()=>{
        // A host's mistake here would have one part write over another's bytes.
        const memory = memoryFor(8, 4);
        const { quietAt, tableAt, stateAt } = layoutOf(8, 4);
        const pages = openPages({ identity: identity(), memory, at: 0, first: FIRST_PAGE,
            count: 4 });
        const quiet = openQuiet({ memory, at: quietAt, slots: 8, identity: tableOf(8).join() });
        const table = new Uint32Array(memory.buffer, tableAt, 8);
        /** @param {Partial<Parameters<typeof openFrames>[0]>} change */
        const open = change=>()=>openFrames({ memory, table, at: stateAt, nullFrame: F, pages,
            quiet, ...change });
        assert.throws(open({ at: tableAt + 16 }), /the frames' state overlaps the table/);
        assert.throws(open({ at: 8 }), /the frames' state overlaps the pages' account/);
        assert.throws(open({ at: quietAt }), /the frames' state overlaps quiet's words/);
        assert.throws(open({ quiet: openQuiet({ memory: memoryFor(8, 4), at: quietAt,
            slots: 8, identity: tableOf(8).join() }) }), /quiet's words are not in the memory/);
        memory.grow(1);
        assert.throws(open({ at: FIRST_PAGE * F - 64 }), /the frames' state overlaps the pages/);
        const other = memoryFor(8, 4);
        assert.throws(open({ table: new Uint32Array(other.buffer, tableAt, 8) }),
            /the table is no view of the memory/);
        const otherPages = openPages({ identity: identity(), memory: other, at: 0,
            first: FIRST_PAGE, count: 4 });
        assert.throws(open({ pages: otherPages, at: stateAt + 64 }),
            /the pages' account is not in the memory/);
        assert.doesNotThrow(open({}));
    });
