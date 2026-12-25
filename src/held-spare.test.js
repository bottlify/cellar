/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A full bottle with no disk, its cache's segments of held memory part empty: what is let go of
 * there is the program's, whether a page is wanted or a charge asked of the commit limit.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { framesBytes, openFrames } from './frames.js';
import { closeTable } from './frames-space.fixture.js';
import { createMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';

const MIB = 1 << 20;
const F = 65536;
/** Of the length of a picture, in a block of 2 MiB. */
const SCRATCH = 1_360_000;

/** A run with no disk, and a space of frames over it that maps as a host does. */
const bottle = async()=>{
    const run = await createMemory({ memory: { hot: 64 * MIB }, threads: 4 });
    const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, disk: null, coldAfterMs: 1e6 });
    const reader = run.reader({ ...keeper.calls });
    run.place(F);
    const count = 2048;
    const table = new Uint32Array(run.memory.buffer, run.place(count * 4), count);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
        identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages, quiet,
        pageFile: null, at: run.place(framesBytes({ count, pageCount: run.pages.count })) });
    let at = 0;
    /** `frames` more mapped, room waited for where the answer is to come later. @param {number} frames */
    const map = frames=>{
        const ask = ()=>space.map(at * F, frames * F);
        let answer = ask();
        if (answer === 'later')
        {
            try
            {
                answer = run.pages.withRoom(frames, ()=>{
                    const now = ask();
                    return now === 'later' ? null : now;
                }, ()=>'no page');
            }
            catch {
                answer = 'failed';
            }
        }
        at += answer === 'ok' ? frames : 0;
        return answer;
    };
    return { run, keeper, reader, space, map,
        /** Mapped by `frames` at a time till refused: the MiB. @param {number} frames */
        fill(frames){
            const from = at;
            while (map(frames) === 'ok');
            return (at - from) / 16;
        },
        /** What the program may have beside what it has: all but bodies and the cache's lists. */
        empty: ()=>(keeper.figures().segmentBytes - keeper.placedBytes()) / MIB };
};

for (const frames of [1, 5, 64])
{
    for (const swept of [true, false])
    {
        const since = swept ? '' : ', no sweep since';
        test(`scratches let go of${since}, a program that commits ${frames}`
            + ' frames at a time has their room to the last page', async()=>{
            const b = await bottle();
            for (let i = 0; i < 20; i++)
            {
                assert.ok(b.reader.hold(`scratch/${i}`, SCRATCH));
            }
            b.keeper.sweep();
            for (let i = 0; i < 20; i++)
            {
                i % 4 === 0 || b.reader.abandon(`scratch/${i}`);
            }
            swept && b.keeper.sweep();
            b.fill(frames);
            b.fill(1);
            // Whole pages: the five that stay leave a part of one each.
            assert.ok(b.empty() <= 1, `${b.empty()} MiB empty in the segments as it was refused,`
                + ` ${b.run.pages.free()} pages free, ${b.run.pages.spare()} said spare`);
            assert.ok(b.run.pages.free() < 5, `${b.run.pages.free()}`);
            b.run.close();
        });
    }
}

test('held memory let go of as the bottle is full is the program\'s at its next ask', async()=>{
    const b = await bottle();
    for (let i = 0; i < 12; i++)
    {
        assert.ok(b.reader.hold(`scratch/${i}`, SCRATCH));
    }
    b.keeper.sweep();
    b.fill(4);
    b.fill(1);
    assert.equal(b.map(1), 'failed');
    for (let i = 0; i < 12; i += 2)
    {
        b.reader.abandon(`scratch/${i}`);
    }
    const more = b.fill(4);
    assert.ok(more >= 7, `${more} MiB of the 7.8 let go of`);
    b.run.close();
});

test('a program that reserves by the limit alone, its pages given at their first access: it is'
    + ' promised what is let go of at its next ask, and has every page promised', async()=>{
    for (const seed of [1, 2, 3, 4])
    {
        const b = await bottle();
        let s = seed;
        const next = (/** @type {number} */ n)=>(s = Math.imul(s, 48271) >>> 1) % n;
        const held = Array.from({ length: 20 }, (_, i)=>{
            assert.ok(b.reader.hold(`scratch/${i}`, 100_000 + next(1_500_000)));
            assert.ok(b.reader.put(`body/${i}`, new Uint8Array(1 + next(60_000))));
            return i;
        });
        b.keeper.sweep();
        let at = 0;
        const reserve = ()=>{
            const from = at;
            while (b.space.map(at * F, F, { deferred: true }) === 'ok')
            {
                at++;
            }
            return at - from;
        };
        reserve();
        const taken = held.filter(i=>i % 2 === 0);
        const before = b.keeper.figures().segmentBytes;
        taken.forEach(i=>b.reader.abandon(`scratch/${i}`));
        assert.ok(reserve() > 0, 'more once they are let go of');
        for (let frame = 0; frame < at; frame++)
        {
            const fault = ()=>b.space.fault(frame);
            let answer = fault();
            if (answer === 'later')
            {
                answer = b.run.pages.withRoom(1, ()=>{
                    const now = fault();
                    return now === 'later' ? null : now;
                }, ()=>`frame ${frame} of ${at}`);
            }
            assert.equal(answer, 'ok', `seed ${seed}: frame ${frame} of ${at} promised`);
        }
        assert.ok(b.keeper.figures().segmentBytes < before);
        assert.ok(b.empty() <= 1.5, `${b.empty()} MiB empty`);
        b.run.close();
    }
});

test('a file\'s pages made the program\'s own, or filled as such, once scratches are let go of',
    async()=>{
        for (const how of ['own', 'fill'])
        {
            const b = await bottle();
            for (let i = 0; i < 12; i++)
            {
                assert.ok(b.reader.hold(`scratch/${i}`, SCRATCH));
            }
            b.keeper.sweep();
            // One the program may write is its own from its first fill, another once it says so.
            const source = { fill: ()=>true, writable: ()=>how === 'fill' };
            const from = 1900;
            assert.equal(b.space.source(from * F, F, source), 'ok');
            how === 'own' && assert.equal(b.space.fault(from), 'ok');
            // Charged alone, a page still free: the limit refuses, not the want of a page.
            let at = 0;
            while (b.space.map(at * F, F, { deferred: true }) === 'ok')
            {
                at++;
            }
            const take = ()=>(how === 'own' ? b.space.own(from * F, F) === 1
                : b.space.fault(from) === 'ok');
            assert.equal(take(), false, how);
            b.reader.abandon('scratch/3');
            assert.equal(take(), true, how);
            b.run.close();
        }
    });

test('the end of a segment let go of, held memory before it: the program\'s at its next ask',
    async()=>{
        const b = await bottle();
        for (let i = 0; i < 8; i++)
        {
            assert.ok(b.reader.hold(`scratch/${i}`, SCRATCH));
        }
        b.keeper.sweep();
        b.fill(4);
        b.fill(1);
        for (let i = 4; i < 8; i++)
        {
            b.reader.abandon(`scratch/${i}`);
        }
        const more = b.fill(1);
        assert.ok(more >= 5, `${more} MiB of the 5.2 let go of`);
        b.run.close();
    });

test('the keeper on a thread that may not block, a page\'s own: what is let go of is had all the'
    + ' same, no wait made for it', async()=>{
    const b = await bottle();
    for (let i = 0; i < 4; i++)
    {
        assert.ok(b.reader.hold(`scratch/${i}`, SCRATCH));
    }
    b.keeper.sweep();
    b.fill(1);
    b.reader.abandon('scratch/1');
    const wait = Atomics.wait;
    Atomics.wait = ()=>{
        throw new TypeError('Atomics.wait cannot be called in this context');
    };
    try
    {
        assert.equal(b.space.map(1500 * F, F, { deferred: true }), 'ok');
    }
    finally
    {
        Atomics.wait = wait;
    }
    b.run.close();
});

test('the keeper is asked once a charge the limit refused, and not where no word of its could'
    + ' help: a charge past the limit whole, a file that is not read', async()=>{
    const b = await bottle();
    assert.ok(b.reader.hold('scratch/0', SCRATCH));
    b.keeper.sweep();
    const asked = (/** @type {() => string} */ map)=>{
        const before = b.run.pages.wants();
        assert.equal(map(), 'failed');
        return b.run.pages.wants() - before;
    };
    assert.equal(asked(()=>b.space.map(0, 2048 * F, { deferred: true })), 0, 'past the limit');
    let at = 0;
    while (b.space.map(at * F, F, { deferred: true }) === 'ok')
    {
        at++;
    }
    assert.equal(asked(()=>b.space.map(at * F, F, { deferred: true })), 1, 'at the limit');
    // Refused by its file, not by the limit: read once, the refusal before it no reason to retry.
    let fills = 0;
    const unread = { fill: ()=>(fills++, false), writable: ()=>false };
    assert.equal(b.space.source(1900 * F, F, unread), 'ok');
    assert.equal(asked(()=>b.space.fault(1900)), 0, 'a file not read');
    assert.equal(fills, 1);
    b.run.close();
});

test('the keeper\'s answer names the want it had read as it began: one risen while it looked is'
    + ' answered by its next', async()=>{
    const b = await bottle();
    const { pages } = b.run;
    const { answered, setSpare } = pages;
    /** @type {number[]} */
    const said = [];
    pages.answered = want=>{
        said.push(want);
        answered(want);
    };
    // As another thread's want does, between the keeper's look and its answer.
    let risen = false;
    pages.setSpare = spare=>{
        setSpare(spare);
        const now = !risen;
        risen = true;
        now && pages.want(0);
    };
    const first = pages.wants() + 1;
    pages.want(0);
    pages.waitRoom(pages.roomSeen(), 0);
    assert.equal(said[0], first);
    b.run.close();
});

test('a place refused as the cache is all held memory, some of it let go of since: the next place'
    + ' has its room, though the keeper had said none', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 2 });
    const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, disk: null,
        coldAfterMs: 1e6 });
    const reader = run.reader({ ...keeper.calls });
    let held = 0;
    while (reader.hold(`held/${held}`, 2 * MIB))
    {
        held++;
    }
    // Refused till nothing is left: what is free, and the cache's own free pages.
    const places = [];
    assert.throws(()=>{
        for (;;)
        {
            places.push(run.place(F));
        }
    }, { name: 'RoomRefused' });
    assert.throws(()=>run.place(F), { name: 'RoomRefused' });
    assert.equal(run.pages.spare(), 0);
    reader.abandon('held/0');
    reader.abandon('held/1');
    assert.ok(run.place(F) > 0);
    run.close();
});

test('a refusal leaves how things stood, for any thread to read: the limit\'s, and that of no page',
    async()=>{
        const b = await bottle();
        const read = ()=>b.space.figures().pages.refused;
        assert.equal(read(), null);
        for (let i = 0; i < 12; i++)
        {
            assert.ok(b.reader.hold(`scratch/${i}`, SCRATCH));
        }
        b.keeper.sweep();
        b.fill(1);
        const limit = read();
        assert.ok(limit !== null);
        assert.equal(limit.by, 'limit');
        assert.deepEqual([limit.wanted, limit.word], [1, 'answered']);
        // Why it was refused: what is committed fills what the run's own pages leave.
        assert.ok(limit.committed + limit.wanted > limit.limit - limit.others + limit.spare,
            JSON.stringify(limit));
        assert.equal(limit.committed, b.space.figures().pages.committed);
        // What the cache could not give: twelve scratches held, each to the end of its last page.
        assert.ok(limit.memoryHeld >= 12 * 21 && limit.memoryHeld <= 12 * 22 + 4,
            JSON.stringify(limit));
        assert.equal(limit.stays, 0);
        assert.ok(limit.cache >= limit.storage - limit.spare && limit.cache > limit.memoryHeld);
        assert.throws(()=>b.run.place(8 * MIB), { name: 'RoomRefused' });
        const pages = read();
        assert.equal(pages?.by, 'pages');
        assert.equal(pages?.wanted, 128);
        assert.ok((pages?.times ?? 0) > limit.times);
        b.run.close();
    });
