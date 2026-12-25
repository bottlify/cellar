/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A RAM full of frames a program wrote, with a page file that takes none of them (no disk, a full
 * one): the frames that may go, a file's not written, are found by what they are and not by a walk
 * over all that cannot. A disk with room again is found with one frame.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { FRAME_BYTES as F, frameAt, isUnmapped, mapFrame } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { createMemory, openMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';

const MIB = 1 << 20;
/** Where a file's frames begin. */
const FILE = 4096;
const COUNT = 8192;

/** @param {number} hot @param {number} [spaces] */
const full = async(hot, spaces = 1)=>{
    const run = await createMemory({ memory: { hot, limit: 2 * hot }, threads: 4,
        diskRoom: 8 * hot });
    const nullFrame = run.place(F);
    const disk = { takes: false, asked: 0, held: new Map(),
        /** Called as a file's frame is filled, its page there and not said resident yet. */
        filling: ()=>{} };
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
        identity: run.identity });
    const made = Array.from({ length: spaces }, (_, its)=>{
        const at = run.place(framesBytes({ count: COUNT, pageCount: run.pages.count }));
        const table = new Uint32Array(run.memory.buffer, run.place(COUNT * 4), COUNT);
        for (let frame = 0; frame < COUNT; frame++)
        {
            mapFrame(table, nullFrame, frame, -1);
        }
        const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
            at, pageFile: {
                evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
                    disk.asked++;
                    disk.takes && disk.held.set(`${its}/${name}`, view.slice());
                    return disk.takes;
                },
                restore: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
                    view.set(disk.held.get(`${its}/${name}`));
                    return true;
                },
                drop: (/** @type {string} */ name)=>void disk.held.delete(`${its}/${name}`),
            } });
        const byteOf = (/** @type {number} */ frame)=>
            new Uint8Array(run.memory.buffer, frameAt(table, frame), 1)[0];
        return { space, table, byteOf,
            file: (/** @type {number} */ length)=>assert.equal(space.source(FILE * F, length * F,
                { fill: (/** @type {number} */ frame, /** @type {Uint8Array} */ bytes)=>{
                    disk.filling();
                    bytes.fill(frame & 255);
                    return true;
                }, writable: ()=>false }), 'ok'),
            /** Frames written till `left` pages are free: how many. */
            write(/** @type {number} */ left, from = 0){
                let frame = from;
                for (; run.pages.free() > left && space.map(frame * F, F) === 'ok'; frame++)
                {
                    new Uint8Array(run.memory.buffer, frameAt(table, frame), F).fill(frame & 255);
                }
                return frame;
            },
            /** Frame `frame` read as a thread does: faulted where it is not there, settled. */
            read(/** @type {number} */ frame){
                for (let turn = 0; turn < 20 && (isUnmapped(table, frame, nullFrame)
                    || (table[frame] & 1) !== 0); turn++)
                {
                    if (space.fault(frame) === 'failed')
                    {
                        return -1;
                    }
                    space.settle();
                }
                return byteOf(frame);
            } };
    });
    return { run, disk, spaces: made };
};

test('a miss costs as much in a RAM of 256 MiB as in one of 32, whatever lies there that cannot go',
    async()=>{
        /** @type {number[]} */
        const looks = [];
        for (const hot of [32 * MIB, 256 * MIB])
        {
            const { run, spaces: [s], disk } = await full(hot);
            s.file(40);
            const written = s.write(16);
            const pass = ()=>{
                for (let k = 0; k < 40; k++)
                {
                    assert.equal(s.read(FILE + k), (FILE + k) & 255);
                }
            };
            // The first finds the page file takes none, by its laps.
            pass();
            const { looked, trimmed } = s.space.figures();
            const { asked } = disk;
            pass();
            pass();
            looks.push((s.space.figures().looked - looked) / 80);
            assert.ok(s.space.figures().trimmed - trimmed <= 200, 'none trimmed that stays');
            assert.ok(disk.asked - asked <= 2, `${disk.asked - asked} asked`);
            for (let frame = 0; frame < written; frame += 7)
            {
                assert.equal(s.byteOf(frame), frame & 255);
            }
            assert.equal(s.space.audit().wrong, 0);
            run.close();
        }
        assert.ok(looks[1] <= 4 && Math.abs(looks[1] - looks[0]) < 1, `${looks} looks a miss`);
    });

test('every frame of a file goes before a map is refused, wherever it lies and however it came'
    + ' there; one written since stays', async()=>{
    const { run, spaces: [s] } = await full(64 * MIB);
    s.file(300);
    for (let k = 0; k < 300; k++)
    {
        s.read(FILE + k);
    }
    for (let k = 0; k < 300; k += 10)
    {
        // Its program writes it: its own from now on.
        s.space.own((FILE + k) * F, F);
        new Uint8Array(run.memory.buffer, frameAt(s.table, FILE + k), 1)[0] = 200;
    }
    s.space.evictNow(FILE * F, 100 * F);
    s.space.settle();
    for (let k = 0; k < 100; k++)
    {
        s.read(FILE + k);
    }
    let n = 0;
    for (let turn = 0; turn < 3; n++)
    {
        const answer = s.space.map(n * F, F);
        s.space.settle();
        turn = answer === 'ok' ? 0 : turn + 1;
        n -= answer === 'ok' ? 0 : 1;
    }
    assert.equal(run.pages.free(), 0);
    const there = Array.from({ length: 300 }, (_, k)=>k)
        .filter(k=>s.space.kindOf(FILE + k) !== 'unknown');
    assert.deepEqual(there, Array.from({ length: 30 }, (_, k)=>k * 10));
    there.forEach(k=>assert.equal(s.byteOf(FILE + k), 200));
    run.close();
});

test('a disk with room again is found: at once where nothing else can go, else within a second or'
    + ' so, with one frame asked', async()=>{
    const { run, disk, spaces: [s] } = await full(32 * MIB);
    const written = s.write(0);
    assert.equal(s.space.map(written * F, F), 'failed');
    const { asked } = disk;
    const { looked } = s.space.figures();
    assert.equal(s.space.map(written * F, F), 'failed');
    assert.equal(disk.asked - asked, 1);
    assert.ok(s.space.figures().looked - looked <= 2, 'and no lap');
    disk.takes = true;
    let answer = s.space.map(written * F, F);
    s.space.settle();
    answer = answer === 'ok' ? answer : s.space.map(written * F, F);
    assert.equal(answer, 'ok');
    // Trusted again: as many as are wanted go at once, not one a time.
    s.space.map((written + 1) * F, 8 * F);
    s.space.settle();
    assert.equal(s.space.map((written + 1) * F, 8 * F), 'ok');
    for (let frame = 0; frame < written; frame++)
    {
        assert.equal(s.read(frame), frame & 255);
    }
    run.close();
    // With a file's frames to go meanwhile.
    const real = Date.now;
    let now = 1e12;
    Date.now = ()=>now;
    try
    {
        const b = await full(32 * MIB);
        const [t] = b.spaces;
        t.file(40);
        t.write(8);
        const pass = ()=>Array.from({ length: 40 }, (_, k)=>t.read(FILE + k));
        pass();
        const before = b.disk.asked;
        for (let k = 0; k < 10; k++)
        {
            now += 90;
            pass();
        }
        assert.equal(b.disk.asked, before, 'not within a second');
        now += 200;
        pass();
        assert.equal(b.disk.asked, before + 1);
        b.disk.takes = true;
        now += 1100;
        pass();
        assert.ok(b.disk.held.size > 0);
        b.run.close();
    }
    finally
    {
        Date.now = real;
    }
});

test('the clean frames of another space go for this one, with no lap over what stays', async()=>{
    const { run, spaces: [a, b] } = await full(64 * MIB, 2);
    b.file(100);
    for (let k = 0; k < 100; k++)
    {
        b.read(FILE + k);
    }
    b.write(400);
    let n = a.write(0);
    const more = ()=>{
        const answer = a.space.map(n * F, F);
        a.space.settle();
        n += answer === 'ok' ? 1 : 0;
        return answer;
    };
    for (let turn = 0; turn < 10; turn++)
    {
        more();
    }
    // The run's clock takes a step of the account's hand for each page it looks at.
    const looked = ()=>run.pages.hand() + a.space.figures().looked + b.space.figures().looked;
    const before = looked();
    const had = n;
    for (let turn = 0; turn < 120; turn++)
    {
        more();
    }
    assert.ok(n - had >= 60, `${n - had} more`);
    const looks = looked() - before;
    assert.ok(looks < 1500, `${looks} looks`);
    assert.equal(Array.from({ length: 100 }, (_, k)=>b.space.kindOf(FILE + k))
        .filter(kind=>kind !== 'unknown').length, 0);
    run.close();
});

test('a frame looked at as it is filled is found again once it is there', async()=>{
    const { run, disk, spaces: [a, b] } = await full(32 * MIB, 2);
    b.file(20);
    b.read(FILE);
    let n = a.write(0);
    const more = ()=>{
        n += a.space.map(n * F, F) === 'ok' ? 1 : 0;
        a.space.settle();
    };
    more();
    more();
    more();
    assert.equal(b.space.kindOf(FILE), 'unknown');
    // A page free, taken for the frame being filled, as another space looks for room.
    a.space.unmap(0, F);
    a.space.settle();
    disk.filling = more;
    assert.equal(b.read(FILE + 1), (FILE + 1) & 255);
    disk.filling = ()=>{};
    assert.equal(b.space.kindOf(FILE + 1), 'own');
    const had = n;
    more();
    more();
    assert.ok(n > had);
    assert.equal(b.space.kindOf(FILE + 1), 'unknown');
    run.close();
});

test('no page to be had and none to come: each ask is refused alike, on another opening too, a wait'
    + ' is as long as it was asked for, and the frames that stay are not trimmed', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4, diskRoom: 0 });
    const nullFrame = run.place(F);
    const table = new Uint32Array(run.memory.buffer, run.place(COUNT * 4), COUNT);
    for (let frame = 0; frame < COUNT; frame++)
    {
        mapFrame(table, nullFrame, frame, -1);
    }
    const quietAt = run.place(quietBytes({ slots: 8 }));
    const at = run.place(framesBytes({ count: COUNT, pageCount: run.pages.count }));
    const opened = (/** @type {any} */ mine)=>openFrames({ memory: run.memory, table, nullFrame,
        pages: mine.pages, at, pageFile: null, quiet: openQuiet({ memory: run.memory, at: quietAt,
            slots: 8, identity: mine.identity }) });
    const first = opened(run);
    const other = openMemory(run.memory);
    const second = opened(other);
    assert.equal(first.map(0, F), 'ok');
    const source = { fill: ()=>true, writable: ()=>false };
    assert.equal(first.source(FILE * F, F, source), 'ok');
    assert.equal(second.source(FILE * F, F, source), 'ok');
    for (let page = run.pages.take(); page !== null; page = run.pages.take())
    {
        run.pages.placed(page.page);
    }
    const { trimmed } = first.figures();
    for (const space of [first, second])
    {
        for (let ask = 0; ask < 30; ask++)
        {
            assert.equal(space.fault(FILE), 'failed');
            space.settle();
        }
        const began = performance.now();
        space.waitRoom(60);
        const waited = performance.now() - began;
        assert.ok(waited >= 55 && waited < 200, `${waited} ms`);
    }
    assert.equal(first.figures().trimmed, trimmed);
    other.close();
    run.close();
});

test('the pages of a space\'s frame states are named, and go back as the space ends', async()=>{
    const { run, spaces: [s] } = await full(32 * MIB);
    assert.equal(s.space.map(0, F), 'ok');
    assert.equal(s.space.map(5000 * F, F), 'ok');
    const states = ()=>Array.from({ length: run.pages.count },
        (_, k)=>run.pages.holderOf(run.pages.first + k)).filter(({ name })=>name === 'states');
    assert.equal(states().length, 2, 'a page for each 4,096 frames');
    assert.equal(s.space.figures().statePages, 2);
    s.space.close({ end: true });
    assert.equal(states().length, 0);
    run.close();
});
