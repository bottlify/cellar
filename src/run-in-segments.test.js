/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pages one after another wanted of a full run whose cache has them inside its segments: free
 * already, or once a megabyte of bodies at most moved elsewhere. A process's tables are such a run.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { createMemory } from './memory.js';
import { reserveFlags } from './shared.js';

const MIB = 1 << 20;
const F = 65536;
const STAYS = reserveFlags({ onlyCopy: true, disk: 'never' });

const bottle = async(hot = 32 * MIB)=>{
    const run = await createMemory({ memory: { hot }, threads: 2 });
    const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, disk: null, coldAfterMs: 1e6 });
    return { run, keeper, reader: run.reader({ ...keeper.calls }),
        /** Every page left another's. */
        fillRest(){
            for (;;)
            {
                try
                {
                    run.place(F);
                }
                catch {
                    return;
                }
            }
        } };
};
/** Bodies of `length` that may go nowhere, till no more fit: how many. */
const bodies = (/** @type {any} */ b, length = 16000)=>{
    let n = 0;
    while (b.reader.put(`body/${n}`, new Uint8Array(length).fill(n), STAYS))
    {
        n++;
    }
    return n;
};
const whole = (/** @type {any} */ b, /** @type {number} */ n)=>assert.ok(b.reader.with(`body/${n}`,
    (/** @type {Uint8Array} */ bytes)=>bytes.every(byte=>byte === (n & 0xff))), `body ${n}`);

test('memory held let go of between memory held: a run as long lies there, and nothing is moved',
    async()=>{
        const b = await bottle();
        let held = 0;
        while (b.reader.hold(`held/${held}`, 2 * MIB))
        {
            held++;
        }
        b.fillRest();
        b.reader.abandon('held/1');
        b.reader.abandon('held/3');
        assert.ok(b.run.place(MIB) > 0);
        assert.ok(b.run.place(2 * MIB) > 0);
        assert.equal(b.keeper.figures().moved, 0);
        b.run.close();
    });

test('bodies that stay, a stretch of them dropped in the middle of a segment: a run lies there',
    async()=>{
        const b = await bottle();
        const n = bodies(b);
        b.fillRest();
        const from = Math.floor(n / 4);
        for (let k = from; k < from + 140; k++)
        {
            b.reader.drop(`body/${k}`);
        }
        assert.ok(b.run.place(2 * MIB) > 0);
        assert.equal(b.keeper.figures().moved, 0, 'free as it lay');
        for (let k = 0; k < n; k += 7)
        {
            (k < from || k >= from + 140) && whole(b, k);
        }
        b.run.close();
    });

test('every other body dropped: a run is made by moving a megabyte at most, a longer one is refused'
    + ' and says what there was', async()=>{
    const b = await bottle();
    const n = bodies(b);
    b.fillRest();
    for (let k = 1; k < n; k += 2)
    {
        b.reader.drop(`body/${k}`);
    }
    assert.throws(()=>b.run.place(8 * MIB), e=>e instanceof Error && e.name === 'RoomRefused'
        && /the cache has \d+ pages free in a row, and could make \d+/.test(e.message));
    assert.equal(b.keeper.figures().moved, 0, 'nothing moved in vain');
    const at = b.run.place(MIB);
    assert.ok(at > 0);
    const { movedBytes } = b.keeper.figures();
    // Half of each page: each body moved once, out of the run's way.
    assert.ok(movedBytes > 0 && movedBytes <= 0.55 * MIB, `${movedBytes}`);
    new Uint8Array(b.run.memory.buffer, at, MIB).fill(0xee);
    for (let k = 0; k < n; k += 2)
    {
        whole(b, k);
    }
    b.run.close();
});

test('a body read stays where it is read, whatever run is made beside it', async()=>{
    for (const pages of [4, 12, 16, 24])
    {
        const b = await bottle(24 * MIB);
        const n = bodies(b);
        b.fillRest();
        const from = Math.floor(n / 4);
        const read = from + 60;
        for (let k = from; k < from + 120; k++)
        {
            k === read || b.reader.drop(`body/${k}`);
        }
        b.reader.with(`body/${read}`, (/** @type {Uint8Array} */ bytes)=>{
            const at = b.run.place(pages * F);
            assert.ok(at > 0, `${pages} pages`);
            new Uint8Array(b.run.memory.buffer, at, pages * F).fill(0xee);
            assert.ok(bytes.every(byte=>byte === (read & 0xff)), `${pages} pages`);
        });
        for (let k = 0; k < n; k++)
        {
            (k >= from && k < from + 120 && k !== read) || whole(b, k);
        }
        b.run.close();
    }
});

test('the keeper weighed that it has none to give, then a body is dropped: a page is had at once,'
    + ' no sweep between', async()=>{
    const b = await bottle();
    const n = bodies(b);
    b.fillRest();
    b.keeper.sweep();
    assert.equal(b.run.pages.spare(), 0);
    assert.equal(b.keeper.figures().spareSaid, 0);
    for (let k = 0; k < 8; k++)
    {
        b.reader.drop(`body/${n - 1 - k}`);
    }
    assert.ok(b.run.pages.spare() > 0);
    assert.ok(b.run.place(F) > 0);
    b.run.close();
});

test('bodies that can go in whole segments, and a stretch that would be free by moving others: no'
    + ' body is moved', async()=>{
    const b = await bottle();
    let n = 0;
    while (n < 900)
    {
        assert.ok(b.reader.put(`body/${n}`, new Uint8Array(16000).fill(n), STAYS));
        n++;
    }
    let more = 0;
    while (b.run.pages.free() > 4 && b.reader.put(`goes/${more}`, new Uint8Array(16000)))
    {
        more++;
    }
    // Not by a place refused, which would have those that can go leave.
    for (let one = b.run.pages.take(); one !== null; one = b.run.pages.take())
    {
        b.run.pages.placed(one.page);
    }
    for (let k = 1; k < n; k += 2)
    {
        b.reader.drop(`body/${k}`);
    }
    assert.ok(b.run.place(2 * MIB) > 0);
    assert.equal(b.keeper.figures().moved, 0);
    b.run.close();
});

test('of two stretches the one with less to move is taken', async()=>{
    const b = await bottle();
    const n = bodies(b);
    b.fillRest();
    const from = Math.floor(n / 16) * 4;
    for (let k = 0; k < n; k++)
    {
        // Every other body, and three of four of a megabyte and a half in the middle.
        const more = k >= from && k < from + 96 ? k % 4 !== 0 : k % 2 === 1;
        more && b.reader.drop(`body/${k}`);
    }
    assert.ok(b.run.place(MIB) > 0);
    const { movedBytes } = b.keeper.figures();
    assert.ok(movedBytes <= 0.3 * MIB, `${movedBytes}`);
    b.run.close();
});

test('a stretch free as it lies serves before any body leaves for it', async()=>{
    const b = await bottle();
    let n = 0;
    // Full as the first is let go of: a page may be left free, apart from every segment.
    while (b.keeper.figures().gone === 0 && b.reader.put(`goes/${n}`, new Uint8Array(16000)))
    {
        n++;
    }
    for (let one = b.run.pages.take(); one !== null; one = b.run.pages.take())
    {
        b.run.pages.placed(one.page);
    }
    for (let k = 200; k < 340; k++)
    {
        b.reader.drop(`goes/${k}`);
    }
    const { gone } = b.keeper.figures();
    assert.ok(b.run.place(2 * MIB) > 0);
    assert.equal(b.keeper.figures().gone, gone, 'none let go of');
    b.run.close();
});

test('bodies in the way with no place to go, though as much is free in all: the run is refused,'
    + ' soon, nothing moved in vain and every body whole', async()=>{
    const b = await bottle();
    // By the page: 32,000, and 16,000 twice. Of the second 16,000 dropped, a page has 16 KiB free;
    // of a megabyte of them both, half of it. No hole outside that megabyte holds 32,000.
    const lengthOf = (/** @type {number} */ n)=>(n % 3 === 0 ? 32_000 : 16_000);
    let n = 0;
    while (b.reader.put(`body/${n}`, new Uint8Array(lengthOf(n)).fill(n), STAYS))
    {
        n++;
    }
    b.fillRest();
    const from = Math.floor(n / 12) * 3;
    const dropped = (/** @type {number} */ k)=>k % 3 === 2
        || (k % 3 === 1 && k >= from && k < from + 48);
    for (let k = 0; k < n; k++)
    {
        dropped(k) && b.reader.drop(`body/${k}`);
    }
    const began = performance.now();
    assert.throws(()=>b.run.place(MIB), { name: 'RoomRefused' });
    assert.ok(performance.now() - began < 500);
    assert.equal(b.keeper.figures().moved, 0);
    for (let k = 0; k < n; k++)
    {
        dropped(k) || whole(b, k);
    }
    b.run.close();
});
