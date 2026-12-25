/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The cache's floor (`createMemory`'s `cacheFloor`): the pages of the RAM no program has while the
 * cache holds fewer. A program that keeps the RAM full leaves a body that comes later its room,
 * with no wait; past the floor the cache gives as ever.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { FRAME_BYTES as F, frameAt, mapFrame } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { openKeeper } from './keeper.js';
import { createMemory, openMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';
import { createReader } from './reader.js';
import { reserveFlags } from './shared.js';

const MIB = 1 << 20;
const COUNT = 4096;

const bottle = async({ hot = 32 * MIB, floor = 2 * MIB, filed = true } = {})=>{
    const run = await createMemory({ memory: { hot, limit: filed ? 3 * hot : hot,
        cacheFloor: floor }, threads: 4, diskRoom: filed ? 16 * hot : 0 });
    const keeper = await run.openKeeper({ segmentBytes: 4 * MIB, disk: filed ? memoryDisk() : null,
        diskBytes: 8 * hot });
    await keeper.ready();
    const reader = run.reader({ ...keeper.calls });
    const nullFrame = run.place(F);
    const at = run.place(framesBytes({ count: COUNT, pageCount: run.pages.count }));
    const table = new Uint32Array(run.memory.buffer, run.place(COUNT * 4), COUNT);
    for (let frame = 0; frame < COUNT; frame++)
    {
        mapFrame(table, nullFrame, frame, -1);
    }
    /** Whether the page file takes no frame from now on. */
    const disk = { full: false };
    const file = filed ? await keeper.openPageFile() : null;
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, at,
        quiet: openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
            identity: run.identity }), pageFile: file && { ...file,
            evict: (/** @type {any[]} */ ...args)=>!disk.full
                    && /** @type {any} */ (file).evict(...args) } });
    return { run, keeper, reader, space, table, disk,
        /** Frames mapped from `from` on, each written, till `most` or a refusal: how many. */
        fill(/** @type {number} */ most, from = 0){
            let frame = from;
            for (; frame < from + most; frame++)
            {
                const ask = ()=>space.map(frame * F, F);
                let answer = ask();
                if (answer === 'later')
                {
                    // As a program's thread: it waits for the keeper and the frames on their way.
                    try
                    {
                        answer = run.pages.withRoom(1, ()=>{
                            const now = ask();
                            return now === 'later' ? null : now;
                        }, ()=>'no page');
                    }
                    catch {
                        return frame - from;
                    }
                }
                if (answer !== 'ok')
                {
                    return frame - from;
                }
                space.settle();
                new Uint8Array(run.memory.buffer, frameAt(table, frame), F)[0] = frame;
            }
            return frame - from;
        },
        /** The pages of the keeper's, by the words of each. */
        held: ()=>Array.from({ length: run.pages.count }, (_, k)=>run.pages.holderOf(
            run.pages.first + k)).filter(({ by })=>by === 'cache').length,
        put: (/** @type {string} */ name, length = 1692)=>
            reader.put(name, new Uint8Array(length).fill(length & 255)) };
};
/** The account's count of the cache's pages is what their words say. @param {any} b */
const counted = b=>assert.equal(b.run.pages.figures().cached, b.held());

test('a RAM a program keeps full has room for bodies that come later, to the floor, and none has'
    + ' to wait; with no floor all are refused', async()=>{
    for (const floor of [0, 2 * MIB])
    {
        const b = await bottle({ floor });
        assert.equal(b.fill(700), 700, 'past the RAM');
        let put = 0;
        for (let n = 0; n < 300; n++)
        {
            put += b.put(`code/${n}`) ? 1 : 0;
            n % 10 === 0 && b.fill(5, 700 + n / 2);
        }
        assert.equal(put, floor === 0 ? 0 : 300);
        if (floor > 0)
        {
            for (let n = 0; n < 300; n++)
            {
                assert.equal(b.reader.look(`code/${n}`), 'hot');
            }
            counted(b);
        }
        b.run.close();
    }
});

test('a cache past its floor gives a program what is over it and no more', async()=>{
    // No page file: what the program lacks the cache alone can give.
    const b = await bottle({ floor: 4 * MIB, filed: false });
    for (let n = 0; n < 160; n++)
    {
        b.put(`blocks/${n}`, 60_000);
    }
    assert.ok(b.held() > 128);
    b.fill(COUNT);
    counted(b);
    assert.ok(b.held() >= 60 && b.held() <= 72, `${b.held()} pages of a floor of 64`);
    assert.ok(b.run.pages.figures().floor === 64);
    b.run.close();
});

test('without a page file the limit is less by the floor from the start: every frame it lets a'
    + ' program map has its page, whatever the cache holds', async()=>{
    for (const bodies of [0, 40, 300])
    {
        const plain = await bottle({ floor: 0, filed: false });
        const most = plain.fill(COUNT);
        plain.run.close();
        const b = await bottle({ floor: 4 * MIB, filed: false });
        for (let n = 0; n < bodies; n++)
        {
            b.put(`blocks/${n}`, 60_000);
        }
        const mapped = b.fill(COUNT);
        assert.ok(mapped < most && mapped >= most - 72, `${mapped} of ${most}`);
        for (let frame = 0; frame < mapped; frame++)
        {
            assert.equal(new Uint8Array(b.run.memory.buffer, frameAt(b.table, frame), 1)[0],
                frame & 255);
        }
        assert.ok(b.put('late'), 'and a body that comes later its room');
        counted(b);
        b.run.close();
    }
});

test('the count of the cache\'s pages holds through puts, drops, holds, sweeps and a program that'
    + ' comes and goes', async()=>{
    const b = await bottle({ floor: 3 * MIB });
    let seed = 7;
    const below = (/** @type {number} */ most)=>{
        seed = Math.imul(seed, 48271) >>> 1;
        return seed % most;
    };
    let mapped = b.fill(500);
    for (let turn = 0; turn < 600; turn++)
    {
        const n = below(80);
        const what = below(6);
        what < 2 && b.put(`body/${n}`, 100 + below(90_000));
        what === 2 && b.reader.drop(`body/${n}`);
        what === 3 && b.reader.hold(`held/${n % 8}`, 1000 + below(200_000));
        what === 4 && b.reader.abandon(`held/${n % 8}`);
        if (what === 5)
        {
            below(2) === 0 ? mapped += b.fill(8, mapped)
                : (b.space.unmap((mapped -= 8) * F, 8 * F), b.space.settle());
        }
        if (turn % 40 === 0)
        {
            b.keeper.sweep();
            counted(b);
            const { floor, cached } = b.run.pages.figures();
            assert.ok(b.run.pages.free() >= -1, `${b.run.pages.free()} free`);
            assert.ok(cached >= 0 && floor === 48);
        }
    }
    counted(b);
    b.run.close();
});

test('a keeper closed or gone leaves its floor kept, and the next has it', async()=>{
    for (const gone of [false, true])
    {
        const run = await createMemory({ memory: { hot: 32 * MIB, cacheFloor: 4 * MIB },
            threads: 4 });
        const other = openMemory(run.memory);
        const all = run.pages.free();
        const keeper = await other.openKeeper({ disk: null });
        const reader = other.reader({ ...keeper.calls });
        for (let n = 0; n < 200; n++)
        {
            reader.put(`body/${n}`, new Uint8Array(60_000));
        }
        assert.ok(run.pages.figures().cached > 64);
        if (gone)
        {
            run.identities.gone(other.identity.id, { ended: true });
        }
        else
        {
            keeper.close();
        }
        assert.equal(run.pages.figures().cached, 0);
        assert.equal(run.pages.free(), all);
        let taken = 0;
        for (let page = run.pages.take(); page !== null; page = run.pages.take())
        {
            run.pages.placed(page.page);
            taken++;
        }
        assert.equal(taken, all);
        const next = await run.openKeeper({ disk: null });
        assert.ok(run.reader({ ...next.calls }).put('body', new Uint8Array(60_000)));
        run.close();
    }
});

test('a run of pages asked in a full RAM is made of the program\'s frames, not of the floor; more'
    + ' than half the RAM is no floor', async()=>{
    const b = await bottle({ floor: 4 * MIB });
    for (let n = 0; n < 60; n++)
    {
        b.put(`blocks/${n}`, 60_000);
    }
    b.fill(700);
    const held = b.held();
    assert.ok(b.run.place(MIB) > 0);
    assert.ok(b.held() >= Math.min(held, 60), `${b.held()} of ${held}`);
    counted(b);
    b.run.close();
    await assert.rejects(createMemory({ memory: { hot: 32 * MIB, cacheFloor: 17 * MIB } }),
        /a cache's floor of .* more than half/);
});

test('pages and runs of them asked by others of a full RAM leave the cache at its floor: of the'
    + ' frames with a page file, of the cache past its floor without one', async()=>{
    for (const filed of [true, false])
    {
        const b = await bottle({ floor: 4 * MIB, filed });
        for (let n = 0; n < 120; n++)
        {
            b.put(`blocks/${n}`, 60_000);
        }
        const from = b.held();
        assert.ok(from > 100);
        b.fill(filed ? 700 : b.run.pages.free());
        let placed = 0;
        for (let k = 0; k < 40; k++)
        {
            const bytes = k % 4 === 0 ? 512 * 1024 : F;
            try
            {
                b.run.place(bytes);
                placed++;
            }
            catch (e){
                assert.ok(!filed, `place ${k}: ${e}`);
            }
            assert.ok(b.held() >= 64, `${b.held()} after ${k}`);
        }
        assert.ok(filed || (b.held() < from && placed > 10), `${from} to ${b.held()}, ${placed}`);
        counted(b);
        b.run.close();
    }
});

test('the report says the floor, what the cache holds and lacks of it, and the takes it stopped',
    async()=>{
        const b = await bottle({ floor: 4 * MIB });
        const at = ()=>{
            const { floor, cached, floorLacks, floorStops } = b.run.pages.figures();
            return { floor, cached, floorLacks, floorStops };
        };
        const { cached } = at();
        assert.deepEqual(at(), { floor: 64, cached, floorLacks: 64 - cached, floorStops: 0 });
        b.fill(300);
        assert.equal(at().floorStops, 0, 'none while there are pages past it');
        b.fill(400, 300);
        assert.ok(at().floorStops > 0);
        for (let n = 0; n < 90; n++)
        {
            b.put(`blocks/${n}`, 60_000);
        }
        assert.equal(at().floorLacks, 0);
        b.run.close();
    });

test('a disk that takes no more: bodies still have the floor, and the program is refused, not the'
    + ' cache', async()=>{
    const b = await bottle({ floor: 2 * MIB });
    const mapped = b.fill(480);
    b.disk.full = true;
    const more = b.fill(200, mapped);
    assert.ok(more < 60, `${more} frames past a full disk`);
    let put = 0;
    for (let n = 0; n < 200; n++)
    {
        put += b.put(`code/${n}`) ? 1 : 0;
    }
    assert.equal(put, 200);
    // With room on it again every frame is what was written.
    b.disk.full = false;
    for (let frame = 0; frame < mapped + more; frame++)
    {
        for (let turn = 0; turn < 20 && b.space.fault(frame) !== 'ok'; turn++)
        {
            b.space.settle();
        }
        assert.equal(new Uint8Array(b.run.memory.buffer, frameAt(b.table, frame), 1)[0],
            frame & 255);
    }
    counted(b);
    b.run.close();
});

test('a floor full of bodies: one more has its place as the coldest go to the disk; refused, and'
    + ' counted, only where none may go', async()=>{
    for (const [flags, all] of /** @type {[number, boolean][]} */ ([[0, true],
        [reserveFlags({ onlyCopy: true, disk: 'run' }), true],
        [reserveFlags({ onlyCopy: true, disk: 'never' }), false]]))
    {
        const b = await bottle({ floor: 2 * MIB });
        b.fill(700);
        let put = 0;
        for (let n = 0; n < 200; n++)
        {
            put += b.reader.put(`code/${n}`, new Uint8Array(30_000).fill(n), flags) ? 1 : 0;
            n % 20 === 0 && await new Promise(resolve=>setTimeout(resolve, 1));
        }
        assert.ok(b.held() <= 32, `${b.held()} pages of a floor of 32`);
        assert.equal(b.keeper.figures().refusedRoom, 200 - put);
        if (all)
        {
            assert.equal(put, 200);
            for (let n = 0; n < 200; n++)
            {
                const whole = ()=>b.reader.with(`code/${n}`,
                    (/** @type {Uint8Array} */ v)=>v.every(byte=>byte === n));
                // A cold one is brought back by the first read, for the next.
                assert.equal(whole() ?? whole(), true, `code ${n}`);
            }
        }
        else
        {
            assert.ok(put > 30 && put < 70, `${put} put`);
        }
        counted(b);
        b.run.close();
    }
});

test('a keeper a host opens over run.arena has the floor as the run\'s own; the host\'s ranges'
    + ' there are no part of it; its thread gone, the floor is kept for the next', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB, cacheFloor: 4 * MIB }, threads: 4 });
    const other = openMemory(run.memory);
    const at = run.arena.take(20 * F);
    assert.equal(run.pages.figures().cached, 0, 'a host\'s range');
    const keeper = await openKeeper({ memory: other.arena, budget: 16 * MIB, disk: null });
    const reader = createReader({ shared: keeper.shared, keeper: keeper.calls });
    const { cached } = run.pages.figures();
    assert.ok(cached > 0, 'its index');
    for (let page = run.pages.take(); page !== null; page = run.pages.take())
    {
        run.pages.placed(page.page);
    }
    for (let n = 0; n < 30; n++)
    {
        assert.equal(reader.put(`code/${n}`, new Uint8Array(60_000).fill(n)), true, `code ${n}`);
    }
    assert.ok(run.pages.figures().cached > cached + 20);
    run.arena.give(at, 20 * F);
    assert.equal(run.pages.figures().cached + run.pages.figures().floorLacks, 64);
    run.identities.gone(other.identity.id, { ended: true });
    assert.deepEqual([run.pages.figures().cached, run.pages.figures().floorLacks], [0, 64]);
    run.close();
});
