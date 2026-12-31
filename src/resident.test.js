/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What lies in memory at once below the hot RAM (`createMemory`'s `resident`): the pages past it
 * are held back while cold frames can go for a want, and let out where none can, where what went
 * comes straight back, and for a body that found no room.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { bodyOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { FRAME_BYTES as F, frameAt, mapFrame } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { createMemory, openMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';

const MIB = 1 << 20;
const COUNT = 4096;
const PAGES = 16;

const bottle = async({ hot = 64 * MIB, resident = 24 * MIB, filed = true } = {})=>{
    const run = await createMemory({ memory: { hot, resident, limit: filed ? 3 * hot : hot },
        threads: 4, diskRoom: filed ? 16 * hot : 0 });
    const keeper = await run.openKeeper({ segmentBytes: 4 * MIB, disk: filed ? memoryDisk() : null,
        diskBytes: 8 * hot });
    await keeper.ready();
    const nullFrame = run.place(F);
    const at = run.place(framesBytes({ count: COUNT, pageCount: run.pages.count }));
    const table = new Uint32Array(run.memory.buffer, run.place(COUNT * 4), COUNT);
    for (let frame = 0; frame < COUNT; frame++)
    {
        mapFrame(table, nullFrame, frame, -1);
    }
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, at,
        quiet: openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
            identity: run.identity }), pageFile: filed ? await keeper.openPageFile() : null });
    const words = ()=>new Int32Array(run.memory.buffer);
    return { run, keeper, space, reader: run.reader({ ...keeper.calls }),
        /** Frame `frame` mapped, its number written in it. */
        map(/** @type {number} */ frame){
            const answer = run.pages.withRoom(1, ()=>{
                const said = space.map(frame * F, F);
                return said === 'later' || said === 'failed' ? null : said;
            }, ()=>`frame ${frame}`);
            assert.equal(answer, 'ok');
            Atomics.store(words(), frameAt(table, frame) / 4, frame + 1);
        },
        /** What frame `frame` holds, brought back where it is out. */
        read(/** @type {number} */ frame){
            const answer = run.pages.withRoom(1, ()=>{
                const said = space.pin(frame * F, F);
                return said === 'later' || said === 'failed' ? null : said;
            }, ()=>`frame ${frame}`);
            assert.equal(answer, 'ok');
            const held = Atomics.load(words(), frameAt(table, frame) / 4);
            space.release(frame * F, F);
            return held;
        },
        touched: ()=>run.pages.figures().touched / PAGES,
        close(){
            space.close({ end: true });
            keeper.close();
            run.close();
        } };
};

test('a program past what may lie in memory has its cold frames put out, and touches no more',
    async()=>{
        const s = await bottle();
        assert.equal(s.run.pages.heldBack, 40 * PAGES);
        for (let frame = 0; frame < 40 * PAGES; frame++)
        {
            s.map(frame);
        }
        assert.equal(s.run.pages.heldBack, 40 * PAGES, 'none let out');
        assert.ok(s.touched() <= 24, `${s.touched()} MiB touched of 24`);
        assert.ok(s.space.figures().pagesOut > 16 * PAGES);
        s.close();
    });

test('where no frame can go the pages held back are let out, and only then is a want refused',
    async()=>{
        const s = await bottle({ filed: false });
        let mapped = 0;
        assert.throws(()=>{
            for (; mapped < 100 * PAGES; mapped++)
            {
                s.map(mapped);
            }
        });
        assert.ok(mapped > 50 * PAGES, `${mapped / PAGES} MiB of 64`);
        assert.equal(s.run.pages.heldBack, 0);
        s.close();
    });

test('a body with no room among pinned frames has pages held back', async()=>{
    const s = await bottle();
    for (let frame = 0; s.run.pages.free() > 4; frame++)
    {
        s.map(frame);
        assert.equal(s.space.pin(frame * F, F), 'ok');
    }
    const was = s.run.pages.heldBack;
    assert.equal(s.reader.put('large', bodyOf(2 * MIB, 5)), true);
    assert.equal(s.reader.with('large', bytes=>bytes[7]), bodyOf(8, 5)[7]);
    const { heldBack } = s.run.pages;
    assert.ok(heldBack < was && heldBack >= was - 128, 'as many as it takes');
    s.run.close();
});

/** `mib` in use over and over, 24 in memory: `rounds` of them, `seconds` of a clock each. */
const overAndOver = async(/** @type {any} */ t, /** @type {any} */ how)=>{
    const { rounds = 1, seconds = 1, from = 0, mib = 30 } = how;
    const s = await bottle();
    // From one second of the clock's ten, whichever it is.
    let clock = 1_800_000_000_000 + from * 1000;
    t.mock.method(Date, 'now', ()=>clock);
    const used = mib * PAGES;
    for (let frame = 0; frame < used; frame++)
    {
        s.map(frame);
    }
    const began = s.run.pages.heldBack;
    let came = 0;
    for (let round = 0; round < rounds; round++)
    {
        const was = s.space.figures().pagesIn;
        clock += seconds * 1000;
        for (let frame = 0; frame < used; frame++)
        {
            assert.equal(s.read(frame), frame + 1);
        }
        came = s.space.figures().pagesIn - was;
    }
    const letOut = began - s.run.pages.heldBack;
    s.close();
    return { came, letOut, left: s.run.pages.heldBack };
};

test('frames that come straight back for half a minute have the memory grow till they fit',
    async t=>{
        const { came, left } = await overAndOver(t, { rounds: 14, seconds: 5 });
        assert.equal(came, 0, 'none comes back at the last round');
        assert.ok(left > 0, 'no more than it needs');
    });

test('a burst of them, as a load makes, has it grow by 4 MiB each ten seconds and no more',
    async t=>{
        for (const from of [0, 4, 9])
        {
            const { came, letOut } = await overAndOver(t,
                { rounds: 18, seconds: 1, from, mib: 40 });
            assert.ok(came > 0, 'they come back');
            assert.equal(letOut, 128, `from second ${from}`);
            t.mock.restoreAll();
        }
    });

test('every thread sees what is held back, a gone one takes none with it, and it is within the RAM',
    async()=>{
        const run = await createMemory({ memory: { hot: 32 * MIB, resident: 16 * MIB },
            threads: 4 });
        const other = openMemory(run.memory);
        assert.equal(other.pages.heldBack, 16 * PAGES);
        assert.equal(run.pages.free() < 16 * PAGES, true);
        assert.equal(other.pages.more(1), true);
        other.pages.take();
        run.identity.identities.gone(other.identity.id);
        assert.equal(run.pages.heldBack, 12 * PAGES, 'a repair counts them again');
        while (run.pages.more(64))
        {
            // Until none is.
        }
        assert.deepEqual([run.pages.heldBack, run.pages.more(1)], [0, false]);
        run.close();
        await assert.rejects(createMemory({ memory: { hot: 32 * MIB, resident: 33 * MIB },
            threads: 4 }), RangeError);
        const all = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
        assert.deepEqual([all.pages.heldBack, all.pages.more(1)], [0, false]);
        all.close();
    });

test('a body refused a run in a memory full of frames has one made, and the next finds it',
    async()=>{
        // All of the RAM at once: none is held back.
        const s = await bottle({ hot: 32 * MIB, resident: 32 * MIB });
        let frame = 0;
        for (; frame < 40 * PAGES; frame++)
        {
            s.map(frame);
        }
        const body = bodyOf(2 * MIB, 5);
        let tries = 0;
        while (!s.reader.put(`picture ${tries}`, body) && tries < 20)
        {
            tries++;
            // What the program's thread does between two pictures: a page of its own, a settle.
            s.read(tries);
            s.space.settle();
        }
        assert.ok(tries < 5, `${tries} pictures lost`);
        s.close();
    });

test('a wait lets out pages once, however long it stands, and a report says why', async()=>{
    const run = await createMemory({ memory: { hot: 64 * MIB, resident: 16 * MIB }, threads: 4 });
    const { pages } = run;
    const held = /** @type {number[]} */ ([]);
    for (let one = pages.take(); one; one = pages.take())
    {
        pages.placed(one.page);
        held.push(one.page);
    }
    // The keeper of nobody may give, so a want is waited for; it is met 60 ms on.
    pages.setSpare(100);
    const was = pages.heldBack;
    const until = performance.now() + 60;
    const got = pages.withRoom(1, ()=>(performance.now() < until ? null : pages.take()),
        ()=>'one');
    assert.ok(got);
    assert.equal(was - pages.heldBack, 64);
    assert.deepEqual(pages.figures().letOut, [{ cause: 'stood', fromS: 0, pages: 64 }]);
    assert.equal(pages.more(100, 'body'), true);
    assert.equal(openMemory(run.memory).pages.more(1, 'body'), true);
    assert.deepEqual(pages.figures().letOut.slice(1), [{ cause: 'body', fromS: 0, pages: 164 }]);
    run.close();
});

test('a keeper refused on a thread that waits for a run asks for none over it', async()=>{
    const s = await bottle({ hot: 32 * MIB, resident: 32 * MIB });
    // Every frame lent out for a while: none can go, so the wait goes on.
    let pinned = 0;
    for (; s.run.pages.free() > 4; pinned++)
    {
        s.map(pinned);
        assert.equal(s.space.pin(pinned * F, F), 'ok');
    }
    const { pages } = s.run;
    const asked = ()=>pages.run()?.generation ?? 0;
    const body = bodyOf(2 * MIB, 5);
    let looks = 0;
    let replaced = 0;
    // As an urgent reserve: at each look of its wait the keeper is asked again, and refuses.
    const got = pages.withRoom(32, ()=>{
        const was = asked();
        const had = s.reader.put(`look ${looks}`, body);
        replaced += !had && was !== 0 && asked() !== was ? 1 : 0;
        if (++looks === 5)
        {
            while (pinned > 0)
            {
                s.space.release(--pinned * F, F);
            }
        }
        return had || looks > 200 ? { had } : null;
    }, ()=>'32 pages');
    assert.equal(replaced, 0, `the run asked for was let go of ${replaced} times`);
    assert.equal(got.had, true);
    s.close();
});
