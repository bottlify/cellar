/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { asOnAPage, replacing, test } from './test.fixture.js';
import { FRAME_BYTES as F } from './frame-table.js';
import { layoutOf, openSpace, spaceOf } from './frames.fixture.js';
import { serveWhileWaiting } from './bell.js';
import { GONE_BOUND_MS, LockHeld } from './identity.js';

for (const page of [true, false])
{
    test(`a live holder bounds restore on a ${page ? 'page' : 'worker'}`, async()=>{
        const s = await spaceOf(8, 8);
        const { space, pages } = s;
        const lock = new Int32Array(s.memory.buffer, layoutOf(8, 8).stateAt, 2);
        const holder = s.identities.join().id;
        let block = true;
        const source = { writable: ()=>false, fill: (/** @type {number} */ frame)=>{
            if (block && frame === 1)
            {
                Atomics.store(lock, 1, holder);
            }
            return true;
        } };
        assert.equal(space.source(0, 4 * F, source), 'ok');
        const free = pages.free();
        for (let i = 0; i < 34; i++)
        {
            const reader = i === 32 ? openSpace(s.memory, 8, 8, null) : s;
            assert.equal(reader.space.source(0, 4 * F, source), 'ok');
            let ticks = 0;
            const pin = ()=>reader.space.pin(0, 4 * F);
            block = true;
            // Release even a regressed implementation so it fails without hanging.
            replacing(performance, 'now', ()=>{
                if (lock[1] && ++ticks > 8)
                {
                    Atomics.store(lock, 1, 0);
                }
                return ticks * (GONE_BOUND_MS + 1);
            }, ()=>{
                if (page)
                {
                    assert.equal(asOnAPage(pin), 'later');
                    assert.equal(asOnAPage(pin), 'later');
                    assert.equal(asOnAPage(()=>reader.space.fault(1)), 'later');
                    assert.equal(ticks, 0);
                }
                else
                {
                    assert.throws(pin, LockHeld);
                    assert.ok(ticks <= 3);
                }
            });
            assert.equal(lock[1], holder);
            assert.equal(pages.free(), free - 4);
            Atomics.store(lock, 1, 0);
            block = false;
            if (i === 33)
            {
                break;
            }
            if (reader !== s)
            {
                s.identities.gone(reader.identity.id);
            }
            assert.equal(space.pin(0, 4 * F), 'ok');
            space.release(0, 4 * F);
            space.discard(0, 4 * F);
            space.settle();
            assert.equal(pages.free(), free);
        }
        assert.equal(space.close({ end: true }), true);
        assert.equal(pages.free(), pages.count);
        s.keeper.close();
    });
}

test('a worker fault times out once and retries after the live holder leaves', async()=>{
    const s = await spaceOf(8, 8);
    const lock = new Int32Array(s.memory.buffer, layoutOf(8, 8).stateAt, 2);
    const holder = s.identities.join().id;
    let calls = 0;
    assert.equal(s.space.source(0, F, { writable: ()=>false, fill: ()=>{
        if (++calls === 1)
        {
            Atomics.store(lock, 1, holder);
        }
        return true;
    } }), 'ok');
    const start = performance.now();
    assert.throws(()=>s.space.fault(0), { name: 'LockHeld', holder });
    const elapsed = performance.now() - start;
    assert.ok(elapsed >= GONE_BOUND_MS && elapsed < 2 * GONE_BOUND_MS, String(elapsed));
    Atomics.store(lock, 1, 0);
    assert.equal(s.space.fault(0), 'ok');
    assert.equal(s.space.close({ end: true }), true);
    assert.equal(s.pages.free(), s.pages.count);
    s.keeper.close();
});

/** @param {boolean} split */
const boundedPin = async split=>{
    const s = await spaceOf(8, 8);
    const lock = new Int32Array(s.memory.buffer, layoutOf(8, 8).stateAt, 2);
    const holder = s.identities.join().id;
    let now = 0;
    let release = 0;
    const source = { writable: ()=>false, fill: ()=>{
        release = now + 0.4 * GONE_BOUND_MS;
        Atomics.store(lock, 1, holder);
        return true;
    } };
    const length = split ? 5 * F : 4 * F;
    if (split)
    {
        for (let frame = 0; frame < 5; frame++)
        {
            assert.equal(frame % 2 ? s.space.map(frame * F, F)
                : s.space.source(frame * F, F, source), 'ok');
        }
    }
    else
    {
        assert.equal(s.space.source(0, length, source), 'ok');
    }
    // Each holder leaves well within a fresh bound. Only two fit in one run.
    /** @param {Int32Array} words @param {number} at @param {number} seen @param {number} ms */
    const wait = (words, at, seen, ms)=>{
        if (ms === 0)
        {
            return 'timed-out';
        }
        assert.equal(words.byteOffset, lock.byteOffset);
        assert.equal(at, 1);
        assert.equal(seen, holder);
        now = Math.min(now + ms, release);
        if (now === release)
        {
            Atomics.store(lock, 1, 0);
            return 'ok';
        }
        return 'timed-out';
    };
    const pin = ()=>s.space.pin(0, length);
    assert.throws(()=>replacing(performance, 'now', ()=>now,
        ()=>replacing(Atomics, 'wait', wait, pin)), e=>e instanceof LockHeld
        && e.waitedMs === GONE_BOUND_MS && e.message.includes(`${GONE_BOUND_MS} ms`));
    assert.equal(now, GONE_BOUND_MS);
    Atomics.store(lock, 1, 0);
    s.space.settle();
    const f = s.space.figures();
    assert.deepEqual([f.resident, f.restoring, f.pages.unplaced], [split ? 4 : 2, 0, 0]);
    s.keeper.close();
};

test('all publications in one pin share the worker wait bound', ()=>boundedPin(false));
test('separate restore runs in one pin share the worker wait bound', ()=>boundedPin(true));

test('slow fills leave time to wait for each live holder', async()=>{
    const s = await spaceOf(8, 8);
    const lock = new Int32Array(s.memory.buffer, layoutOf(8, 8).stateAt, 2);
    const holder = s.identities.join().id;
    let now = 0;
    let waits = 0;
    assert.equal(s.space.source(0, 2 * F, { writable: ()=>false, fill: ()=>{
        now += 1.1 * GONE_BOUND_MS;
        Atomics.store(lock, 1, holder);
        return true;
    } }), 'ok');
    /** @param {Int32Array} words @param {number} at @param {number} seen @param {number} ms */
    const wait = (words, at, seen, ms)=>{
        if (ms === 0)
        {
            return 'timed-out';
        }
        assert.equal(words.byteOffset, lock.byteOffset);
        assert.equal(at, 1);
        assert.equal(seen, holder);
        assert.ok(ms > 0);
        waits++;
        Atomics.store(lock, 1, 0);
        return 'ok';
    };
    assert.equal(replacing(performance, 'now', ()=>now,
        ()=>replacing(Atomics, 'wait', wait, ()=>s.space.pin(0, 2 * F))), 'ok');
    assert.equal(waits, 2);
    s.keeper.close();
});

test('a retry counts service during rollback and excludes the slow fill', async()=>{
    const s = await spaceOf(8, 8);
    const lock = new Int32Array(s.memory.buffer, layoutOf(8, 8).stateAt, 2);
    const holder = s.identities.join().id;
    let now = 0;
    let slept = 0;
    const take = s.pages.take.bind(s.pages);
    let first = true;
    const short = ()=>{
        if (first)
        {
            first = false;
            Atomics.store(lock, 1, holder);
            return null;
        }
        return take();
    };
    assert.equal(s.space.source(0, F, { writable: ()=>false, fill: ()=>{
        now += 1.1 * GONE_BOUND_MS;
        Atomics.store(lock, 1, holder);
        return true;
    } }), 'ok');
    const remove = serveWhileWaiting(()=>{
        if (now === 0 && lock[1] === holder)
        {
            now += 0.6 * GONE_BOUND_MS;
            Atomics.store(lock, 1, 0);
        }
    });
    /** @param {Int32Array} words @param {number} at @param {number} seen @param {number} ms */
    const wait = (words, at, seen, ms)=>{
        slept += ms;
        now += ms;
        return 'timed-out';
    };
    try
    {
        const fault = ()=>replacing(s.pages, 'take', short, ()=>s.space.fault(0));
        assert.throws(()=>replacing(performance, 'now', ()=>now,
            ()=>replacing(Atomics, 'wait', wait, fault)), { name: 'LockHeld',
            waitedMs: GONE_BOUND_MS });
        assert.equal(slept, 0.4 * GONE_BOUND_MS);
    }
    finally
    {
        remove();
        Atomics.store(lock, 1, 0);
        s.space.settle();
        s.keeper.close();
    }
});
