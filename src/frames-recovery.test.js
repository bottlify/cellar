/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { replacing, test } from './test.fixture.js';
import { serveWhileWaiting } from './bell.js';
import { FRAME_BYTES as F, placeOf } from './frame-table.js';
import { NULL_FRAME, closeTable, fileSource, keeperFile, layoutOf, openSpace,
    spaceOf } from './frames.fixture.js';
import { memoryFor, readByte, writeByte } from './frames-space.fixture.js';
import { RoomRefused } from './pages.js';
import { openFrames } from './frames.js';
import { endingAfter } from './frames-stop.fixture.js';
import { GONE_BOUND_MS, LockHeld } from './identity.js';

/** @param {number} count @param {number} rounds */
const longRead = async(count, rounds)=>{
    const { memory, identities, space, pages, keeper } = await spaceOf(count, count);
    const lock = new Int32Array(memory.buffer, layoutOf(count, count).stateAt, 2);
    const holder = identities.join().id;
    let served = 0;
    let ticks = 0;
    const size = count * F;
    assert.equal(space.source(0, size, { writable: ()=>false, fill: frame=>{
        if (frame === 0)
        {
            ticks = 2;
            Atomics.store(lock, 1, holder);
        }
        return true;
    } }), 'ok');
    const remove = serveWhileWaiting(()=>{
        if (Atomics.compareExchange(lock, 1, holder, 0) === holder)
        {
            served++;
        }
    });
    try
    {
        for (let i = 0; i < rounds; i++)
        {
            let time = performance.now();
            try
            {
                const result = replacing(performance, 'now', ()=>{
                    if (ticks > 0)
                    {
                        time += GONE_BOUND_MS + 1;
                        ticks--;
                    }
                    return time;
                }, ()=>space.pin(0, size));
                assert.equal(result, 'ok');
                space.release(0, size);
            }
            catch (e){
                // Exercise end even on an implementation that abandoned the run.
                if (!(e instanceof LockHeld))
                {
                    throw e;
                }
                Atomics.store(lock, 1, 0);
            }
            space.settle();
            space.discard(0, size);
            space.settle();
        }
    }
    finally
    {
        remove();
    }
    assert.equal(space.close({ end: true }), true);
    assert.equal(pages.free(), pages.count);
    assert.equal(served, rounds);
    keeper.close();
};

test('a pin of 257 frames waits through contention and returns every page at end',
    ()=>longRead(257, 1));
test('repeated long pins serve the lock holder on every run', ()=>longRead(513, 16));

/** @param {number} rounds */
const reused = async rounds=>{
    const s = await spaceOf(8, 8);
    const { memory, pages, quiet, identities } = s;
    const meta = pages.take();
    assert.ok(meta);
    pages.placed(meta.page);
    const table = new Uint32Array(memory.buffer, meta.page * F, 8);
    closeTable(table);
    const other = openFrames({ memory, pages, quiet, table, at: meta.page * F + 64,
        nullFrame: NULL_FRAME });
    assert.equal(other.map(F, F), 'ok');
    assert.equal(s.space.source(0, F, fileSource().source), 'ok');
    const free = pages.free();
    for (let i = 0; i < rounds; i++)
    {
        const dead = openSpace(memory, 8, 8, null);
        let page = -1;
        dead.space.source(0, F, { writable: ()=>false, fill: (_, bytes)=>{
            page = bytes.byteOffset / F;
            if (i % 2)
            {
                s.space.discard(0, F);
                return true;
            }
            return false;
        } });
        // The last operation of pages.give clears the allocation hint.
        assert.ok(endingAfter(name=>page >= 0 && name === 'and', ()=>dead.space.fault(0)));
        assert.equal(pages.taken(page), false);
        assert.equal(other.map(0, F), 'ok');
        const owner = pages.framer(page);
        assert.ok(owner >= 0);
        identities.gone(dead.identity.id);
        s.space.settle();
        assert.equal(pages.framer(page), owner, 'the replacement still owns the page');
        assert.equal(other.unmap(0, F), true);
        other.settle();
        assert.equal(pages.free(), free);
    }
    assert.equal(other.close({ end: true }), true);
    pages.give(meta.page);
    assert.equal(s.space.close({ end: true }), true);
    assert.equal(pages.free(), pages.count);
    s.keeper.close();
};

test('a stopped failed fill cannot give another space its page twice', ()=>reused(1));
test('repeated failed and stale fills protect immediate cross-space reuse', ()=>reused(64));

for (const action of ['write', 'quiet'])
{
    test(`a stopped ${action} return cannot reclaim a new placement`, async()=>{
        const s = await spaceOf(8, 6);
        const { pages, space } = s;
        assert.equal(space.map(0, F), 'ok');
        const free = pages.free();
        const dead = openSpace(s.memory, 8, 6, keeperFile(s.keeper));
        const page = placeOf(s.table, 0) / F;
        const work = ()=>action === 'write' ? dead.space.evictNow(0, F) : dead.space.unmap(0, F);
        assert.ok(endingAfter(name=>name === 'and' && !pages.taken(page), work));
        const next = pages.takeAt(page, 1);
        assert.ok(next);
        pages.placed(page);
        s.identities.gone(dead.identity.id);
        space.settle();
        assert.equal(pages.free(), free);
        assert.equal(pages.taken(page), true);
        pages.give(page);
        assert.equal(space.close({ end: true }), true);
        s.keeper.close();
    });
}

for (const stops of [false, true])
{
    test(`a discarded write holds its page until the writer ${stops ? 'dies' : 'returns'}`,
        async()=>{
            const s = await spaceOf(4, 4);
            const dead = openSpace(s.memory, 4, 4, null);
            assert.equal(s.space.map(0, F), 'ok');
            s.write(0, 42);
            const page = placeOf(s.table, 0) / F;
            const file = keeperFile(s.keeper);
            let held = false;
            const writer = openSpace(s.memory, 4, 4, { ...file,
                evict: (name, view)=>{
                    assert.equal(s.space.discard(0, F), 1);
                    assert.equal(s.space.fault(0), 'ok');
                    s.identities.gone(dead.identity.id);
                    s.space.settle();
                    held = s.pages.taken(page) && view[0] === 42;
                    return !stops && file.evict(name, view);
                } });
            const write = ()=>writer.space.evictNow(0, F);
            if (stops)
            {
                assert.ok(endingAfter(()=>held, write));
                s.identities.gone(writer.identity.id);
                s.space.settle();
            }
            else
            {
                assert.equal(write(), 1);
            }
            assert.equal(held, true);
            assert.equal(s.pages.taken(page), false);
            assert.equal(s.read(0), 0);
            assert.equal(s.onDisk(), 0);
            s.keeper.close();
        });
}

test('the run clock waits for a stale writer after its frame moves', async()=>{
    /** @type {() => void} */
    let during = ()=>{};
    const s = await spaceOf(4, 2, { wrap: file=>({ ...file, evict: (name, view)=>{
        during();
        return file.evict(name, view);
    } }) });
    assert.equal(s.space.map(0, F), 'ok');
    /** @type {unknown} */
    let reason;
    during = ()=>{
        try
        {
            s.space.discard(0, F);
            assert.equal(s.space.pin(0, F), 'ok');
            assert.equal(s.pages.free(), 0);
            // Only the old page can leave. Advance the clock past the room deadline.
            let now = 0;
            replacing(performance, 'now', ()=>now += 60_000,
                ()=>s.pages.withRoom(1, ()=>s.pages.take(), ()=>'no free page'));
        }
        catch (e){
            reason = e;
        }
    };
    assert.equal(s.space.evictNow(0, F), 1);
    if (!(reason instanceof RoomRefused))
    {
        throw reason;
    }
    assert.equal(reason.why, 'timed-out');
    assert.equal(s.pages.free(), 1);
    s.space.release(0, F);
    s.keeper.close();
});

test('a frame read back whose page file refuses, throws, or lets it change meanwhile, and one read'
    + ' while another holds the lock: where it was, its page given back, its bytes read next',
()=>{
    /** @type {Map<string, Uint8Array>} */
    const out = new Map();
    /** @type {((view: Uint8Array) => boolean) | null} */
    let instead = null;
    /** @type {import('./frames.js').PageFile} */
    const file = { evict(name, view){
        out.set(name, view.slice());
        return true;
    }, restore(name, view){
        if (instead !== null)
        {
            return instead(view);
        }
        view.set(/** @type {Uint8Array} */ (out.get(name)));
        return true;
    }, drop: name=>out.delete(name) };
    const memory = memoryFor(16, 8);
    const s = openSpace(memory, 16, 8, file);
    closeTable(s.table);
    /** Frame 0 with byte `value`, put out. @param {number} value */
    const away = value=>{
        writeByte(memory, s.table, s.space, 5, value);
        s.space.evictNow(0, F);
        s.space.settle();
        assert.equal(s.space.figures().onDisk, 1);
    };
    assert.equal(s.space.map(0, F), 'ok');
    const free = s.pages.free() + 1;
    for (const [refuse, value] of /** @type {[() => boolean, number][]} */ ([[()=>false, 11],
        [()=>{
            throw new Error('the disk');
        }, 12]]))
    {
        away(value);
        const failed = s.space.figures().restoreFailed;
        instead = refuse;
        assert.equal(s.space.fault(0), 'failed');
        assert.equal(s.space.figures().restoreFailed, failed + 1);
        assert.deepEqual([s.pages.free(), s.space.figures().onDisk], [free, 1]);
        instead = null;
        assert.equal(readByte(memory, s.table, s.space, 5), value, 'whole at the next');
    }
    // Discarded while it is read: a zero frame, the read for nothing.
    away(13);
    instead = ()=>{
        s.space.discard(0, F);
        return true;
    };
    assert.equal(s.space.fault(0), 'later');
    instead = null;
    assert.equal(s.pages.free(), free);
    assert.equal(readByte(memory, s.table, s.space, 5), 0);
    // The lock held as the read ends: the way that waits for it goes on with what was read.
    away(14);
    const other = openSpace(memory, 16, 8, file);
    const words = new Int32Array(memory.buffer);
    // The second word of the space's state.
    const lockAt = layoutOf(16, 8).stateAt / 4 + 1;
    let waited = false;
    instead = view=>{
        view.set(/** @type {Uint8Array} */ ([...out.values()].at(-1)));
        Atomics.store(words, lockAt, other.identity.id);
        assert.equal(s.space.figures().lockedBy, other.identity.id);
        const unserve = serveWhileWaiting(()=>{
            Atomics.store(words, lockAt, 0);
            Atomics.notify(words, lockAt);
            waited = true;
            unserve();
        });
        return true;
    };
    assert.equal(s.space.fault(0), 'ok');
    instead = null;
    assert.ok(waited, 'it waited for the lock');
    assert.equal(readByte(memory, s.table, s.space, 5), 14);
    assert.deepEqual([s.space.figures().restoring, out.size], [0, 0]);
});
