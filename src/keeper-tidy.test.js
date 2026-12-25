/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a sweep does for room nobody asked for: once a load is over the pages no body lies in go
 * back to the run but for a little, and bodies are moved together where the rest is more than half
 * holes, a part at a time; never while bodies come, and nothing twice in even running.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { createMemory } from './memory.js';
import { reserveFlags } from './shared.js';

const MIB = 1 << 20;
const KEPT = reserveFlags({ disk: 'kept' });

const cache = async()=>{
    let clock = 0;
    const run = await createMemory({ memory: { hot: 128 * MIB, limit: 256 * MIB }, threads: 4,
        diskRoom: 2048 * MIB });
    const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, coldAfterMs: 10_000,
        disk: memoryDisk(), diskBytes: 1024 * MIB, now: ()=>clock });
    await keeper.ready();
    const reader = run.reader({ ...keeper.calls });
    const held = ()=>keeper.figures().segmentBytes;
    return { run, keeper, reader, held,
        put: (/** @type {number} */ n, /** @type {number} */ length)=>assert.equal(reader.put(
            `body/${n}`, new Uint8Array(length).fill(n & 255), KEPT), true),
        reads: (/** @type {number} */ n)=>reader.with(`body/${n}`,
            (/** @type {Uint8Array} */ b)=>b.every(byte=>byte === (n & 255))),
        async second(){
            clock += 1000;
            keeper.sweep();
            await new Promise(resolve=>setTimeout(resolve));
        } };
};

test('after a load the pages no body lies in go back, but for a little; not while bodies come',
    async()=>{
        const c = await cache();
        for (let t = 0; t < 12; t++)
        {
            for (let k = 0; k < 40; k++)
            {
                c.put(t * 40 + k, 100_000);
            }
            // Dropped as they come: pages with no body, kept for the next while a load goes on.
            for (let k = 0; k < 20; k++)
            {
                c.reader.drop(`body/${t * 40 + k}`);
            }
            const before = c.held();
            await c.second();
            assert.equal(c.held(), before, `kept in second ${t}`);
        }
        const loaded = c.held();
        for (let t = 0; t < 30; t++)
        {
            for (let n = 460; n < 480; n++)
            {
                assert.equal(c.reads(n), true);
            }
            await c.second();
        }
        const placed = c.keeper.placedBytes();
        assert.ok(placed < 3 * MIB && loaded > 20 * MIB);
        assert.ok(c.held() <= placed * 2 + 2 * MIB, `${c.held()} for ${placed}, of ${loaded}`);
        assert.ok(c.held() >= placed + MIB / 2, 'a little kept for the next bodies');
        const { segmentBytes } = c.keeper.figures();
        c.put(1000, 100_000);
        assert.equal(c.held(), segmentBytes, 'which needs no page more');
        c.run.close();
    });

test('where more than half is holes bodies are moved together, a part a sweep, till a quarter is;'
    + ' then nothing moves, whatever is read; each body whole, one lent where it lies', async()=>{
    const c = await cache();
    for (let n = 0; n < 1600; n++)
    {
        c.put(n, 8000);
    }
    const lent = c.reader.lend('body/8');
    assert.ok(lent !== null);
    // One in eight stays, each on a page of its own nearly.
    const live = Array.from({ length: 200 }, (_, k)=>k * 8);
    for (let n = 0; n < 1600; n++)
    {
        n % 8 === 0 || c.reader.drop(`body/${n}`);
    }
    let moved = 0;
    let most = 0;
    const seconds = async(/** @type {number} */ count)=>{
        for (let t = 0; t < count; t++)
        {
            live.forEach(n=>assert.equal(c.reads(n), true, `body ${n}`));
            await c.second();
            const now = c.keeper.figures().movedBytes;
            most = Math.max(most, now - moved);
            moved = now;
        }
    };
    const before = c.held();
    await seconds(30);
    assert.ok(moved > 0 && most <= 400_000, `${moved} moved, ${most} at once`);
    assert.ok(before > 11 * MIB && c.held() < 4 * MIB, `${before} to ${c.held()}`);
    const settled = moved;
    await seconds(60);
    assert.equal(moved, settled, 'nothing in even running');
    assert.ok(new Uint8Array(lent.memory.buffer, lent.at, lent.length).every(byte=>byte === 8));
    c.reader.unlend(lent.hold);
    c.run.close();
});

test('the index\'s own ranges are zeros as taken, over pages somebody had too', async()=>{
    const run = await createMemory({ memory: { hot: 64 * MIB }, threads: 2 });
    // Every page used by another before, then given back.
    const at = run.place(48 * MIB);
    new Uint8Array(run.memory.buffer, at, 48 * MIB).fill(0xff);
    run.give(at);
    const keeper = await run.openKeeper({ disk: null });
    const reader = run.reader({ ...keeper.calls });
    for (let n = 0; n < 9000; n++)
    {
        assert.equal(reader.put(`a name of some length/${n}`,
            new Uint8Array(40).fill(n & 255)), true);
    }
    for (let n = 0; n < 9000; n += 7)
    {
        assert.equal(reader.with(`a name of some length/${n}`,
            (/** @type {Uint8Array} */ b)=>b.every(byte=>byte === (n & 255))), true);
    }
    assert.equal(reader.look('none'), null);
    run.close();
});
