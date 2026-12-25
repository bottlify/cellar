/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { FRAME_BYTES as F, deltaOf, frameAt, mapFrame } from './frame-table.js';
import { lentRun } from './frames-lent.fixture.js';
import { createMemory } from './memory.js';
import { framesBytes, openFrames } from './frames.js';
import { openQuiet, quietBytes } from './quiet.js';

test('without a window frames far apart in their addresses lie side by side: the memory is as long'
    + ' as what is taken and a step', async()=>{
    const r = await lentRun({ frames: 1024, ram: 1024 });
    const [{ space, table, read, write }] = r.spaces;
    for (let stretch = 0; stretch < 3; stretch++)
    {
        assert.equal(space.map((stretch * 256 + 40 * stretch) * F, 3 * F), 'ok');
        const used = r.pages.first + r.pages.count - r.pages.free();
        assert.ok(r.memory.buffer.byteLength <= (used + 32) * F,
            `${r.memory.buffer.byteLength / F} pages for ${used}`);
    }
    // Nor for a frame's old neighbours' sake: the place beside them lies past the end.
    assert.equal(space.map(200 * F, F), 'ok');
    assert.ok(r.memory.buffer.byteLength <= (r.pages.first + r.pages.count - r.pages.free() + 32)
        * F);
    // One that grows on is one run, and a frame put out comes back where it lay.
    for (let at = 780; at < 980; at += 8)
    {
        assert.equal(space.map(at * F, 8 * F), 'ok');
        assert.equal(deltaOf(table[at + 7]), deltaOf(table[780]));
    }
    // Another's page in its way: it goes on in a row again, with room, and not a page at a time.
    assert.ok(r.pages.takeAt(frameAt(table, 979) / F + 1, 1));
    assert.equal(space.map(980 * F, F), 'ok');
    r.pages.take();
    r.pages.take();
    for (let at = 981; at < 1012; at++)
    {
        assert.equal(space.map(at * F, F), 'ok');
        assert.equal(deltaOf(table[at]), deltaOf(table[980]));
    }
    const delta = deltaOf(table[804]);
    write(804 * F, 42);
    space.evictNow(800 * F, 8 * F);
    space.settle();
    assert.equal(read(804 * F), 42);
    assert.equal(deltaOf(table[804]), delta);
});

test('ranges that grow by turns, a frame at a time, stay in rows: few neighbours part', async()=>{
    for (const [ranges, each] of [[2, 64], [4, 64], [8, 64]])
    {
        const r = await lentRun({ frames: 1024, ram: 1024 });
        const [{ space, table }] = r.spaces;
        const wide = 1024 / ranges;
        const lengths = Array.from({ length: ranges }, ()=>0);
        let seed = 5;
        for (let left = ranges * each; left > 0;)
        {
            seed = Math.imul(seed, 48271) >>> 1;
            const k = seed % ranges;
            if (lengths[k] < each)
            {
                assert.equal(space.map((k * wide + lengths[k]++) * F, F), 'ok');
                left--;
            }
        }
        let apart = 0;
        for (let frame = 1; frame < 1024; frame++)
        {
            apart += frame % wide > 0 && frame % wide < each
                && deltaOf(table[frame]) !== deltaOf(table[frame - 1]) ? 1 : 0;
        }
        assert.ok(apart <= 0.1 * ranges * each, `${apart} of ${ranges * each}`);
    }
});

test('layout changes invalidate readers on every opening', async()=>{
    const r = await lentRun();
    const [{ space }] = r.spaces;
    const peer = r.reopen(0, r.reader).space;
    let seen = peer.layoutEpoch();
    const changed = ()=>{
        assert.notEqual(peer.layoutEpoch(), seen);
        seen = space.layoutEpoch();
        assert.equal(peer.layoutEpoch(), seen);
        assert.equal(seen & 1, 0);
    };
    assert.equal(space.map(0, F), 'ok');
    changed();
    space.trim(r.pages.count);
    changed();
    space.fault(0);
    changed();
    space.evictNow(0, F);
    changed();
    space.settle();
    space.pageIn(0, F);
    changed();
    space.unmap(0, F);
    changed();
    r.putFile('file', F);
    space.source(0, F, r.fileOf('file', 0).source);
    changed();
    space.fault(0);
    changed();
    assert.equal(space.figures().lent, 1);
    space.locked(()=>assert.equal(peer.layoutEpoch() & 1, 1));
    changed();
});

test('detach and a shared destination change the word a guest loads', async()=>{
    const r = await lentRun({ spaces: 2 });
    const [a, b] = r.spaces;
    const word = new Int32Array(r.memory.buffer, b.space.layoutEpochAt, 1);
    assert.equal(a.space.map(0, F), 'ok');
    assert.equal(b.space.map(0, 2 * F), 'ok');
    const before = Atomics.load(word, 0);
    assert.equal(b.space.pin(F, F), 'ok');
    const pins = b.space.epoch();
    assert.equal(b.space.detach(F, F, 4 * F), 'ok');
    const moved = Atomics.load(word, 0);
    assert.notEqual(moved, before);
    b.space.release(F, F, pins);
    const parent = a.space.share(0, F);
    assert.ok(parent);
    const released = b.space.layoutEpoch();
    assert.ok(b.space.share(0, F, parent));
    assert.notEqual(Atomics.load(word, 0), released);
    assert.equal(Atomics.load(word, 0), b.space.layoutEpoch());
});

test('frame kinds describe current pages and backing counts survive eviction', async()=>{
    const r = await lentRun({ spaces: 2 });
    const [{ space, read }, peer] = r.spaces;
    assert.equal(space.map(0, 2 * F), 'ok');
    assert.equal(space.map(2 * F, F, { deferred: true }), 'ok');
    assert.equal(space.figures().fallbackPages, 0);
    assert.equal(space.kindOf(2), 'unknown');
    assert.equal(read(2 * F), 0);
    r.putFile('data', F);
    assert.equal(space.source(3 * F, F, r.fileOf('data', 3).source), 'ok');
    assert.equal(space.source(4 * F, F, { fill: ()=>true, writable: ()=>false }), 'ok');
    assert.equal(space.pageIn(3 * F, 2 * F), 'ok');
    assert.equal(peer.space.map(0, F), 'ok');
    assert.equal(peer.space.figures().fallbackPages, 1);
    const binding = peer.space.share(0, F);
    assert.ok(binding);
    assert.equal(space.map(5 * F, F), 'ok');
    assert.ok(space.share(5 * F, F, binding));
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(space.kindOf),
        ['own', 'own', 'own', 'lent', 'own', 'shared']);
    space.evictNow(0, F);
    space.settle();
    assert.equal(space.kindOf(0), 'unknown');
    assert.equal(read(0), 0);
    const { mapped, zeroFaults, filled, pagesIn, lent, lentNow, shared } = space.figures();
    assert.deepEqual([mapped, zeroFaults, filled, pagesIn, lent, lentNow, shared],
        [4, 1, 1, 1, 1, 1, 1]);
});

test('a growing heap keeps its runs across scattered decommits under pressure', async()=>{
    const r = await lentRun({ frames: 512, ram: 512 });
    const [{ space, table, write, read }] = r.spaces;
    assert.equal(space.map(0, 320 * F), 'ok');
    assert.equal(space.map(320 * F, 160 * F), 'ok');
    const runs = ()=>table.subarray(1, 480).reduce((n, entry, i)=>
        n + Number(deltaOf(entry) !== deltaOf(table[i])), 1);
    const before = runs();
    const held = space.figures().held;
    for (let pass = 0; pass < 12; pass++)
    {
        for (let i = 320; i < 480; i += 4)
        {
            write(i * F, 42);
            assert.ok(space.unmap(i * F, 2 * F));
        }
        assert.equal(space.figures().held, held - 80);
        for (let i = 477; i >= 320; i -= 4)
        {
            assert.equal(space.map(i * F, F), 'ok');
            assert.equal(space.map((i - 1) * F, F), 'ok');
            assert.equal(read((i - 1) * F), 0);
        }
        assert.equal(space.figures().held, held);
    }
    assert.equal(space.figures().fallbackPages, 0);
    assert.equal(runs(), before);
});

test('an audit names a frame whose entry reads a page not its own, or one paged out', async()=>{
    const r = await lentRun({ spaces: 1 });
    const [{ space, table }] = r.spaces;
    assert.equal(space.map(0, 3 * F), 'ok');
    space.evictNow(2 * F, F);
    space.settle();
    assert.deepEqual({ ...space.audit(), first: [] }, { checked: 3, wrong: 0, first: [] });
    // A stale store over frame 0: it maps frame 1's page, as a lost update would leave it.
    const kept = table[0];
    Atomics.store(table, 0, (deltaOf(table[1]) + F) >>> 0);
    const wrong = space.audit();
    assert.equal(wrong.wrong, 1);
    assert.equal(wrong.first[0].frame, 0);
    Atomics.store(table, 0, kept);
    // Frame 2, written out, its old place mapped again with no check.
    const out = table[2];
    Atomics.store(table, 2, (deltaOf(table[1]) - F) >>> 0);
    assert.deepEqual(space.audit().first.map(one=>one.frame), [2]);
    Atomics.store(table, 2, out);
    assert.equal(space.audit().wrong, 0);
});

test('an audit reads no page owner for a frame with no page', async()=>{
    const r = await lentRun({ spaces: 1 });
    const [{ space, table, write }] = r.spaces;
    assert.equal(space.map(0, 2 * F), 'ok');
    write(F, 7);
    space.discard(F, F);
    assert.equal(space.kindOf(1), 'unknown');
    assert.equal(space.audit().wrong, 0);
    // The page-less frame mapped again with no check: named, its owner none.
    const kept = table[1];
    Atomics.store(table, 1, (deltaOf(table[0]) - F) >>> 0);
    const [wrong] = space.audit().first;
    assert.deepEqual([wrong.frame, wrong.owner], [1, -1]);
    Atomics.store(table, 1, kept);
});

test('a range asked in a row lies in one before pages given back in pieces, and in given ones where'
    + ' they lie so; whether it does is said', async()=>{
    const r = await lentRun({ frames: 512, ram: 256 });
    const [{ space, read, write }] = r.spaces;
    assert.equal(space.map(0, 64 * F), 'ok');
    const free = ()=>r.pages.figures().touchedFree;
    for (let frame = 0; frame < 64; frame += 2)
    {
        space.unmap(frame * F, F);
    }
    space.settle();
    assert.ok(free() >= 32);
    assert.equal(space.map(100 * F, 16 * F), 'ok');
    assert.equal(space.inRow(100 * F, 16 * F), false, 'of the pieces, as any range is');
    const { touched } = r.pages.figures();
    assert.equal(space.map(200 * F, 16 * F, { row: true }), 'ok');
    assert.equal(space.inRow(200 * F, 16 * F), true);
    assert.equal(r.pages.figures().touched, touched + 16);
    write(215 * F + 9, 5);
    assert.equal(read(215 * F + 9), 5);
    // Given back whole, the next one lies there.
    space.unmap(200 * F, 16 * F);
    space.settle();
    assert.equal(space.map(300 * F, 16 * F, { row: true }), 'ok');
    assert.equal(space.inRow(300 * F, 16 * F), true);
    assert.equal(r.pages.figures().touched, touched + 16, 'none never touched taken again');
    assert.equal(space.inRow(299 * F, 2 * F), false, 'a frame with no page is in no row');
    assert.equal(space.audit().wrong, 0);
});

/**
 * A program that holds up to `cap` frames of 192 MiB: ranges of 1 to 255 at the lowest addresses
 * free, taken and given back at random past seven tenths of it, and now and then a small place
 * that stays. What it held at the most, its places with it, and the pages ever touched after each
 * quarter; all in pages.
 *
 * @param {number} seed @param {number} steps @param {boolean} [gives]
 */
const breathes = async(seed, steps, gives = true)=>{
    const count = 16384;
    const cap = 1536;
    const run = await createMemory({ memory: { hot: 192 << 20 }, threads: 4 });
    const nullFrame = run.place(F);
    const table = new Uint32Array(run.memory.buffer, run.place(count * 4), count);
    for (let frame = 0; frame < count; frame++)
    {
        mapFrame(table, nullFrame, frame, -1);
    }
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 4 })),
        slots: 4, identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
        at: run.place(framesBytes({ count, pageCount: run.pages.count })), pageFile: null });
    let state = seed;
    const next = (/** @type {number} */ n)=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % n;
    };
    const before = run.pages.figures().touched;
    const busy = new Uint8Array(count);
    /** @type {[number, number][]} */
    const live = [];
    /** @type {number[]} */
    const touched = [];
    let held = 0;
    let most = 0;
    let places = 0;
    for (let n = 1; n <= steps; n++)
    {
        if (held < (gives ? 0.7 : 1) * cap || (held < cap && next(2) === 0))
        {
            const length = next(10) === 0 ? 16 + next(240) : 1 + next(16);
            let at = 0x800;
            for (let k = 0; k < length; k++)
            {
                if (busy[at + k] !== 0)
                {
                    at += k + 1;
                    k = -1;
                }
            }
            assert.equal(space.map(at * F, length * F), 'ok');
            busy.fill(1, at, at + length);
            live.push([at, length]);
            held += length;
            most = Math.max(most, held + places);
        }
        else if (gives)
        {
            const [[at, length]] = live.splice(next(live.length), 1);
            assert.equal(space.unmap(at * F, length * F), true);
            busy.fill(0, at, at + length);
            held -= length;
        }
        n % 50 === 0 && space.settle();
        if (n % 300 === 0)
        {
            const pages = 1 + next(4);
            assert.ok(run.place(pages * F) > 0);
            places += pages;
        }
        n % (steps / 4) === 0 && touched.push(run.pages.figures().touched - before);
    }
    return { most, places, touched, length: run.memory.buffer.byteLength / F - before };
};

test('without a window a program that gives memory back and takes it again touches no page anew'
    + ' while those given back lie free', async()=>{
    for (const seed of [1, 2, 3])
    {
        const { most, places, touched } = await breathes(seed, 4000);
        // The rest: pages waiting for quiet as others are taken, and the states'.
        assert.ok(touched[3] <= most * 1.05 + 16, `seed ${seed}: ${touched} pages touched for`
            + ` ${most} held at the most, ${places} of them places`);
        assert.ok(touched[3] - touched[1] <= places + 0.03 * most, `seed ${seed}: ${touched}, it`
            + ' grows on');
    }
    const { most, touched, length } = await breathes(1, 400, false);
    assert.ok(touched[3] <= most + 16, `${touched[3]} touched of ${most} by one that only takes`);
    assert.ok(length <= most + 128, `${length} pages long for ${most}`);
});
