/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { asOnAPage, replacing, test } from './test.fixture.js';
import { FRAME_BYTES as F } from './frame-table.js';
import { fileByte, fileSource, keeperFile, layoutOf, openSpace,
    spaceOf } from './frames.fixture.js';
import { serveWhileWaiting } from './bell.js';
import { Fenced, GONE_BOUND_MS, LockHeld } from './identity.js';

import { D_AT, F_STATE, KIND, KIND_WRITING } from './frame-words.js';
import { eachStop, endingAfter, throughBound } from './frames-stop.fixture.js';

for (const where of ['take', 'fill'])
{
    for (const meanwhile of ['nothing', 'discard', 'unmap', 'gone'])
    {
        test(`a blocked reader at ${where} with ${meanwhile} meanwhile`, async()=>{
            // More than the memory grows by at once, so a take past its length grows it.
            const ram = where === 'take' ? 40 : 6;
            const s = await spaceOf(8, ram);
            const { source } = fileSource();
            assert.equal(s.space.source(0, F, source), 'ok');
            const spare = s.memory.buffer.byteLength / F
                - (s.pages.first + s.pages.count - s.pages.free());
            for (let k = where === 'take' ? spare : 0; k > 0; k--)
            {
                s.pages.placed(/** @type {{ page: number }} */ (s.pages.take()).page);
            }
            const free = s.pages.free();
            const account = new Int32Array(s.memory.buffer, 0, 1);
            const lock = new Int32Array(s.memory.buffer, layoutOf(8, ram).stateAt, 2);
            const holder = s.identities.join().id;
            const block = ()=>{
                if (meanwhile === 'discard')
                {
                    s.space.discard(0, F);
                }
                else if (meanwhile === 'unmap')
                {
                    assert.equal(s.space.unmap(0, F), true);
                }
                if (where === 'take')
                {
                    Atomics.store(account, 0, holder);
                }
                Atomics.store(lock, 1, holder);
            };
            const reader = openSpace(s.memory, 8, ram, null, where === 'take'
                ? { before: { at: 'pages.take', run: block } } : {});
            reader.space.source(0, F, where === 'take' ? source : { ...source,
                fill: (frame, bytes)=>{
                    block();
                    return source.fill(frame, bytes);
                } });
            const fault = ()=>reader.space.fault(0);
            if (meanwhile === 'gone')
            {
                assert.ok(endingAfter((name, [view, at])=>name === 'load'
                    && view.byteOffset === lock.byteOffset && at === 1
                    && lock[1] === holder, fault));
                Atomics.store(lock, 1, 0);
                Atomics.store(account, 0, 0);
                s.identities.gone(reader.identity.id);
            }
            else if (where === 'take')
            {
                assert.throws(()=>throughBound(lock, fault), LockHeld);
            }
            else
            {
                assert.equal(throughBound(lock, fault), meanwhile === 'nothing' ? 'ok' : 'later');
            }
            Atomics.store(account, 0, 0);
            s.space.settle();
            assert.equal(s.space.figures().restoring, 0);
            if (meanwhile === 'unmap')
            {
                assert.equal(s.space.source(0, F, source), 'ok');
            }
            assert.equal(s.read(9), fileByte(0, 9));
            assert.equal(s.space.unmap(0, F), true);
            s.space.settle();
            assert.equal(s.pages.free(), free);
            s.keeper.close();
        });
    }
}

test('a stale read cannot change an eviction ticket equal to its reader id', async()=>{
    const s = await spaceOf(8, 6);
    const { source } = fileSource();
    const reader = openSpace(s.memory, 8, 6, keeperFile(s.keeper));
    const { stateAt, quietAt } = layoutOf(8, 6);
    const lock = new Int32Array(s.memory.buffer, stateAt, 2);
    const era = new Int32Array(s.memory.buffer, quietAt, 1);
    const holder = s.identities.join().id;
    const slot = s.quiet.join();
    const fill = ()=>{
        s.space.discard(0, F);
        assert.equal(s.space.unmap(0, F), true);
        assert.equal(s.space.map(0, F), 'ok');
        s.write(3, 73);
        Atomics.store(era, 0, reader.identity.id - 1);
        s.quiet.enter(slot);
        s.space.trim(6);
        s.space.trim(6);
        assert.equal(s.space.evictCold(1), 1);
        assert.equal(Atomics.load(era, 0), reader.identity.id);
        Atomics.store(lock, 1, holder);
        return true;
    };
    assert.equal(reader.space.source(0, F, { ...source, fill }), 'ok');
    assert.equal(throughBound(lock, ()=>reader.space.fault(0)), 'later');
    Atomics.store(lock, 1, 0);
    s.space.settle();
    assert.equal(s.space.figures().evicting, 1);
    s.quiet.leave(slot);
    s.space.settle();
    assert.equal(s.space.figures().evicting, 0);
    assert.equal(s.read(3), 73);
});

/** @param {number} [step] */
const overlappingReads = async step=>{
    const s = await spaceOf(8, 6);
    const { source } = fileSource();
    let page = -1;
    let protectedPage = false;
    let stopped = false;
    const recover = (/** @type {number} */ id)=>{
        s.identities.gone(id);
        s.space.settle();
        protectedPage = s.pages.taken(page);
    };
    const next = openSpace(s.memory, 8, 6, null, step === undefined
        ? { before: { at: 'pages.take', run: ()=>recover(s.identities.join().id) } } : {});
    assert.equal(next.space.source(0, F, source), 'ok');
    const free = s.pages.free();
    assert.equal(s.space.source(0, F, { ...source, fill: (frame, bytes)=>{
        page = bytes.byteOffset / F;
        next.space.discard(0, F);
        if (step === undefined)
        {
            next.space.fault(0);
        }
        else
        {
            stopped = endingAfter(step, ()=>next.space.fault(0));
            recover(next.identity.id);
        }
        return source.fill(frame, bytes);
    } }), 'ok');
    const fault = s.space.fault(0);
    assert.ok(protectedPage, `live fill lost its page at step ${step}`);
    assert.equal(fault, 'later');
    if (!stopped)
    {
        assert.equal(s.read(7), fileByte(0, 7));
    }
    assert.equal(s.space.figures().restoring, 0);
    assert.equal(s.space.unmap(0, F), true);
    s.space.settle();
    assert.equal(s.pages.free(), free);
    assert.equal(s.space.figures().held, 0);
    s.keeper.close();
    return stopped;
};

test('an unrelated death before the replacement takes a page leaves the live fill alone', async()=>{
    await overlappingReads();
});

test('a replacement reader stopped at each step preserves the first fill', ()=>
    eachStop(overlappingReads));

test('a page file error after publication rolls back the unread tail', async()=>{
    const error = new Error('drop failed');
    const s = await spaceOf(8, 6, { wrap: file=>({ ...file, drop: ()=>{ throw error; } }) });
    assert.equal(s.space.map(0, 3 * F), 'ok');
    assert.equal(s.space.evictNow(0, 3 * F), 3);
    s.space.settle();
    assert.throws(()=>s.space.pin(0, 3 * F), error);
    const f = s.space.figures();
    assert.deepEqual([f.restoring, f.resident, f.onDisk, f.pages.unplaced], [0, 1, 2, 0]);
    s.keeper.close();
});

for (const fence of [true, false])
{
    test(`a wait hook can ${fence ? 'fence' : 'interrupt'} the reader without blocking`, async()=>{
        const s = await spaceOf(8, 6);
        const reader = openSpace(s.memory, 8, 6, null);
        const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
        const holder = s.identities.join().id;
        reader.space.source(0, 2 * F, { writable: ()=>false, fill: ()=>{
            Atomics.store(lock, 1, holder);
            return true;
        } });
        const free = s.pages.free();
        const remove = serveWhileWaiting(()=>{
            Atomics.store(lock, 1, 0);
            if (fence)
            {
                s.identities.fence(reader.identity.id);
                return;
            }
            throw new Error('interrupted');
        });
        let time = performance.now();
        try
        {
            assert.throws(()=>asOnAPage(()=>replacing(performance, 'now',
                ()=>time += GONE_BOUND_MS + 1, ()=>reader.space.pin(0, 2 * F))),
            fence ? Fenced : /interrupted/);
        }
        finally
        {
            remove();
        }
        if (fence)
        {
            s.identities.gone(reader.identity.id);
        }
        s.space.settle();
        assert.equal(s.space.figures().restoring, 0);
        assert.equal(s.pages.free(), free);
        s.keeper.close();
    });
}

test('a failed fill outranks a busy publication on a nonblocking thread', async()=>{
    const s = await spaceOf(8, 6);
    const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
    const holder = s.identities.join().id;
    /** @type {number[]} */
    const fills = [];
    assert.equal(s.space.source(0, 3 * F, { writable: ()=>false, fill: frame=>{
        fills.push(frame);
        if (frame === 1)
        {
            Atomics.store(lock, 1, holder);
        }
        return frame !== 0;
    } }), 'ok');
    const free = s.pages.free();
    const answer = asOnAPage(()=>s.space.pin(0, 3 * F));
    Atomics.store(lock, 1, 0);
    assert.deepEqual(fills, [0, 1]);
    assert.equal(answer, 'failed');
    assert.equal(s.space.unmap(0, 3 * F), true);
    assert.equal(s.space.figures().restoring, 0);
    assert.equal(s.pages.free(), free);
    s.keeper.close();
});

for (const stale of [false, true])
{
    test(`a busy publication ${stale ? 'ignores a stale' : 'counts a current'} deferral`, async()=>{
        const s = await spaceOf(8, 6);
        const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
        const holder = s.identities.join().id;
        assert.equal(s.space.source(0, F, { writable: ()=>false, fill: ()=>{
            if (stale)
            {
                s.space.discard(0, F);
            }
            Atomics.store(lock, 1, holder);
            return 'later';
        } }), 'ok');
        assert.equal(asOnAPage(()=>s.space.fault(0)), 'later');
        Atomics.store(lock, 1, 0);
        s.space.settle();
        const f = s.space.figures();
        assert.deepEqual([f.fillLater, f.fillFailed, f.restoring], [stale ? 0 : 1, 0, 0]);
        s.keeper.close();
    });
}

test('nonblocking settle leaves a rollback pending while a live holder owns the lock', async()=>{
    const s = await spaceOf(8, 6);
    const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
    const holder = s.identities.join().id;
    assert.equal(s.space.source(0, F, { writable: ()=>false, fill: ()=>{
        Atomics.store(lock, 1, holder);
        return true;
    } }), 'ok');
    const free = s.pages.free();
    assert.equal(asOnAPage(()=>s.space.fault(0)), 'later');
    let time = performance.now();
    const pending = asOnAPage(()=>replacing(performance, 'now',
        ()=>time += GONE_BOUND_MS + 1, ()=>s.space.settle()));
    assert.equal(pending, 1);
    assert.equal(Atomics.load(lock, 1), holder);
    assert.equal(s.pages.free(), free - 1);
    Atomics.store(lock, 1, 0);
    assert.equal(asOnAPage(()=>s.space.settle()), 0);
    assert.equal(s.space.figures().restoring, 0);
    assert.equal(s.pages.free(), free);
    s.keeper.close();
});

test('the next nonblocking fault rolls back after the lock holder is fenced', async()=>{
    const s = await spaceOf(8, 6);
    const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
    const holder = s.identities.join().id;
    let first = true;
    assert.equal(s.space.source(0, 2 * F, { writable: ()=>false, fill: ()=>{
        if (first)
        {
            first = false;
            Atomics.store(lock, 1, holder);
        }
        return true;
    } }), 'ok');
    const free = s.pages.free();
    assert.equal(asOnAPage(()=>s.space.pin(0, 2 * F)), 'later');
    assert.equal(asOnAPage(()=>s.space.fault(0)), 'later');
    assert.equal(s.pages.free(), free - 2);
    s.identities.fence(holder);
    assert.equal(asOnAPage(()=>s.space.fault(0)), 'ok');
    const f = s.space.figures();
    assert.deepEqual([f.locksBroken, f.restoring, f.pages.unplaced], [1, 0, 0]);
    assert.equal(s.pages.free(), free - 1);
    s.keeper.close();
});

test('a deferred rollback repairs the frame lock after its holder dies', async()=>{
    const s = await spaceOf(8, 6);
    const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
    const holder = s.identities.join().id;
    const { source } = fileSource();
    assert.equal(s.space.source(0, 2 * F, { ...source, fill: ()=>{
        Atomics.store(lock, 1, holder);
        return true;
    } }), 'ok');
    const free = s.pages.free();
    assert.equal(asOnAPage(()=>s.space.pin(0, 2 * F)), 'later');
    assert.equal(s.pages.free(), free - 2);
    s.identities.fence(holder);
    s.space.settle();
    const f = s.space.figures();
    assert.deepEqual([f.locksBroken, f.restoring, f.pages.unplaced], [1, 0, 0]);
    assert.equal(s.pages.free(), free);
    s.keeper.close();
});

test('a drop error reaches the caller even when the unread tail must wait', async()=>{
    const error = new Error('drop failed');
    const s = await spaceOf(8, 6, { wrap: file=>({ ...file, drop: ()=>{
        Atomics.store(lock, 1, holder);
        throw error;
    } }) });
    const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
    const holder = s.identities.join().id;
    assert.equal(s.space.map(0, 2 * F), 'ok');
    assert.equal(s.space.evictNow(0, 2 * F), 2);
    s.space.settle();
    const free = s.pages.free();
    assert.throws(()=>asOnAPage(()=>s.space.pin(0, 2 * F)), e=>e === error);
    assert.equal(s.pages.free(), free - 2);
    Atomics.store(lock, 1, 0);
    s.space.settle();
    const f = s.space.figures();
    assert.deepEqual([f.restoring, f.resident, f.onDisk, f.pages.unplaced], [0, 1, 1, 0]);
    assert.equal(s.pages.free(), free - 1);
    s.keeper.close();
});

test('a publication hook faulting its own restoring frame gets later', async()=>{
    const s = await spaceOf(8, 6);
    const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
    const holder = s.identities.join().id;
    assert.equal(s.space.source(0, F, { writable: ()=>false, fill: ()=>{
        Atomics.store(lock, 1, holder);
        return true;
    } }), 'ok');
    let nested;
    const remove = serveWhileWaiting(()=>{
        Atomics.store(lock, 1, 0);
        // Advance the deadline instead of sleeping through a self-wait.
        let now = performance.now();
        nested = replacing(performance, 'now', ()=>now += 60_000, ()=>s.space.fault(0));
    });
    try
    {
        assert.equal(s.space.fault(0), 'ok');
        assert.equal(nested, 'later');
        assert.equal(s.space.figures().waitTimedOut, 0);
        assert.equal(s.space.figures().restoring, 0);
        assert.equal(s.space.fault(0), 'ok');
    }
    finally
    {
        remove();
        s.keeper.close();
    }
});

for (const failure of ['false', 'throw', 'disk'])
{
    test(`a blocked publication preserves a failed read (${failure}) on a page`, async()=>{
        const fail = ()=>{
            Atomics.store(lock, 1, holder);
            if (failure === 'throw')
            {
                throw new Error('fill failed');
            }
            return false;
        };
        const s = await spaceOf(8, 6, { wrap: file=>({ ...file, restore: fail }) });
        const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
        const holder = s.identities.join().id;
        if (failure === 'disk')
        {
            assert.equal(s.space.map(0, F), 'ok');
            assert.equal(s.space.evictNow(0, F), 1);
            s.space.settle();
        }
        else
        {
            assert.equal(s.space.source(0, F, { writable: ()=>false, fill: fail }), 'ok');
        }
        const free = s.pages.free();
        const counter = failure === 'disk' ? 'restoreFailed' : 'fillFailed';
        const before = s.space.figures()[counter];
        const answer = asOnAPage(()=>s.space.fault(0));
        Atomics.store(lock, 1, 0);
        assert.equal(s.pages.free(), free - 1);
        assert.deepEqual([answer, s.space.figures()[counter] - before], ['failed', 1]);
        s.space.settle();
        assert.equal(s.space.figures()[counter], before + 1);
        assert.equal(s.space.figures().restoring, 0);
        assert.equal(s.pages.free(), free);
        s.keeper.close();
    });
}

/** A frame's kind while its contents are on the disk alone, the one after `KIND_WRITING`. */
const ON_DISK = KIND_WRITING + 1;
test('a blocked publication says nothing of a failed read whose frame another let go of meanwhile',
    async()=>{
        /** @type {{ words: Int32Array, at: number, was: number }} */
        let state = { words: new Int32Array(1), at: 0, was: 0 };
        const s = await spaceOf(8, 6, { wrap: file=>({ ...file, restore: ()=>{
            // The one that replaces the frame has the lock, and stands after it put the frame
            // back where it is kept and before its generation moved.
            Atomics.store(lock, 1, holder);
            const { words, at } = state;
            state.was = Atomics.load(words, at);
            Atomics.store(words, at, (state.was & ~KIND) | ON_DISK);
            return false;
        } }) });
        const { stateAt } = layoutOf(8, 6);
        const lock = new Int32Array(s.memory.buffer, stateAt, 2);
        const holder = s.identities.join().id;
        assert.equal(s.space.map(0, F), 'ok');
        assert.equal(s.space.evictNow(0, F), 1);
        s.space.settle();
        const head = new Int32Array(s.memory.buffer, stateAt, D_AT + 1);
        state = { words: new Int32Array(s.memory.buffer), was: 0,
            at: head[D_AT] * F / 4 + F_STATE };
        const answer = asOnAPage(()=>s.space.fault(0));
        Atomics.store(state.words, state.at, state.was);
        Atomics.store(lock, 1, 0);
        assert.deepEqual([answer, s.space.figures().restoreFailed], ['later', 0]);
        s.space.settle();
        assert.equal(s.space.figures().restoring, 0);
        s.keeper.close();
    });

for (const held of [false, true])
{
    test(`a queued rollback preserves a disk refusal after a ${held ? 'blocked' : 'short'} take`,
        async()=>{
            const s = await spaceOf(8, 6);
            assert.equal(s.space.map(0, F), 'ok');
            assert.equal(s.space.evictNow(0, F), 1);
            const reader = openSpace(s.memory, 8, 6, null);
            assert.equal(reader.space.source(F, F, fileSource().source), 'ok');
            const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
            const take = ()=>{
                Atomics.store(lock, 1, s.identity.id);
                if (held)
                {
                    throw new LockHeld('pages', s.identity.id, GONE_BOUND_MS);
                }
                return null;
            };
            const answer = replacing(reader.pages, 'take', take,
                ()=>asOnAPage(()=>reader.space.pin(0, 2 * F)));
            Atomics.store(lock, 1, 0);
            assert.equal(answer, 'failed');
            assert.equal(reader.space.figures().restoreFailed, 1);
            reader.space.settle();
            assert.equal(reader.space.figures().restoring, 0);
            assert.equal(reader.space.figures().restoreFailed, 1);
            s.keeper.close();
        });
}

test('gone fences the lock holder before rolling back private reads', async()=>{
    const s = await spaceOf(8, 6);
    const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
    const holder = s.identities.join().id;
    assert.equal(s.space.source(0, 2 * F, { writable: ()=>false, fill: ()=>{
        Atomics.store(lock, 1, holder);
        return true;
    } }), 'ok');
    const free = s.pages.free();
    assert.equal(asOnAPage(()=>s.space.pin(0, 2 * F)), 'later');
    assert.equal(s.pages.free(), free - 2);
    assert.equal(s.identities.live(holder), true);
    s.space.gone(holder);
    assert.equal(s.identities.live(holder), false);
    assert.equal(s.pages.free(), free);
    assert.equal(s.space.figures().restoring, 0);
    s.keeper.close();
});

test('a worker counts a disk refusal once across a short take and retry', async()=>{
    const s = await spaceOf(8, 6);
    assert.equal(s.space.map(0, F), 'ok');
    assert.equal(s.space.evictNow(0, F), 1);
    const reader = openSpace(s.memory, 8, 6, null);
    assert.equal(reader.space.source(F, F, fileSource().source), 'ok');
    const take = reader.pages.take.bind(reader.pages);
    let attempts = 0;
    // No page given before is found, so each is asked for by itself.
    const answer = replacing(reader.pages, 'takeGiven', ()=>null, ()=>replacing(reader.pages,
        'take', (/** @type {any} */ into)=>++attempts === 1 ? null : take(into), ()=>reader.space.pin(0, 2 * F)));
    assert.equal(attempts, 2);
    assert.equal(answer, 'failed');
    assert.equal(reader.space.figures().restoreFailed, 1);
    assert.equal(reader.space.figures().restoring, 0);
    s.keeper.close();
});

test('a disk refusal survives a short take with room waiting for quiet', async()=>{
    const s = await spaceOf(8, 1);
    assert.equal(s.space.map(0, F), 'ok');
    assert.equal(s.space.evictNow(0, F), 1);
    const reader = openSpace(s.memory, 8, 1, null);
    assert.equal(reader.space.source(F, F, fileSource().source), 'ok');
    assert.equal(s.space.map(2 * F, F), 'ok');
    const slot = s.quiet.join();
    s.quiet.enter(slot);
    assert.ok(s.space.unmap(2 * F, F));
    assert.equal(reader.space.fault(1), 'later');
    assert.equal(reader.space.pin(0, 2 * F), 'failed');
    assert.equal(reader.space.figures().restoreFailed, 1);
    assert.equal(reader.space.figures().restoring, 0);
    s.quiet.leave(slot);
    s.keeper.close();
});

test('a new generation during eviction cannot hide a failure to make room', async()=>{
    const s = await spaceOf(8, 1);
    assert.equal(s.space.map(0, F), 'ok');
    let replaced = false;
    const reader = openSpace(s.memory, 8, 1, { ...keeperFile(s.keeper), evict: ()=>{
        replaced = s.space.unmap(F, F) && s.space.source(F, F, fileSource().source) === 'ok';
        return false;
    } });
    assert.equal(reader.space.source(F, F, fileSource().source), 'ok');
    const answer = reader.space.fault(1);
    assert.ok(replaced);
    assert.equal(answer, 'failed');
    assert.equal(reader.space.figures().restoring, 0);
    s.keeper.close();
});

for (const read of [true, false])
{
    test(`a stale fill (${read}) preserves a new ticket on the same generation`, async()=>{
        const s = await spaceOf(8, 6);
        const replacingSource = openSpace(s.memory, 8, 6, null);
        const next = openSpace(s.memory, 8, 6, null);
        const { source } = fileSource();
        const lock = new Int32Array(s.memory.buffer, layoutOf(8, 6).stateAt, 2);
        const holder = s.identities.join().id;
        assert.equal(next.space.source(0, 2 * F, { ...source, fill: ()=>{
            // Leave this reader's claim pending until its own settle.
            Atomics.store(lock, 1, holder);
            return true;
        } }), 'ok');
        let stopped = false;
        let pending;
        assert.equal(s.space.source(0, 2 * F, { ...source, fill: frame=>{
            if (frame !== 0)
            {
                return true;
            }
            // Stop after unread updates the kind counts, before F_GEN advances.
            let changed = false;
            stopped = endingAfter((name, [view])=>{
                changed ||= name === 'exchange' && view.byteOffset === 0;
                return changed && name === 'add' && view.byteOffset === lock.byteOffset;
            }, ()=>replacingSource.space.source(0, F, source));
            s.identities.gone(replacingSource.identity.id);
            next.space.settle();
            pending = asOnAPage(()=>next.space.fault(0));
            Atomics.store(lock, 1, 0);
            return read;
        } }), 'ok');
        const free = s.pages.free();
        const answer = s.space.pin(0, 2 * F);
        assert.ok(stopped);
        assert.equal(pending, 'later');
        const { restoring, resident } = s.space.figures();
        assert.deepEqual([answer, restoring, resident], ['later', 1, 0]);
        next.space.settle();
        assert.equal(s.space.figures().restoring, 0);
        assert.equal(s.pages.free(), free);
        s.keeper.close();
    });
}
