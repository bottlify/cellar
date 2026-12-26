/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The commit charge: every frame backed that may hold its program's own bytes -
 * mapped, resident or on the disk, or a source's frame it may write or made its
 * own - is charged on its account, against a limit of the hot pages and the page
 * file's room; a source's clean frame is not, as its source makes it again. A map
 * or an `own` that would pass it backs nothing and says so; an unmap gives the
 * charge back; a discard and an offer keep it.
 */

import assert from 'node:assert/strict';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { asOnAPage, test } from './test.fixture.js';
import { FRAME_BYTES, FRAME_CHECK, FRAME_CLOSED, frameBits, isUnmapped,
    markFrameClosed } from './frame-table.js';
import { NULL_FRAME, fileByte, fileSource, keeperFile, layoutOf, openSpace, spaceOf,
    whole } from './frames.fixture.js';
import { throughBound } from './frames-stop.fixture.js';
import { LockHeld } from './identity.js';

const F = FRAME_BYTES;

test('frames map up to the commit limit, on the disk as well as hot; one more backs nothing,'
    + ' failed and counted', async()=>{
    // Four pages of RAM, a limit of six frames: two of them must live in the page file.
    const s = await spaceOf(16, 4, { limit: 6 });
    assert.equal(s.space.map(0, 6 * F), 'ok');
    for (let frame = 0; frame < 6; frame++)
    {
        s.write(frame * F + 1, 10 + frame);
    }
    assert.ok(s.space.figures().onDisk + s.space.figures().evicting
        + s.space.figures().writing >= 2, 'two at least out of the RAM');
    assert.equal(s.space.figures().pages.committed, 6, 'on the disk or hot, each charged');
    assert.equal(s.space.map(6 * F, F), 'failed');
    assert.equal(s.space.figures().overCommit, 1);
    assert.ok(isUnmapped(s.table, 6, NULL_FRAME), 'the frame not backed');
    // A map that would pass it by one backs none of its frames.
    assert.equal(s.space.unmap(5 * F, F), true);
    assert.equal(s.space.map(5 * F, 2 * F), 'failed', 'two asked, one in the limit');
    assert.equal(s.space.figures().overCommit, 2);
    assert.ok(isUnmapped(s.table, 5, NULL_FRAME) && isUnmapped(s.table, 6, NULL_FRAME));
    assert.equal(s.space.figures().pages.committed, 5);
    for (let frame = 0; frame < 5; frame++)
    {
        assert.equal(s.read(frame * F + 1), 10 + frame, `frame ${frame} kept`);
    }
});

test('a frame with a page its program closed has that said when its own page comes at last:'
    + ' one deferred, one discarded', async()=>{
    const s = await spaceOf(16, 4);
    const closed = (/** @type {number} */ frame)=>frameBits(s.table, frame)
        & (FRAME_CHECK | FRAME_CLOSED);
    assert.equal(s.space.map(0, F, { deferred: true }), 'ok');
    assert.equal(s.space.map(F, F), 'ok');
    assert.equal(s.space.discard(F, F), 1);
    for (const frame of [0, 1])
    {
        s.space.locked(()=>markFrameClosed(s.table, NULL_FRAME, frame, true));
        assert.equal(s.space.fault(frame), 'ok');
        assert.equal(closed(frame), FRAME_CHECK | FRAME_CLOSED, `frame ${frame}`);
        s.space.locked(()=>markFrameClosed(s.table, NULL_FRAME, frame, false));
        assert.equal(closed(frame), 0, 'and opened as any');
    }
});

test('an unmap gives the charge back; a discard and an offer keep it', async()=>{
    const s = await spaceOf(16, 4, { limit: 3 });
    assert.equal(s.space.map(0, 3 * F), 'ok');
    assert.equal(s.space.discard(0, F), 1);
    assert.equal(s.space.figures().pages.committed, 3, 'discarded: still backed');
    assert.equal(s.space.map(3 * F, F), 'failed', 'so no room for one more');
    assert.equal(s.space.offer(F, F), 1);
    assert.equal(s.space.map(4 * F, F), 'failed', 'offered: still backed, the RAM free or not');
    assert.equal(s.space.figures().pages.committed, 3);
    assert.equal(s.space.unmap(0, F), true);
    assert.equal(s.space.figures().pages.committed, 2, 'unmapped: given back');
    assert.equal(s.space.map(3 * F, F), 'ok');
    assert.equal(s.space.figures().pages.committed, 3);
});

test('a source charges only the frames that come to hold its program\'s own bytes: a clean'
    + ' one nothing, one it may write at its fill, one made its own at `own`', async()=>{
    const s = await spaceOf(16, 4, { limit: 2 });
    const { source } = fileSource(frame=>frame === 1);
    assert.equal(s.space.source(0, 3 * F, source), 'ok');
    assert.equal(s.space.figures().pages.committed, 0, 'clean until written or made its own');
    assert.equal(s.read(1), fileByte(0, 1));
    assert.equal(s.space.figures().pages.committed, 0, 'filled clean: its source makes it again');
    assert.equal(s.read(F + 1), fileByte(1, 1));
    assert.equal(s.space.figures().pages.committed, 1, 'writable: its own from its fill');
    assert.equal(s.space.map(8 * F, F), 'ok');
    assert.equal(s.space.own(2 * F, F), 0, 'past the limit: not made its own');
    assert.equal(s.space.figures().overCommit, 1);
    assert.equal(s.space.unmap(8 * F, F), true);
    assert.equal(s.space.own(2 * F, F), 1);
    assert.equal(s.space.figures().pages.committed, 2);
    assert.equal(s.space.discard(0, 3 * F), 2, 'the two filled');
    assert.equal(s.space.figures().pages.committed, 1, 'its writes let go of: clean again,'
        + ' the frame made its own still charged');
    assert.equal(s.space.unmap(0, 3 * F), true);
    assert.equal(s.space.figures().pages.committed, 0);
});

test('a map deferred charges its frames now and gives each its zeroed page at its first access:'
    + ' no page until a frame is touched, then one, reading zeros', async()=>{
    const s = await spaceOf(16, 4, { limit: 6 });
    // A page written and given back first, so the page the touch gets is one given before.
    assert.equal(s.space.map(15 * F, F), 'ok');
    for (let at = 0; at < F; at += 4096)
    {
        s.write(15 * F + at, 0xaa);
    }
    assert.equal(s.space.unmap(15 * F, F), true);
    s.space.settle();
    assert.equal(s.taken(), 0, 'given back');
    assert.equal(s.space.map(0, 5 * F, { deferred: true }), 'ok');
    assert.equal(s.space.figures().pages.committed, 5, 'all five charged at the map');
    assert.equal(s.space.figures().backed, 5);
    assert.equal(s.taken(), 0, 'no page taken for any');
    for (let frame = 0; frame < 5; frame++)
    {
        assert.ok(!isUnmapped(s.table, frame, NULL_FRAME), `frame ${frame} backed`);
    }
    assert.equal(s.read(2 * F + 4096 * 3), 0, 'the first access reads zeros');
    assert.equal(s.taken(), 1, 'one page, the touched frame\'s');
    for (let at = 0; at < F; at += 4096)
    {
        assert.equal(s.read(2 * F + at), 0, `byte ${at} of it zero`);
    }
    assert.equal(s.taken(), 1);
    assert.equal(s.space.figures().pages.committed, 5, 'a fault charges nothing more');
    // A map, deferred or not, of frames backed already backs none again.
    assert.equal(s.space.map(0, 5 * F, { deferred: true }), 'ok');
    assert.equal(s.space.figures().pages.committed, 5);
    assert.equal(s.taken(), 1);
    assert.equal(s.space.unmap(0, 5 * F), true);
    assert.equal(s.space.figures().pages.committed, 0, 'its unmap gives the charge back');
});

test('a map deferred past the commit limit is refused at the map: failed, counted, nothing'
    + ' backed', async()=>{
    const s = await spaceOf(16, 4, { limit: 6 });
    assert.equal(s.space.map(0, 5 * F, { deferred: true }), 'ok');
    assert.equal(s.space.map(5 * F, 2 * F, { deferred: true }), 'failed', 'seven asked of six');
    assert.equal(s.space.figures().overCommit, 1);
    assert.ok(isUnmapped(s.table, 5, NULL_FRAME) && isUnmapped(s.table, 6, NULL_FRAME));
    assert.equal(s.space.figures().pages.committed, 5);
    assert.equal(s.space.map(5 * F, 2 * F), 'failed', 'a map that gives pages now: the same');
    assert.equal(s.space.figures().overCommit, 2);
    assert.equal(s.space.map(5 * F, F, { deferred: true }), 'ok');
    assert.equal(s.taken(), 0);
    assert.throws(()=>s.space.map(8 * F, F, /** @type {any} */ ({ deferred: 1 })),
        /a map's deferred of 1: a boolean/);
});

test('the frames a map deferred charged up to the limit each get their page at the first'
    + ' access, the RAM full: room made by the page file the limit counted', async()=>{
    // Four pages of RAM, a limit of eight: four of the eight must go to the page file.
    const s = await spaceOf(16, 4, { limit: 8 });
    assert.equal(s.space.map(0, 8 * F, { deferred: true }), 'ok');
    assert.equal(s.taken(), 0);
    for (let frame = 0; frame < 8; frame++)
    {
        assert.equal(s.read(frame * F + 9), 0, `frame ${frame} zero at its first access`);
        s.write(frame * F + 9, 30 + frame);
    }
    assert.ok(s.taken() <= 4, 'the RAM\'s four pages at most');
    for (let frame = 0; frame < 8; frame++)
    {
        assert.equal(s.read(frame * F + 9), 30 + frame, `frame ${frame} kept`);
    }
    assert.equal(s.space.figures().refused, 0, 'no fault refused for room');
    assert.equal(s.space.figures().pages.committed, 8);
});

for (const at of ['take', 'charge'])
{
    test(`a fill whose ${at} meets the account's lock held by a live thread throws LockHeld with`
        + ' nothing half done: no frame left being filled, every page taken given back; the same'
        + ' access goes on once the lock is let go of', async()=>{
        const s = await spaceOf(8, 6);
        const { source, counts } = fileSource(()=>true);
        assert.equal(s.space.source(0, 2 * F, source), 'ok');
        if (at === 'charge')
        {
        // The memory grown first: only the charge takes the account's lock.
            assert.equal(s.space.map(2 * F, 2 * F), 'ok');
            assert.equal(s.space.unmap(2 * F, 2 * F), true);
        }
        const free = s.pages.free();
        const account = new Int32Array(s.memory.buffer, 0, 1);
        Atomics.store(account, 0, s.identities.join().id);
        assert.throws(()=>s.space.pin(0, 2 * F), LockHeld);
        assert.deepEqual([s.space.figures().restoring, s.space.figures().lockedBy, s.pages.free(),
            s.pages.figures().unplaced], [0, 0, free, 0], 'nothing held');
        Atomics.store(account, 0, 0);
        assert.equal(s.read(F + 3), fileByte(1, 3), 'the access again');
        assert.equal(s.read(3), fileByte(0, 3));
        assert.equal(counts.fills >= 2, true);
        assert.equal(s.space.figures().pages.committed, 2);
        whole(s, 'after the fill');
    });
}

test('a writable fill charged while another thread repairs the space keeps its charge: the'
    + ' charge and the frame\'s state change in one step the repair cannot come between',
async()=>{
    const s = await spaceOf(8, 6, { limit: 4 });
    const { source } = fileSource(()=>true);
    const dead = openSpace(s.memory, 8, 6, keeperFile(s.keeper));
    let repaired = false;
    const filler = openSpace(s.memory, 8, 6, keeperFile(s.keeper), { after: { at: 'pages.commit',
        run: ()=>{
            // Another opening says a thread gone the moment the charge is taken.
            try
            {
                s.space.gone(dead.identity.id);
                repaired = true;
            }
            catch {
                // The frames' lock held by the filler: the repair comes after it.
            }
        } } });
    assert.equal(filler.space.source(0, F, source), 'ok');
    assert.equal(s.space.source(0, F, source), 'ok');
    assert.equal(filler.space.fault(0), 'ok');
    if (!repaired)
    {
        s.space.gone(dead.identity.id);
    }
    const figures = s.space.figures();
    assert.equal(figures.pages.committed, figures.backed - figures.uncharged,
        'the charge as the frames say');
    assert.equal(figures.pages.committed, 1);
    assert.equal(s.space.unmap(0, F), true);
    assert.equal(s.space.figures().pages.committed, 0);
});

for (const at of ['take', 'fill'])
{
    test(`a read whose ${at} meets the account's lock while another live thread holds the frames'`
        + ' lock: its frames are not left being read - once both are let go of, nothing is'
        + ' being read, no page held for them, and the access goes on', async()=>{
        const s = await spaceOf(8, 6);
        // The memory grown and the chunk's state page taken: only what is asked takes a lock.
        assert.equal(s.space.map(2 * F, 2 * F), 'ok');
        assert.equal(s.space.unmap(2 * F, 2 * F), true);
        const free = s.pages.free();
        const account = new Int32Array(s.memory.buffer, 0, 1);
        const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
        const holders = [s.identities.join().id, s.identities.join().id];
        // Both locks taken by other threads at once, where the read takes pages or fills.
        const take = ()=>{
            Atomics.store(account, 0, holders[0]);
            Atomics.store(lock, 1, holders[1]);
        };
        const reader = openSpace(s.memory, 8, 6, keeperFile(s.keeper), at === 'take'
            ? { before: { at: 'pages.takeGiven', run: take } } : {});
        const { source } = fileSource(()=>true);
        assert.equal(s.space.source(0, 2 * F, source), 'ok');
        /** @param {number} frame @param {Uint8Array} bytes */
        const fill = (frame, bytes)=>{
            take();
            return source.fill(frame, bytes);
        };
        const filling = { ...source, fill };
        assert.equal(reader.space.source(0, 2 * F, at === 'take' ? source : filling), 'ok');
        assert.throws(()=>throughBound(lock, ()=>reader.space.pin(0, 2 * F)), LockHeld);
        Atomics.store(account, 0, 0);
        Atomics.store(lock, 1, 0);
        assert.equal(s.read(F + 3), fileByte(1, 3), 'the access again');
        assert.equal(s.read(3), fileByte(0, 3));
        assert.deepEqual([s.space.figures().restoring, s.pages.figures().unplaced], [0, 0]);
        assert.equal(s.pages.free(), free - 2, 'the two frames\' pages alone');
        whole(s, `after the ${at}`);
    });
}

/**
 * Both locks taken by other live threads - the account's and the frames' - and the
 * function that lets both go.
 *
 * @param {Awaited<ReturnType<typeof spaceOf>>} s @param {number} [frames] @param {number} [ram]
 */
const bothLocks = (s, frames = 8, ram = 6)=>{
    const account = new Int32Array(s.memory.buffer, 0, 1);
    const lock = new Int32Array(s.memory.buffer, layoutOf(frames, ram).stateAt, 2);
    const holders = [s.identities.join().id, s.identities.join().id];
    return {
        lock, take: ()=>{
            Atomics.store(account, 0, holders[0]);
            Atomics.store(lock, 1, holders[1]);
        },
        free: ()=>{
            Atomics.store(account, 0, 0);
            Atomics.store(lock, 1, 0);
        },
    };
};

test('a read back from the page file after lock contention retains the bytes'
    + ' of both frames', async()=>{
    const s = await spaceOf(8, 6);
    assert.equal(s.space.map(0, 2 * F), 'ok');
    s.write(5, 41);
    s.write(F + 5, 42);
    assert.equal(s.space.evictNow(0, 2 * F), 2);
    s.space.settle();
    assert.equal(s.space.figures().onDisk, 2);
    const locks = bothLocks(s);
    const reader = openSpace(s.memory, 8, 6, keeperFile(s.keeper),
        { before: { at: 'pages.takeRun', run: locks.take } });
    assert.equal(throughBound(locks.lock, ()=>reader.space.pin(0, 2 * F)), 'ok');
    reader.space.release(0, 2 * F);
    locks.free();
    assert.equal(s.read(5), 41);
    assert.equal(s.read(F + 5), 42);
    whole(s, 'after contention');
});

test('a second read leaves the first filler its page through contention', async()=>{
    const s = await spaceOf(8, 6);
    // The memory grown and the chunk's state page taken first.
    assert.equal(s.space.map(2 * F, 2 * F), 'ok');
    assert.equal(s.space.unmap(2 * F, 2 * F), true);
    const locks = bothLocks(s);
    const second = openSpace(s.memory, 8, 6, keeperFile(s.keeper),
        { before: { at: 'pages.take', run: locks.take } });
    const { source } = fileSource();
    let raced = false;
    let completed = false;
    /** @param {number} frame @param {Uint8Array} bytes */
    const fill = (frame, bytes)=>{
        if (!raced)
        {
            raced = true;
            // While this filler writes its page: the frame let go of, read again by
            // another thread that has to wait to publish.
            assert.equal(s.space.discard(0, F), 1);
            completed = throughBound(locks.lock, ()=>second.space.fault(0)) === 'ok'
                && s.pages.taken(bytes.byteOffset / F);
            locks.free();
        }
        return source.fill(frame, bytes);
    };
    const first = openSpace(s.memory, 8, 6, keeperFile(s.keeper));
    assert.equal(first.space.source(0, F, { ...source, fill }), 'ok');
    assert.equal(second.space.source(0, F, source), 'ok');
    assert.equal(s.space.source(0, F, source), 'ok');
    first.space.fault(0);
    assert.ok(raced && completed);
    assert.equal(s.read(7), fileByte(0, 7));
    whole(s, 'after both reads');
});

test('a contended read finishes before settle, so room asked elsewhere is not later for ever',
    async()=>{
        const s = await spaceOf(8, 4);
        const { source } = fileSource();
        assert.equal(s.space.source(0, F, source), 'ok');
        const locks = bothLocks(s, 8, 4);
        const reader = openSpace(s.memory, 8, 4, keeperFile(s.keeper));
        /** @param {number} frame @param {Uint8Array} bytes */
        const fill = (frame, bytes)=>{
            locks.take();
            return source.fill(frame, bytes);
        };
        assert.equal(reader.space.source(0, F, { ...source, fill }), 'ok');
        assert.equal(throughBound(locks.lock, ()=>reader.space.fault(0)), 'ok');
        locks.free();
        assert.equal(s.space.figures().restoring, 0, 'read complete');
        // Every page taken by frames pinned: nothing to put out.
        let at = 2 * F;
        while (s.pages.free() > 0)
        {
            assert.equal(s.space.map(at, F), 'ok');
            assert.equal(s.space.pin(at, F), 'ok');
            at += F;
        }
        const answer = s.space.map(at, F);
        assert.ok(answer === 'ok' || answer === 'failed', `${answer}, not later`);
        assert.equal(s.space.figures().restoring, 0, 'no busy frame');
    });

test('a stale read returns its page after the lock becomes available', async()=>{
    const s = await spaceOf(8, 6);
    const { source } = fileSource();
    assert.equal(s.space.source(0, F, source), 'ok');
    const free = s.pages.free();
    const locks = bothLocks(s);
    const reader = openSpace(s.memory, 8, 6, keeperFile(s.keeper));
    /** @param {number} frame @param {Uint8Array} bytes */
    const fill = (frame, bytes)=>{
        // While it fills: the frame let go of by another thread, then both locks taken.
        s.space.discard(0, F);
        assert.equal(s.space.unmap(0, F), true);
        assert.equal(s.space.source(0, F, source), 'ok');
        locks.take();
        return source.fill(frame, bytes);
    };
    assert.equal(reader.space.source(0, F, { ...source, fill }), 'ok');
    assert.equal(throughBound(locks.lock, ()=>reader.space.fault(0)), 'later');
    locks.free();
    s.space.settle();
    assert.equal(s.pages.free(), free, 'its page given back');
    assert.equal(s.read(9), fileByte(0, 9));
    assert.equal(s.space.unmap(0, F), true);
    assert.equal(s.pages.free(), free);
    whole(s, 'after contention');
});

test('a settle that saw quiet for an earlier eviction waits for the replacement ticket', async()=>{
    const s = await spaceOf(8, 6);
    assert.equal(s.space.map(0, F), 'ok');
    s.write(7, 42);
    const slot = s.quiet.join();
    s.quiet.enter(slot);
    assert.equal(s.space.evictNow(0, F), 1);
    s.quiet.leave(slot);
    let changed = false;
    const replace = ()=>{
        if (!changed)
        {
            changed = true;
            s.quiet.enter(slot);
            assert.equal(s.read(7), 42);
            assert.equal(s.space.evictNow(0, F), 1);
        }
    };
    const other = openSpace(s.memory, 8, 6, keeperFile(s.keeper),
        { after: { at: 'quiet.passed', run: replace } });
    other.space.settle();
    assert.ok(changed);
    assert.equal(s.space.figures().evicting, 1, 'the second reader is still inside');
    s.quiet.leave(slot);
    s.space.settle();
    assert.equal(s.space.figures().evicting, 0);
    assert.equal(s.read(7), 42);
});

test('a busy frame answers later on a thread that cannot block', async()=>{
    const s = await spaceOf(8, 6);
    const { source } = fileSource();
    const waiting = openSpace(s.memory, 8, 6, null);
    let answer;
    assert.equal(s.space.source(F, F, { ...source, fill: (frame, bytes)=>{
        answer = asOnAPage(()=>waiting.space.fault(frame));
        return source.fill(frame, bytes);
    } }), 'ok');
    assert.equal(s.space.fault(1), 'ok');
    assert.equal(answer, 'later');
});

for (const action of ['discard', 'unmap'])
{
    for (const stale of [0, 1])
    {
        test(`${action} of frame ${stale} after a take leaves no unplaced page after contention`,
            async()=>{
                const s = await spaceOf(8, 6);
                const { source } = fileSource();
                assert.equal(s.space.source(0, 2 * F, source), 'ok');
                const free = s.pages.free();
                const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
                const holder = s.identities.join().id;
                const run = ()=>{
                    if (action === 'discard')
                    {
                        s.space.discard(stale * F, F);
                    }
                    else
                    {
                        assert.equal(s.space.unmap(stale * F, F), true);
                    }
                };
                const reader = openSpace(s.memory, 8, 6, keeperFile(s.keeper),
                    { after: { at: 'pages.takeRun', run } });
                assert.equal(reader.space.source(0, 2 * F, { ...source, fill: ()=>{
                    Atomics.store(lock, 1, holder);
                    return true;
                } }), 'ok');
                throughBound(lock, ()=>reader.space.pin(0, 2 * F));
                s.space.releaseAll();
                s.space.discard(0, 2 * F);
                Atomics.store(lock, 1, 0);
                s.space.settle();
                assert.equal(s.pages.figures().unplaced, 0);
                assert.equal(s.pages.free(), free);
                assert.equal(s.space.figures().restoring, 0);
                s.keeper.close();
            });
    }
}

test('own past the commit limit: refused, counted and the frame still its source\'s; with past,'
    + ' charged over it, kept through an eviction, given back at the unmap', async()=>{
    const s = await spaceOf(16, 4, { limit: 3 });
    const { source } = fileSource();
    assert.equal(s.space.source(8 * F, 2 * F, source), 'ok');
    assert.equal(s.read(8 * F), fileByte(8, 0));
    assert.equal(s.space.map(0, 3 * F, { deferred: true }), 'ok', 'the limit reached');
    assert.equal(s.space.own(8 * F, 1), 0);
    assert.equal(s.space.figures().overCommit, 1);
    assert.equal(s.space.own(8 * F, 1, { refusal: true }), -1, 'told apart, where asked');
    assert.equal(s.space.own(0, F, { refusal: true }), 0, 'from nothing to do');
    assert.equal(s.space.figures().owned, 0);
    assert.equal(s.space.figures().uncharged, 2, 'both the source\'s still');
    assert.equal(s.space.own(8 * F, 1, { past: true }), 1);
    assert.equal(s.space.figures().overCommit, 3, 'told');
    assert.equal(s.space.figures().pages.committed, 4, 'one over the three');
    s.write(8 * F, 0x5a);
    assert.equal(s.space.evictNow(8 * F, F), 1);
    s.space.settle();
    assert.equal(s.read(8 * F), 0x5a, 'kept');
    assert.equal(s.space.map(3 * F, F), 'failed', 'what can be refused is, all the more');
    assert.equal(s.space.unmap(8 * F, 2 * F), true);
    assert.equal(s.space.figures().pages.committed, 3);
});

test('the frames not charged asked as a number: the report\'s, on every opening, as a source\'s'
    + ' frames are mapped, filled, made the program\'s own and unmapped; nothing made', async()=>{
    const s = await spaceOf(8, 6);
    const peer = openSpace(s.memory, 8, 6, keeperFile(s.keeper));
    /** @param {number} expected @param {string} when */
    const are = (expected, when)=>{
        for (const { space } of [s, peer])
        {
            assert.equal(space.uncharged(), expected, when);
            assert.equal(space.figures().uncharged, expected, when);
        }
    };
    are(0, 'none');
    assert.equal(s.space.map(0, F), 'ok');
    are(0, 'a program\'s own frame is charged');
    assert.equal(s.space.source(F, 4 * F, { writable: ()=>false, fill: ()=>true }), 'ok');
    are(4, 'a source\'s frames');
    assert.equal(s.space.fault(1), 'ok');
    are(4, 'one filled is clean still');
    assert.equal(peer.space.own(F, 2 * F), 2);
    are(2, 'two made the program\'s own');
    assert.equal(s.space.unmap(2 * F, 2 * F), true);
    are(1, 'one of each unmapped');
    const made = await bytesPerCall(()=>{
        s.space.uncharged();
        return undefined;
    }, { empty: ()=>undefined });
    assert.ok(made < 1, `${made} bytes a call: ${allocatedWhere()}`);
    peer.space.close();
    s.keeper.close();
});
