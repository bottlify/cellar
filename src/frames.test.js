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
import { asOnAPage, replacing, test } from './test.fixture.js';
import { FRAME_CHECK, FRAME_BYTES, FRAME_OUT, FRAME_TRIMMED, placeOf } from './frame-table.js';
import { FIRST_PAGE, NULL_FRAME, SLOTS, STOPPED, closeTable, fileSource, keeperFile, layoutOf,
    memoryFor, openSpace, readByte, spaceOf, writeByte,
    whole } from './frames.fixture.js';
import { accountOf } from './frames-space.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { openKeeper } from './keeper.js';
import { openPages, pageArena } from './pages.js';
import { MOST_PINS, framesBytes, openFrames } from './frames.js';
import { openQuiet } from './quiet.js';
import { createJournalMemory, openJournal } from './journal.js';
import { identity, tableOf } from './identity.fixture.js';
import { CannotWait, whileWaiting } from './bell.js';
import { Fenced, GONE_BOUND_MS, LockHeld, openIdentities } from './identity.js';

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
        // The account's first page is the space's state page, which the hand passes.
        assert.equal(s.space.trim(3), 2);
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
    // The account: the RAM and the space's state page, as the hand walks it.
    const account = s.pages.count;
    assert.equal(s.space.trim(64), ram, 'every resident frame trimmed');
    assert.equal(looked() - before, account,
        'a trim looks at the RAM at most, whatever its limit');
    before = looked();
    s.space.trim(5);
    assert.equal(looked() - before, 5, 'and at its limit');
    before = looked();
    assert.equal(s.space.evictCold(2), 2);
    assert.equal(looked() - before, account, 'evictCold looks at each page once');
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
    assert.equal(figures.resident + figures.giving, account - s.pages.free() - figures.statePages);
});

test('a frame pinned as often as its state word holds refuses one pin more, pinning none of'
    + ' its range; every pin released, it is freed', async()=>{
    const s = await spaceOf(4, 4);
    assert.equal(MOST_PINS, 2 ** 23 - 1, 'the word\'s bits above its state and flags');
    assert.equal(s.space.map(0, 2 * F), 'ok');
    for (let k = 0; k < MOST_PINS; k++)
    {
        if (s.space.pin(F, F) !== 'ok')
        {
            assert.fail(`pin ${k} refused`);
        }
    }
    assert.equal(s.space.pin(F, F), 'failed', 'one more');
    assert.equal(s.space.pin(0, 2 * F), 'failed', 'a range with it');
    const figures = s.space.figures();
    assert.deepEqual([figures.pinsRefused, figures.pinsNow, figures.pinned],
        [2, MOST_PINS, 1], 'none of the range pinned');
    assert.equal(s.space.unmap(F, F), false, 'pinned: not freed');
    assert.equal(s.space.release(F, F), true);
    assert.equal(s.space.pin(F, F), 'ok', 'room for one again');
    for (let k = 0; k < MOST_PINS; k++)
    {
        if (!s.space.release(F, F))
        {
            assert.fail(`release ${k} refused`);
        }
    }
    assert.equal(s.space.release(F, F), false, 'no pin left');
    assert.equal(s.space.unmap(F, F), true);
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

for (const [lock, dies] of /** @type {const} */ ([
    // Inside a map, the frames' lock held (`placed` is under it).
    ['the frames\' lock', (/** @type {any} */ s, /** @type {any} */ y)=>{
        assert.throws(()=>y.space.map(4 * F, 2 * F), STOPPED);
        assert.equal(s.space.figures().lockedBy, y.space.id);
    }],
    // Inside a grow or a charge: the account's lock word, word 0 of its head, its.
    ['the account\'s lock', (/** @type {any} */ s, /** @type {any} */ y)=>{
        Atomics.store(new Int32Array(s.memory.buffer, 0, 1), 0, y.space.id);
        assert.equal(s.pages.figures().lockedBy, y.space.id);
    }],
]))
{
    for (const seen of [true, false])
    {
        test(`${lock} held by a thread that died ${seen ? 'and was fenced: another\'s gone'
            + ' completes, the holder repaired on its way' : 'unseen: another\'s gone is'
            + ' LockHeld within the bound, and said again once the holder is fenced completes'}`,
        async()=>{
            const s = await spaceOf(8, 6);
            assert.equal(s.space.map(0, 3 * F), 'ok');
            s.write(F + 5, 9);
            const x = openSpace(s.memory, 8, 6, keeperFile(s.keeper));
            assert.equal(x.space.map(6 * F, F), 'ok', 'X holds a frame its gone mends');
            const y = openSpace(s.memory, 8, 6, keeperFile(s.keeper),
                { stop: { at: 'pages.placed' } });
            dies(s, y);
            if (!seen)
            {
                const started = performance.now();
                assert.throws(()=>s.identities.gone(x.identity.id), LockHeld);
                const waited = performance.now() - started;
                assert.ok(waited >= GONE_BOUND_MS && waited < 3 * GONE_BOUND_MS,
                    `LockHeld after ${waited.toFixed(0)} ms`);
            }
            // The host learns Y ended: fenced, then X said gone (again).
            s.identities.fence(y.space.id);
            assert.doesNotThrow(()=>s.identities.gone(x.identity.id));
            assert.deepEqual([s.space.figures().lockedBy, s.pages.figures().lockedBy], [0, 0]);
            whole(s, `${lock}: X said gone, Y repaired on the way`);
            assert.equal(s.read(F + 5), 9, 'frame 1\'s bytes kept');
            assert.doesNotThrow(()=>s.identities.gone(y.space.id));
            whole(s, `${lock}: Y said gone too`);
            assert.equal(s.space.unmap(0, 8 * F), true);
            whole(s, `${lock}: then all given back`);
            assert.equal(s.taken(), 0);
        });
    }
}

for (const [said, stop, work] of /** @type {const} */ ([
    ['a map, after the frame recorded its page and before it was placed', 'pages.placed',
        'map'],
    ['a map of two, its second frame recorded and not placed', 'pages.placed#2', 'map'],
    ['a read back, its page recorded and not placed', 'pages.placed', 'restore'],
    ['a write out, giving its page back', 'pages.give', 'evict'],
    ['an eviction begun, its entry out and its ticket not taken', 'quiet.ticket', 'evict'],
    ['an unmap, giving its page back', 'quiet.ticket', 'unmap'],
    ['a map, its page recorded and its count on the account not yet moved', 'pages.hold',
        'map'],
    ['an unmap, its page let go of and its count on the account not yet moved', 'pages.hold',
        'unmap'],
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
            assert.equal(s.pages.figures().held, s.space.figures().held,
                `${said}: the space's count on the account made again from its words`);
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
        assert.throws(open({ at: FIRST_PAGE * F - 64 }),
            /page 2 under the frames' state is not taken and placed/);
        const other = memoryFor(8, 4);
        assert.throws(open({ table: new Uint32Array(other.buffer, tableAt, 8) }),
            /the table is no view of the memory/);
        const otherPages = openPages({ identity: identity(), memory: other, at: 0,
            first: FIRST_PAGE, count: 4 });
        assert.throws(open({ pages: otherPages, at: stateAt + 64 }),
            /the pages' account is not in the memory/);
        assert.doesNotThrow(open({}));
    });

test('every opening on a thread closes: its repair taken off the identity\'s table, a call after'
    + ' it refused, and the thread parts with none left', async()=>{
    const s = await spaceOf(4, 4);
    try
    {
        const identities = s.identities;
        const before = identities.figures().repairs;
        assert.ok(before >= 3, `${before} repairs: the pages', the frames' and quiet's`);
        const journal = openJournal(createJournalMemory({ writers: 4, records: 8, slotBytes: 16 }),
            { identity: s.identity });
        assert.equal(identities.figures().repairs, before + 1);
        journal.close();
        assert.throws(()=>{
            journal.draft(4);
            journal.commit();
        }, /closed/);
        s.quiet.close();
        assert.throws(()=>s.quiet.join(), /closed/);
        s.space.close();
        assert.throws(()=>s.space.map(0, F), /closed/);
        const page = s.pages.take();
        assert.ok(page !== null);
        s.pages.close();
        assert.equal(s.pages.takerOf(page.page), 0, 'a page it took and never placed, given back');
        assert.throws(()=>s.pages.take(), /closed/);
        assert.equal(identities.figures().repairs, 0, 'none left');
        // A thread parted with openings never closed drops their repairs too.
        const other = identities.join();
        openQuiet({ memory: s.memory, at: s.quiet.at, slots: 8, identity: other });
        assert.equal(identities.figures().repairs, 1);
        other.part();
        assert.equal(identities.figures().repairs, 0, 'dropped at the part');
    }
    finally
    {
        await s.keeper.close?.();
    }
});

/**
 * Spaces over one pages account, one a process, each keeping its frames' state
 * and table in pages it took from the account and placed, each opened by a
 * thread of its own over one keeper's page file.
 *
 * @param {number} frames @param {number} ram @param {number} spaces
 * @param {number[]} [mosts]  each space's ceiling (`most`), none where not given
 */
const spacesInPages = async(frames, ram, spaces, mosts = [])=>{
    const keeper = await openKeeper({ budget: 8 << 20, segmentBytes: 1 << 16,
        disk: memoryDisk() });
    await keeper.ready();
    const memory = memoryFor(frames, ram);
    const { identitiesAt, quietAt } = layoutOf(frames, ram);
    const identities = openIdentities({ memory, at: identitiesAt, count: SLOTS, boundMs: 5 });
    const metaBytes = Math.ceil(frames * 4 / 64) * 64 + framesBytes(frames, ram);
    const metaPages = Math.ceil(metaBytes / F);
    const opened = [];
    for (let n = 0; n < spaces; n++)
    {
        const me = identities.join();
        const pages = openPages({ memory, at: 0, first: FIRST_PAGE, count: ram, identity: me });
        const quiet = openQuiet({ memory, at: quietAt, slots: SLOTS, identity: me });
        const run = /** @type {{ page: number }} */ (pages.takeRun(metaPages));
        pages.placed(run.page, metaPages);
        const table = new Uint32Array(memory.buffer, run.page * F, frames);
        const at = run.page * F + Math.ceil(frames * 4 / 64) * 64;
        const space = openFrames({ memory, table, at,
            nullFrame: NULL_FRAME, pages, quiet, pageFile: keeperFile(keeper), prefix: `p${n}/`,
            most: mosts[n] });
        closeTable(table);
        opened.push({ identity: me, pages, quiet, table, space, meta: run.page,
            /** @param {number} address */
            read: address=>readByte(memory, table, space, address),
            /** @param {number} address @param {number} value */
            write: (address, value)=>writeByte(memory, table, space, address, value) });
    }
    return { keeper, memory, identities, metaPages, spaces: opened };
};

test('the frames\' state and table may lie in pages of the account the opening took and placed:'
    + ' refused on a page not placed, or one a frame of the space records, the page named', ()=>{
    const memory = memoryFor(8, 8);
    const { quietAt } = layoutOf(8, 8);
    const me = tableOf(8).join();
    const pages = openPages({ identity: me, memory, at: 0, first: FIRST_PAGE, count: 8 });
    const quiet = openQuiet({ memory, at: quietAt, slots: 8, identity: me });
    const taken = /** @type {{ page: number }} */ (pages.take());
    const table = ()=>new Uint32Array(memory.buffer, (taken.page + 1) * F - 64, 8);
    /** @param {number} at */
    const open = at=>()=>openFrames({ memory, table: table(), at, nullFrame: F, pages, quiet });
    assert.throws(open(taken.page * F), new RegExp(`page ${taken.page} under the frames' state is`
        + ' not taken and placed'));
    pages.placed(taken.page);
    memory.grow(1);
    assert.throws(open((taken.page + 1) * F), new RegExp(`page ${taken.page + 1} under the`
        + ' frames\' state is not taken and placed'));
    assert.doesNotThrow(open(taken.page * F));
});

test('a repair after a thread\'s gone never gives back the pages the frames\' state and table'
    + ' lie in; the account\'s gone frees only what the dead opening took and never placed',
async()=>{
    const s = await spacesInPages(16, 8, 1);
    const [one] = s.spaces;
    // Another thread of the process: it maps, takes a page and dies holding it.
    const other = s.identities.join();
    const otherPages = openPages({ memory: s.memory, at: 0, first: FIRST_PAGE, count: 8,
        identity: other });
    const half = otherPages.take();
    assert.ok(half !== null);
    assert.equal(one.space.map(0, 4 * F), 'ok');
    for (let frame = 0; frame < 4; frame++)
    {
        one.write(frame * F + 7, frame + 1);
    }
    const before = [...new Uint8Array(s.memory.buffer, one.meta * F, s.metaPages * F)];
    s.identities.gone(other.id);
    for (let page = one.meta; page < one.meta + s.metaPages; page++)
    {
        assert.ok(one.pages.taken(page) && one.pages.takerOf(page) === 0,
            `page ${page} of the state still placed`);
    }
    assert.equal(one.pages.takerOf(half.page), 0, 'the dead opening\'s page given back');
    assert.equal(one.pages.taken(half.page), false);
    one.space.settle();
    const after = new Uint8Array(s.memory.buffer, one.meta * F, s.metaPages * F);
    // Only the counters the repair keeps may move; the frames' records are as they were.
    for (let frame = 0; frame < 4; frame++)
    {
        assert.equal(one.read(frame * F + 7), frame + 1, `frame ${frame} as written`);
    }
    assert.equal(after.length, before.length);
});

test('several spaces on one account, each its state and table in its own pages, map and evict'
    + ' under pressure; one gone and ended leaves the other whole, every page accounted for',
async()=>{
    const ram = 12;
    const s = await spacesInPages(32, ram, 2);
    const [a, b] = s.spaces;
    // Ten pages left for frames: five each, then each evicts its own and reads
    // them back, writing between.
    assert.equal(a.space.map(0, 5 * F), 'ok');
    assert.equal(b.space.map(0, 5 * F), 'ok');
    for (let round = 0; round < 3; round++)
    {
        for (let frame = 0; frame < 5; frame++)
        {
            a.write(frame * F + round, 10 + frame + round);
            b.write(frame * F + round, 100 + frame + round);
        }
        a.space.evictNow(0, 3 * F);
        b.space.evictNow(2 * F, 3 * F);
        a.space.settle();
        b.space.settle();
    }
    for (let frame = 0; frame < 5; frame++)
    {
        assert.equal(a.read(frame * F + 2), 12 + frame);
        assert.equal(b.read(frame * F + 2), 102 + frame);
    }
    const figures = [a.space.figures(), b.space.figures()];
    assert.ok(figures.every(f=>f.pagesOut > 0 && f.pagesIn > 0),
        `out ${figures.map(f=>f.pagesOut)}, in ${figures.map(f=>f.pagesIn)}`);
    // A space makes room only from its own frames: with every page taken, b maps
    // more by evicting its own, a's left as they are...
    const aResident = a.space.figures().resident;
    const bEvictions = b.space.figures().evictions;
    assert.equal(b.space.map(5 * F, 3 * F), 'ok');
    assert.equal(a.space.figures().resident, aResident, 'a\'s frames as they were');
    assert.ok(b.space.figures().evictions > bEvictions, 'b evicted its own');
    // ...and one with none of its own resident is not starved: it asks the account
    // (its demand), and the space over its share gives at its next call.
    b.space.evictNow(0, 8 * F);
    b.space.settle();
    assert.equal(b.space.figures().resident, 0);
    const free = a.pages.free();
    assert.equal(a.space.map(5 * F, free * F), 'ok', `a takes the ${free} pages free`);
    a.space.settle();
    assert.equal(a.pages.free(), 0);
    assert.equal(b.space.map(20 * F, F), 'later', 'b has no frame of its own: it asks');
    assert.equal(a.pages.figures().demand, 1);
    assert.ok(a.space.figures().held > a.pages.share(), 'a holds more than its share');
    a.space.settle();
    assert.ok(a.space.figures().gaveForDemand >= 1, 'a gave at its next call');
    assert.equal(b.space.map(20 * F, F), 'ok', 'b mapped');
    assert.equal(a.pages.figures().demand, 0, 'the demand met');
    // Process a ends: its thread said gone, its space ended by the host.
    const host = s.identities.join();
    const hostPages = openPages({ memory: s.memory, at: 0, first: FIRST_PAGE, count: ram,
        identity: host });
    s.identities.gone(a.identity.id);
    const ending = openFrames({ memory: s.memory, table: a.table, at: a.meta * F
        + Math.ceil(32 * 4 / 64) * 64, nullFrame: NULL_FRAME, pages: hostPages,
    quiet: openQuiet({ memory: s.memory, at: layoutOf(32, ram).quietAt, slots: SLOTS,
        identity: host }), pageFile: keeperFile(s.keeper), prefix: 'p0/' });
    assert.equal(ending.close({ end: true }), true);
    // The pages under a's head and table are the host's: placed still, given back by it.
    for (let page = a.meta; page < a.meta + s.metaPages; page++)
    {
        assert.ok(hostPages.taken(page) && hostPages.takerOf(page) === 0,
            `page ${page} under a's state the host's still`);
        hostPages.give(page);
    }
    assert.equal(s.keeper.under('p0/').bodies, 0, 'a\'s copies in the page file dropped');
    for (let frame = 0; frame < 5; frame++)
    {
        assert.equal(b.read(frame * F + 2), 102 + frame, `b's frame ${frame} as written`);
    }
    for (let page = b.meta; page < b.meta + s.metaPages; page++)
    {
        assert.ok(b.pages.taken(page) && b.pages.takerOf(page) === 0);
    }
    b.space.settle();
    const resident = b.space.figures().resident;
    assert.equal(b.pages.free(), ram - s.metaPages - b.space.figures().statePages - resident,
        'every page: b\'s head, b\'s state page, b\'s resident frames, or free');
});

test('the demand across three spaces: only a space over its share gives, at its own next call;'
    + ' one waiting is woken by a bell, not a spin', async()=>{
    // Eighteen pages, three spaces: a share of six each; a page each for its head and
    // one for its state, twelve pages for frames.
    const s = await spacesInPages(32, 18, 3);
    const [a, b, c] = s.spaces;
    assert.equal(a.pages.share(), 6);
    assert.equal(a.space.map(0, 4 * F), 'ok');
    assert.equal(b.space.map(0, 8 * F), 'ok');
    a.space.settle();
    b.space.settle();
    assert.equal(a.pages.free(), 1, 'a page left: c\'s state page, taken at its first map');
    assert.equal(c.space.map(0, 3 * F), 'later', 'c holds nothing of its own to evict');
    assert.equal(c.pages.figures().demand, 3);
    // a, under its share, gives nothing; b, two over, gives two.
    a.space.settle();
    assert.equal(a.space.figures().gaveForDemand, 0, 'a space under its share never gives');
    // c waits on the bell; b's next call, made while c waits, rings it.
    whileWaiting(()=>{
        b.space.settle();
    });
    const started = performance.now();
    try
    {
        c.space.waitRoom(5000);
    }
    finally
    {
        whileWaiting(null);
    }
    assert.ok(performance.now() - started < 4000, 'woken, not timed out');
    assert.equal(b.space.figures().gaveForDemand, 2);
    assert.equal(b.space.figures().held, 6, 'b down to its share');
    assert.equal(c.space.map(0, 2 * F), 'ok', 'c maps what b gave');
    // The third: no space over its share any more, so c makes room from its own.
    const before = c.space.figures().evictions;
    assert.equal(c.space.map(2 * F, F), 'ok');
    assert.ok(c.space.figures().evictions > before, 'c evicted its own');
    assert.equal(c.pages.figures().demand, 0, 'c\'s want taken off once it found room');
    // c ended: its want and its word off the account.
    const host = s.identities.join();
    const hostPages = openPages({ memory: s.memory, at: 0, first: FIRST_PAGE, count: 18,
        identity: host });
    s.identities.gone(c.identity.id);
    const ending = openFrames({ memory: s.memory, table: c.table, at: c.meta * F
        + Math.ceil(32 * 4 / 64) * 64, nullFrame: NULL_FRAME, pages: hostPages,
    quiet: openQuiet({ memory: s.memory, at: layoutOf(32, 18).quietAt, slots: SLOTS,
        identity: host }), pageFile: keeperFile(s.keeper), prefix: 'p2/' });
    ending.close({ end: true });
    assert.equal(hostPages.figures().demand, 0, 'its want taken off');
    assert.equal(hostPages.figures().spaces, 2);
    assert.equal(hostPages.share(), 9);
    assert.equal(hostPages.figures().held, a.space.figures().held + b.space.figures().held);
});

test('a space\'s ceiling: its frames hold that many pages at most, its own evicted past it',
    async()=>{
        const memory = memoryFor(16, 12);
        const { quietAt, identitiesAt } = layoutOf(16, 12);
        const keeper = await openKeeper({ budget: 8 << 20, segmentBytes: 1 << 16,
            disk: memoryDisk() });
        await keeper.ready();
        const identities = openIdentities({ memory, at: identitiesAt, count: SLOTS, boundMs: 5 });
        const me = identities.join();
        const pages = openPages({ memory, at: 0, first: FIRST_PAGE, count: 12, identity: me });
        const quiet = openQuiet({ memory, at: quietAt, slots: SLOTS, identity: me });
        const run = /** @type {{ page: number }} */ (pages.takeRun(1));
        pages.placed(run.page);
        const table = new Uint32Array(memory.buffer, run.page * F, 16);
        const space = openFrames({ memory, table, at: run.page * F + 64, nullFrame: NULL_FRAME,
            pages, quiet, pageFile: keeperFile(keeper), most: 3 });
        closeTable(table);
        assert.equal(space.map(0, 6 * F), 'ok');
        space.settle();
        assert.ok(space.figures().held <= 3, `${space.figures().held} pages held, the ceiling 3`);
        assert.equal(space.figures().most, 3);
        assert.ok(pages.free() >= 12 - 1 - 1 - 3,
            'the rest of the account left free: its head, its state page and its 3');
        assert.throws(()=>openFrames({ memory, table, at: run.page * F + 64, nullFrame: NULL_FRAME,
            pages, quiet, most: 0 }), RangeError);
    });

test('a space blocked by its own ceiling, nothing of its own to evict, fails as its own:'
    + ' no demand on the account, and no other space gives for it', async()=>{
    const s = await spacesInPages(16, 16, 2, [3]);
    const [capped, other] = s.spaces;
    assert.equal(other.space.map(0, 2 * F), 'ok');
    other.space.settle();
    assert.equal(capped.space.map(0, 3 * F), 'ok');
    assert.equal(capped.space.pin(0, 3 * F), 'ok');
    const free = capped.pages.free();
    assert.ok(free >= 6, `the account half free: ${free} pages`);
    assert.equal(capped.space.map(3 * F, F), 'failed', 'its ceiling, not the account');
    assert.equal(capped.space.figures().ceilingRefused, 1);
    assert.equal(capped.pages.figures().demand, 0, 'no demand posted');
    assert.equal(other.space.map(2 * F, F), 'ok', 'the other space\'s next call');
    assert.equal(other.space.figures().gaveForDemand, 0);
    assert.equal(other.space.figures().evictions, 0, 'it evicted nothing for the capped one');
    capped.space.release(0, 3 * F);
});

test('a space that wants pages wakes at once where another gives for it between its want and'
    + ' its wait: the bell\'s count read before the want', async()=>{
    const s = await spacesInPages(16, 8, 2);
    const [a, b] = s.spaces;
    // b's account: a ring from a lands right after b says its want.
    const pages = b.pages;
    const ringing = new Proxy(pages, { get: (target, key)=>(key === 'want'
        ? (/** @type {number} */ need)=>{
            target.want(need);
            a.pages.ringRoom();
        }
        : Reflect.get(target, key)) });
    const space = openFrames({ memory: s.memory, table: b.table, at: b.meta * F
        + Math.ceil(16 * 4 / 64) * 64, nullFrame: NULL_FRAME, pages: ringing, quiet: b.quiet,
    pageFile: keeperFile(s.keeper), prefix: 'p1/' });
    assert.equal(a.space.map(0, a.pages.free() * F), 'ok');
    a.space.settle();
    assert.equal(space.map(0, F), 'later');
    const started = performance.now();
    space.waitRoom(2000);
    const waited = performance.now() - started;
    assert.ok(waited < 500, `woke after ${waited.toFixed(0)} ms, not at once`);
});

test('a space that wants pages ended, or its thread gone: its want and its word off the account,'
    + ' its count made again from its words', async()=>{
    const s = await spacesInPages(16, 8, 2);
    const [a, b] = s.spaces;
    assert.equal(a.space.map(0, a.pages.free() * F), 'ok');
    a.space.settle();
    assert.equal(b.space.map(0, F), 'later');
    assert.equal(a.pages.figures().demand, 1);
    assert.equal(a.pages.figures().spaces, 2);
    // a's count on the account said wrong, as a thread of a ended between its
    // two stores would leave it: a's repair at the next gone makes it again.
    a.pages.hold(0, 5);
    const host = s.identities.join();
    const hostPages = openPages({ memory: s.memory, at: 0, first: FIRST_PAGE, count: 8,
        identity: host });
    s.identities.gone(b.identity.id);
    const ending = openFrames({ memory: s.memory, table: b.table, at: b.meta * F
        + Math.ceil(16 * 4 / 64) * 64, nullFrame: NULL_FRAME, pages: hostPages,
    quiet: openQuiet({ memory: s.memory, at: layoutOf(16, 8).quietAt, slots: SLOTS,
        identity: host }), pageFile: keeperFile(s.keeper), prefix: 'p1/' });
    ending.close({ end: true });
    assert.equal(hostPages.figures().demand, 0, 'b\'s want taken off');
    assert.equal(hostPages.figures().spaces, 1, 'b\'s word free');
    a.space.gone(host.id);
    assert.equal(hostPages.figures().held, a.space.figures().held,
        'a\'s count made again from its words by its repair');
});

test('an unmap of one frame settles in the pages it gave, whatever the RAM: its loads the same'
    + ' over 16 pages of RAM as over 256', async()=>{
    /** @param {number} ram */
    const loadsOfAnUnmap = async ram=>{
        const s = await spaceOf(64, ram);
        assert.equal(s.space.map(0, 8 * 65536), 'ok');
        for (let frame = 0; frame < 8; frame++)
        {
            s.write(frame * 65536, 1);
        }
        const load = Atomics.load;
        let loads = 0;
        /** @type {any} */ (Atomics).load = (/** @type {any[]} */ ...args)=>{
            loads++;
            return /** @type {any} */ (load)(...args);
        };
        try
        {
            s.space.unmap(3 * 65536, 65536);
        }
        finally
        {
            Atomics.load = load;
        }
        s.keeper.close();
        return loads;
    };
    const small = await loadsOfAnUnmap(16);
    const large = await loadsOfAnUnmap(256);
    assert.ok(large < small + 64, `${small} loads over 16 pages, ${large} over 256`);
});

test('a page given back again while another settle takes it off the pages waiting stays among'
    + ' them: given once its quiet comes, never lost', async()=>{
    const s = await spaceOf(4, 1);
    const other = openSpace(s.memory, 4, 1, keeperFile(s.keeper)).space;
    const executor = s.quiet.join();
    const length = framesBytes(4, s.pages.count) / 4;
    assert.equal(s.space.map(0, F), 'ok');
    s.write(0, 1);
    s.quiet.enter(executor);
    assert.equal(s.space.unmap(0, F), true);
    s.quiet.leave(executor);
    const and = Atomics.and;
    let raced = false;
    // The settle has given the page back and takes it off the pages waiting: another
    // opening takes the one page of RAM, writes it and gives it back inside a section.
    /** @type {any} */ (Atomics).and = (/** @type {any[]} */ ...args)=>{
        if (!raced && args[0].length === length)
        {
            raced = true;
            Atomics.and = and;
            s.quiet.enter(executor);
            assert.equal(other.map(F, F), 'ok');
            s.write(F, 2);
            assert.equal(other.unmap(F, F), true);
        }
        return /** @type {any} */ (and)(...args);
    };
    try
    {
        s.space.settle();
    }
    finally
    {
        Atomics.and = and;
    }
    assert.ok(raced, 'the settle took a page off the pages waiting');
    s.quiet.leave(executor);
    for (let k = 0; k < 3; k++)
    {
        s.space.settle();
        other.settle();
    }
    assert.equal(s.space.figures().giving, 0, 'the page given back');
    assert.equal(s.taken(), 0);
    s.keeper.close();
});

/** A refusal of Cellar's for a thread that may not block, not the engine's. @param {any} e */
const cannotWait = e=>e instanceof CannotWait && /this thread may not block/.test(e.message);

test('where the thread may not block, a frame another opening reads back answers later, counted,'
    + ' and a wait for room throws CannotWait', async()=>{
    const s = await spaceOf(8, 6);
    const dead = openSpace(s.memory, 8, 6, keeperFile(s.keeper),
        { stop: { at: 'pages.placed' } }).space;
    assert.equal(s.space.map(0, 3 * F), 'ok');
    s.write(F + 5, 9);
    assert.equal(s.space.evictNow(F, F), 1);
    assert.throws(()=>dead.fault(1), STOPPED, 'stopped reading frame 1 back');
    const later = s.space.figures().later;
    assert.equal(asOnAPage(()=>s.space.fault(1)), 'later', 'not waited for');
    assert.equal(s.space.figures().later, later + 1);
    assert.equal(s.space.figures().waitTimedOut, 0);
    assert.throws(()=>asOnAPage(()=>s.space.waitRoom(10)), (/** @type {any} */ e)=>cannotWait(e)
        && /^frames: a wait for room/.test(e.message));
    s.space.gone(dead.id);
    assert.equal(s.read(F + 5), 9);
    whole(s, 'after the opening stopped reading back');
});

test('where the thread may not block, a space\'s end whose gives wait for quiet is recorded under'
    + ' way, never half done: a thread entering a section between the check and the gives holds'
    + ' them, the next settle ends the space; one with nothing to wait for ends at once', async()=>{
    const s = await spaceOf(8, 6);
    assert.equal(s.space.map(0, 3 * F), 'ok');
    s.write(5, 7);
    // Another thread enters a section at the first ticket of the close's gives: the race
    // made exact, the close's look past and its gives not yet taken.
    const other = openSpace(s.memory, 8, 6, null);
    const slot = other.quiet.join();
    let entered = false;
    const enter = ()=>{
        if (!entered)
        {
            entered = true;
            other.quiet.enter(slot);
        }
    };
    const closing = openSpace(s.memory, 8, 6, keeperFile(s.keeper),
        { before: { at: 'quiet.ticket', run: enter } });
    assert.equal(asOnAPage(()=>closing.space.close({ end: true })), false, 'under way');
    assert.ok(entered, 'the section entered inside the close');
    const ending = s.space.figures();
    assert.deepEqual([ending.ending, ending.backed - ending.zero, ending.giving > 0],
        [true, 0, true], 'every frame let go of, its gives waiting: nothing half done');
    assert.equal(ending.pages.spaces, 1, 'the space not ended yet');
    assert.throws(()=>s.space.map(4 * F, F), /the space is ending/);
    assert.throws(()=>s.space.fault(0), /the space is ending/);
    assert.equal(asOnAPage(()=>s.space.settle()), ending.giving, 'held by the section');
    other.quiet.leave(slot);
    assert.equal(asOnAPage(()=>s.space.settle()), 0, 'the gives done: the end finished here');
    assert.deepEqual([s.pages.figures().spaces, s.pages.figures().committed,
        s.pages.free()], [0, 0, s.pages.count], 'the space ended, every page back');
    assert.equal(closing.space.figures().ending, false, 'its end no longer under way: done');
    assert.throws(()=>s.space.map(0, F), /closed/, 'the opening that finished it is closed');
    // The opening whose close began it closes again: the end done once, nothing given twice.
    assert.equal(asOnAPage(()=>closing.space.close({ end: true })), true);
    assert.deepEqual([s.pages.figures().spaces, s.pages.free()], [0, s.pages.count]);
    // Nothing waits: ended at once there.
    const idle = await spaceOf(8, 6);
    assert.equal(idle.space.map(0, 3 * F), 'ok');
    assert.equal(asOnAPage(()=>idle.space.close({ end: true })), true);
    assert.deepEqual([idle.pages.figures().committed, idle.pages.free()],
        [0, idle.pages.count]);
});

for (const at of ['quiet.ticket', 'pages.hold', 'file.drop', 'pages.give', 'pages.give#2',
    'pages.met', 'pages.endSpace', 'pages.retake', 'pages.give#3'])
{
    test(`a space's end on a thread that may not block, stopped at ${at}: said gone, the space`
        + ' whole, and ended by a close of another opening, every step done once', async()=>{
        const s = await spaceOf(8, 6);
        assert.equal(s.space.map(0, 3 * F), 'ok');
        s.write(F + 5, 9);
        assert.equal(s.space.evictNow(F, F), 1, 'one frame on the disk: its copy dropped');
        s.space.settle();
        const [call, nth] = at.split('#');
        const dying = openSpace(s.memory, 8, 6, keeperFile(s.keeper),
            { stop: { at: call, nth: Number(nth ?? 1) } });
        assert.throws(()=>asOnAPage(()=>dying.space.close({ end: true })), STOPPED);
        s.identities.gone(dying.identity.id);
        assert.equal(s.space.close({ end: true }), true, 'ended by the live opening');
        assert.deepEqual([s.pages.figures().spaces, s.pages.figures().committed,
            s.pages.figures().unplaced, s.pages.free()], [0, 0, 0, s.pages.count],
        `stopped at ${at}: no page held, the space ended`);
    });
}

for (const at of ['pages.give#3', 'pages.met', 'pages.endSpace', 'pages.retake', 'pages.give#4'])
{
    test(`a space's end stopped at ${at}, a new space joining the account's words before it is`
        + ' resumed: the resumed end ends only its own space, the new one\'s charge and word'
        + ' intact', async()=>{
        const s = await spaceOf(8, 6);
        assert.equal(s.space.map(0, 3 * F), 'ok');
        const [call, nth] = at.split('#');
        const dying = openSpace(s.memory, 8, 6, keeperFile(s.keeper),
            { stop: { at: call, nth: Number(nth ?? 1) } });
        assert.throws(()=>asOnAPage(()=>dying.space.close({ end: true })), STOPPED);
        s.identities.gone(dying.identity.id);
        // The lowest word free: the one the end freed, where it got that far.
        const fresh = s.pages.joinSpace();
        s.pages.joined(fresh);
        s.pages.hold(fresh, 1);
        assert.equal(s.pages.commit(fresh, 2), true);
        assert.equal(s.space.close({ end: true }), true, 'the end resumed and done');
        assert.equal(s.pages.commit(fresh, 1), true, 'the new space charged as one open');
        assert.deepEqual([s.pages.heldBy(fresh), s.pages.figures().committed], [1, 3],
            `stopped at ${at}: the new space's count and charge intact`);
        s.pages.hold(fresh, -1);
        s.pages.endSpace(fresh);
        assert.deepEqual([s.pages.figures().spaces, s.pages.figures().committed,
            s.pages.figures().unplaced, s.pages.free()], [0, 0, 0, s.pages.count]);
    });
}

test('a space\'s end with pins outstanding refuses before it changes anything; the pins'
    + ' released, the close again ends it', async()=>{
    const s = await spaceOf(8, 6);
    assert.equal(s.space.map(0, 3 * F), 'ok');
    s.write(F + 5, 9);
    assert.equal(s.space.pin(F, F), 'ok');
    const before = s.space.figures();
    assert.throws(()=>s.space.close({ end: true }),
        /^Error: frames: the space cannot end with 1 pins on its frames: release them/);
    assert.deepEqual(s.space.figures(), before, 'nothing changed');
    assert.equal(s.read(F + 5), 9, 'the opening still open, the frame still there');
    assert.equal(s.space.release(F, F), true);
    assert.equal(s.space.close({ end: true }), true);
    assert.deepEqual([s.pages.figures().spaces, s.pages.figures().committed, s.pages.free()],
        [0, 0, s.pages.count], 'ended, every page back');
});

test('releaseAll lets go of every pin on the space, whichever opening took it and however often,'
    + ' a gone one\'s too; the frames stay as they were, and the space then ends', async()=>{
    const s = await spaceOf(64, 24);
    const other = openSpace(s.memory, 64, 24, keeperFile(s.keeper));
    assert.equal(s.space.map(0, 20 * F), 'ok');
    assert.equal(s.space.map(40 * F, 4 * F), 'ok');
    s.write(41 * F + 3, 7);
    // Pins over many frames, some pinned again, some by an opening said gone after.
    assert.equal(s.space.pin(0, 20 * F), 'ok');
    assert.equal(s.space.pin(3 * F, 5 * F), 'ok');
    assert.equal(other.space.pin(40 * F, 4 * F), 'ok');
    assert.equal(other.space.pin(41 * F, 1), 'ok');
    s.identities.gone(other.identity.id);
    assert.equal(s.space.figures().pinsAtGone, 30);
    const before = { taken: s.taken(), committed: s.pages.figures().committed,
        releases: s.space.figures().releases, resident: s.space.figures().resident };
    assert.equal(s.space.releaseAll(), 30, 'every pin, counted once');
    const after = s.space.figures();
    assert.deepEqual([after.pinsNow, after.pinned, after.releases - before.releases],
        [0, 0, 30], 'none left, each counted as a release');
    assert.deepEqual([s.taken(), s.pages.figures().committed, after.resident],
        [before.taken, before.committed, before.resident], 'the frames, pages and charge kept');
    whole(s, 'every pin let go of');
    assert.equal(s.read(41 * F + 3), 7);
    assert.equal(s.space.evictNow(0, 64 * F), 24, 'evictable again');
    assert.equal(s.space.releaseAll(), 0, 'none: nothing');
    assert.equal(s.space.release(0, F), false, 'nothing left to release');
    assert.equal(s.space.close({ end: true }), true);
    assert.deepEqual([s.pages.figures().committed, s.pages.free()], [0, s.pages.count],
        'ended, every page back');
    s.keeper.close();
});

test('releaseAll revokes every debug view still handed out', async()=>{
    const s = await spaceOf(4, 4, { debug: true });
    s.space.map(0, 2 * F);
    const one = /** @type {Uint8Array[]} */ (s.space.view(0, 16));
    const two = /** @type {Uint8Array[]} */ (s.space.view(F, 16));
    const again = /** @type {Uint8Array[]} */ (s.space.view(0, 16));
    assert.equal(s.space.releaseAll(), 3);
    for (const pieces of [one, two, again])
    {
        assert.throws(()=>pieces[0][3], TypeError);
    }
    s.keeper.close();
});

for (const [call, back] of /** @type {const} */ ([
    ['map', (/** @type {any} */ s)=>s.space.map(4 * F, 2 * F)],
    ['source', (/** @type {any} */ s)=>s.space.source(4 * F, 2 * F, fileSource().source)],
]))
{
    test(`a ${call} whose charge meets the account's lock held by a live thread throws`
        + ' LockHeld, the frames\' lock let go of and every page it took given back', async()=>{
        const s = await spaceOf(8, 6);
        // The memory grown and the chunk's state page taken: only the charge takes the lock.
        assert.equal(s.space.map(0, 4 * F), 'ok');
        assert.equal(s.space.unmap(0, 4 * F), true);
        const free = s.pages.free();
        const account = new Int32Array(s.memory.buffer, 0, 1);
        Atomics.store(account, 0, s.identities.join().id);
        assert.throws(()=>back(s), LockHeld);
        assert.deepEqual([s.space.figures().lockedBy, s.pages.figures().unplaced, s.pages.free()],
            [0, 0, free], 'nothing held');
        Atomics.store(account, 0, 0);
        assert.equal(back(s), 'ok', 'once let go of, the same call goes on');
        whole(s, `after the ${call}`);
    });
}

test('a repair says the commit charge under the frames\' lock: a map another opening makes'
    + ' after its walk is charged, not overwritten by the count it walked', async()=>{
    const s = await spaceOf(8, 6);
    assert.equal(s.space.map(0, 2 * F), 'ok');
    const dead = openSpace(s.memory, 8, 6, keeperFile(s.keeper));
    assert.equal(dead.space.map(2 * F, F), 'ok');
    const other = openSpace(s.memory, 8, 6, keeperFile(s.keeper));
    const gone = s.pages.gone;
    let mapped = false;
    // The repair's next step after its walk: another thread maps there.
    replacing(s.pages, 'gone', (/** @type {[number, any]} */ ...args)=>{
        if (!mapped)
        {
            mapped = true;
            assert.equal(other.space.map(4 * F, 2 * F), 'ok');
        }
        return gone(...args);
    }, ()=>s.space.gone(dead.identity.id));
    assert.ok(mapped);
    assert.equal(s.space.figures().backed, 5);
    whole(s, 'the charge is every frame backed');
});

/**
 * The parts of an opening of a space of `frames` over `ram` pages in `memory`, its
 * frames not opened yet: `open()` opens them, making the head where it is not.
 *
 * @param {WebAssembly.Memory} memory @param {number} frames @param {number} ram
 */
const partsOf = (memory, frames, ram)=>{
    const { identitiesAt, quietAt, tableAt, stateAt } = layoutOf(frames, ram);
    const identities = openIdentities({ memory, at: identitiesAt, count: SLOTS, boundMs: 5 });
    const joined = identities.join();
    const pages = openPages({ memory, at: 0, first: FIRST_PAGE, count: accountOf(frames, ram),
        identity: joined });
    const quiet = openQuiet({ memory, at: quietAt, slots: SLOTS, identity: joined });
    const table = new Uint32Array(memory.buffer, tableAt, frames);
    closeTable(table);
    return { identities, identity: joined, pages, stateAt,
        open: ()=>openFrames({ memory, table, at: stateAt, nullFrame: NULL_FRAME, pages,
            quiet }) };
};

/**
 * Runs `work`, every change by Atomics from the `stop`-th on throwing, as a thread
 * terminated there makes none: whether it was stopped.
 *
 * @param {number} stop @param {() => void} work
 */
const stoppedAfter = (stop, work)=>{
    const names = /** @type {const} */ (['store', 'add', 'sub', 'and', 'or', 'exchange',
        'compareExchange']);
    const real = Object.fromEntries(names.map(name=>[name, /** @type {any} */ (Atomics)[name]]));
    const STOP = new Error('stopped');
    let changes = 0;
    for (const name of names)
    {
        /** @type {any} */ (Atomics)[name] = (/** @type {any[]} */ ...args)=>{
            if (++changes >= stop)
            {
                throw STOP;
            }
            return real[name](...args);
        };
    }
    try
    {
        work();
        return false;
    }
    catch (e){
        if (e !== STOP)
        {
            throw e;
        }
        return true;
    }
    finally
    {
        Object.assign(Atomics, real);
    }
};

test('a space\'s head whose maker stopped after any change of its making, said gone, is made'
    + ' by the next open: one space joined, no word left to the maker', ()=>{
    for (let stop = 1; ; stop++)
    {
        const memory = memoryFor(8, 6);
        const dying = partsOf(memory, 8, 6);
        if (!stoppedAfter(stop, ()=>dying.open()))
        {
            assert.ok(stop > 1, 'the open made no change to stop after');
            break;
        }
        const said = `stopped at change ${stop}`;
        dying.identities.gone(dying.identity.id);
        const next = openSpace(memory, 8, 6, null);
        assert.equal(next.space.map(0, F), 'ok', said);
        assert.equal(next.pages.figures().spaces, 1, `${said}: one space`);
        assert.equal(next.pages.unjoin(dying.identity.id), 0, `${said}: none left joining`);
        assert.equal(next.space.close({ end: true }), true, said);
        assert.deepEqual([next.pages.figures().spaces, next.pages.free()],
            [0, next.pages.count], `${said}: ended, every page back`);
    }
});

test('an open that finds the head being made by a live thread is LockHeld within the bound,'
    + ' and makes it once the maker is said gone', ()=>{
    const memory = memoryFor(8, 6);
    const dying = partsOf(memory, 8, 6);
    // Its making's lock taken, the rest not done.
    assert.ok(stoppedAfter(2, ()=>dying.open()));
    const started = performance.now();
    assert.throws(()=>openSpace(memory, 8, 6, null), LockHeld);
    const waited = performance.now() - started;
    assert.ok(waited >= GONE_BOUND_MS && waited < 3 * GONE_BOUND_MS,
        `LockHeld after ${waited.toFixed(0)} ms`);
    dying.identities.gone(dying.identity.id);
    const next = openSpace(memory, 8, 6, null);
    assert.equal(next.space.map(0, F), 'ok');
    assert.deepEqual([next.pages.figures().spaces, next.space.figures().locksBroken], [1, 1]);
});

test('an open refused as every space of the account is taken leaves the head unmade, and the'
    + ' next open makes it', ()=>{
    const memory = memoryFor(8, 6);
    const host = partsOf(memory, 8, 6);
    const taken = Array.from({ length: host.pages.spaces }, ()=>host.pages.joinSpace());
    assert.throws(()=>openSpace(memory, 8, 6, null), /all 64 spaces of frames/);
    assert.equal(new Int32Array(memory.buffer, host.stateAt, 1)[0], 0, 'its count not said');
    for (const space of taken)
    {
        host.pages.endSpace(space);
    }
    const next = openSpace(memory, 8, 6, null);
    assert.equal(next.space.map(0, F), 'ok');
    assert.equal(next.pages.figures().spaces, 1);
});

test('a map whose pages, taken one at a time, meet the grow lock held by a live thread throws'
    + ' LockHeld and gives back the pages it took before', async()=>{
    const s = await spaceOf(8, 6);
    // Frames 0-3 and 6 on the account's pages 1-5 after the state page, the memory grown to
    // them; frame 1's page a hole. Frames 4 and 5 find no run: one page, then one past the
    // memory, which grows under the lock.
    assert.equal(s.space.map(0, 4 * F), 'ok');
    assert.equal(s.space.map(6 * F, F), 'ok');
    assert.equal(s.space.unmap(F, F), true);
    const free = s.pages.free();
    const account = new Int32Array(s.memory.buffer, 0, 1);
    Atomics.store(account, 0, s.identities.join().id);
    assert.throws(()=>s.space.map(4 * F, 2 * F), LockHeld);
    assert.deepEqual([s.space.figures().lockedBy, s.pages.figures().unplaced, s.pages.free()],
        [0, 0, free], 'nothing held');
    Atomics.store(account, 0, 0);
    assert.equal(s.space.map(4 * F, 2 * F), 'ok');
    whole(s, 'after the map');
});

test('an unmap while a live thread holds the account\'s lock gives its charge back at once, never'
    + ' waiting: the charge is the frames backed, the frames\' lock free', async()=>{
    const s = await spaceOf(8, 6);
    assert.equal(s.space.map(0, 3 * F), 'ok');
    const account = new Int32Array(s.memory.buffer, 0, 1);
    Atomics.store(account, 0, s.identities.join().id);
    const started = performance.now();
    assert.equal(s.space.unmap(0, 2 * F), true);
    assert.ok(performance.now() - started < 500, 'no wait for the lock');
    assert.deepEqual([s.pages.figures().committed, s.space.figures().backed], [1, 1],
        'the charge is the one frame still backed');
    assert.equal(s.space.figures().lockedBy, 0, 'the frames\' lock free');
    Atomics.store(account, 0, 0);
    assert.equal(s.space.map(4 * F, F), 'ok', 'the space goes on');
    whole(s, 'after the unmap');
});

test('every section of the frames runs under `locked`: no bare lock() or unlock() past it',
    async()=>{
        const { readFile } = await import('node:fs/promises');
        const source = await readFile(new URL('./frames.js', import.meta.url), 'utf8');
        const body = source.slice(source.indexOf('const locked = (work, a, b, c)=>{'));
        const definition = body.slice(0, body.indexOf('\n    };') + 7);
        const rest = source.replace(definition, '');
        assert.deepEqual([...definition.matchAll(/\b(un)?lock\(\);/g)].length, 2,
            'locked takes and lets go of the lock');
        const bare = rest.split('\n').map((line, at)=>[at + 1, line])
            .filter(([, line])=>/(^|[^.\w])(un)?lock\(\);/.test(/** @type {string} */ (line)));
        assert.deepEqual(bare, [], 'a section with a bare lock()/unlock()');
    });

test('a maker stopped between taking its space word and recording it leaves that one word taken'
    + ' until the head is opened again, and that open frees it', ()=>{
    const memory = memoryFor(8, 6);
    const dying = partsOf(memory, 8, 6);
    // Its making's lock (1), its ceiling (2), the account's lock, the word's epoch, the word
    // and the lock let go of (3 to 6): stopped at the record (7).
    assert.ok(stoppedAfter(7, ()=>dying.open()));
    dying.identities.gone(dying.identity.id);
    const host = partsOf(memory, 8, 6);
    /** How many spaces could be joined now, each given back after. */
    const free = ()=>{
        const joined = [];
        for (;;)
        {
            try
            {
                joined.push(host.pages.joinSpace());
            }
            catch {
                break;
            }
        }
        joined.forEach(space=>host.pages.endSpace(space));
        return joined.length;
    };
    assert.equal(free(), host.pages.spaces - 1, 'one word taken, recorded nowhere');
    assert.equal(new Int32Array(memory.buffer, host.stateAt, 16)[10], 0, 'the head records none');
    const next = openSpace(memory, 8, 6, null);
    assert.equal(next.pages.figures().spaces, 1);
    assert.equal(free(), host.pages.spaces - 1, 'the open freed it and took one of its own');
    assert.equal(next.space.close({ end: true }), true);
    assert.equal(free(), host.pages.spaces, 'every word free');
});

test('a thread fenced inside the frames\' lock, broken free of it and the lock taken by another,'
    + ' lets go of nobody\'s lock as its section unwinds', async()=>{
    const s = await spaceOf(8, 6);
    const x = openSpace(s.memory, 8, 6, keeperFile(s.keeper));
    const lockAt = layoutOf(8, 6).stateAt / 4 + 1;
    const words = new Int32Array(s.memory.buffer);
    // Inside its unmap's section, at the ticket of a page given back once quiet: said gone,
    // its lock broken and taken by X meanwhile, as another thread's repair and take would.
    const o = openSpace(s.memory, 8, 6, keeperFile(s.keeper), { before: { at: 'quiet.ticket',
        run: ()=>{
            assert.equal(Atomics.load(words, lockAt), o.identity.id, 'inside the lock');
            s.identities.fence(o.identity.id);
            Atomics.store(words, lockAt, x.identity.id);
        } } });
    assert.equal(o.space.map(2 * F, F), 'ok');
    assert.throws(()=>o.space.unmap(2 * F, F), Fenced);
    assert.equal(Atomics.load(words, lockAt), x.identity.id, 'X\'s lock still X\'s');
    Atomics.store(words, lockAt, 0);
    s.identities.gone(o.identity.id);
    whole(s, 'the zombie said gone');
});

test('a gone of a live opening fences it before its repair: the opening, racing on, changes'
    + ' nothing once the repair has walked its frames', async()=>{
    const base = await spaceOf(8, 6);
    const x = openSpace(base.memory, 8, 6, keeperFile(base.keeper));
    // After the frames' repair, as the account's begins: X maps where it may, as a live
    // thread would between the two.
    /** @type {unknown} */
    let raced = null;
    const s = openSpace(base.memory, 8, 6, keeperFile(base.keeper), { before: { at: 'pages.gone',
        run: ()=>{
            try
            {
                raced = x.space.map(5 * F, F);
            }
            catch (e){
                raced = e;
            }
        } } });
    s.space.gone(x.identity.id);
    assert.ok(raced instanceof Fenced, `X refused after the repair, not ${String(raced)}`);
    assert.equal(base.space.figures().mapped, 0, 'nothing mapped behind the repair');
    s.identities.gone(x.identity.id);
    whole(base, 'X said gone');
});

test('a fault on a frame let go of (zero) that another thread unmaps before it is given a page'
    + ' backs nothing: the frame stays unmapped', async()=>{
    let races = 0;
    for (const at of ['pages.take', 'pages.takeAt', 'pages.takeRun'])
    {
        const s = await spaceOf(8, 6);
        assert.equal(s.space.map(3 * F, F), 'ok');
        assert.equal(s.space.discard(3 * F, F), 1);
        let raced = false;
        // Between the fault's look at the frame and its page: the other thread unmaps it.
        const o = openSpace(s.memory, 8, 6, keeperFile(s.keeper), { before: { at,
            run: ()=>{
                if (!raced)
                {
                    raced = true;
                    assert.equal(s.space.unmap(3 * F, F), true);
                }
            } } });
        const answer = o.space.fault(3);
        if (!raced)
        {
            continue;
        }
        races++;
        assert.ok(answer === 'ok' || answer === 'real', `${at}: ${answer}`);
        assert.equal(o.space.fault(3), 'real', `${at}: unmapped, so a real fault`);
        assert.equal(s.space.figures().backed, 0, `${at}: nothing backed behind the unmap`);
        s.space.settle();
        whole(s, at);
    }
    assert.ok(races > 0, 'the race was made');
});
