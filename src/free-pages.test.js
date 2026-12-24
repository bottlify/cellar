/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pages a cache's shared segments hold and no body lies in - the ends of the segments and
 * whole pages between bodies that went - given back before any body leaves, where the run's
 * memory or its account wants room: apart, each marked away in its segment's lists, taken
 * again in place for a body only while nobody else took it. A page another took is that
 * one's: no body is placed on it, no run counts on it and no segment gives it back.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { createMemory } from './memory.js';
import { reserveFlags } from './shared.js';
import { RoomRefused, openPages } from './pages.js';
import { serveWhileWaiting } from './bell.js';
import { buddyBytes, createBuddy } from './buddy.js';
import { bodyOf } from './cache.fixture.js';
import { framesBytes, openFrames } from './frames.js';
import { NULL_FRAME, closeTable } from './frames-space.fixture.js';
import { openQuiet, quietBytes } from './quiet.js';

const KIB = 1024;
const MIB = 1024 * KIB;
const PAGE = 64 * KIB;

/**
 * A run and the keeper over its pages, with a reader of it on this thread; `placed` how many
 * pages of the run hold a segment's bytes.
 *
 * @param {import('./keeper.js').KeeperOptions} [options] @param {number} [hot]
 */
const cacheOver = async(options = {}, hot = 32 * MIB)=>{
    const run = await createMemory({ memory: { hot }, threads: 2 });
    /** The pages free with no keeper yet: all of them again once it closed. */
    const empty = run.pages.free();
    const keeper = await run.openKeeper({ segmentBytes: 4 * MIB, disk: null, ...options });
    const reader = run.reader({ ...keeper.calls });
    return { run, keeper, reader, empty };
};

/** The three numbers and what the segments hold past the bodies agree. @param {any} keeper */
const splitAdds = keeper=>{
    const { segmentBytes, placedBytes } = keeper.figures();
    assert.equal(keeper.freeInsideBytes() + keeper.freeEndBytes() + keeper.holeBytes(),
        segmentBytes - placedBytes);
    assert.ok(keeper.holeBytes() >= 0);
};

/** Bodies of a page each, every one but each third dropped: free pages between them. @param {any} c */
const withHoles = c=>{
    for (let n = 0; n < 48; n++)
    {
        assert.equal(c.reader.put(`b/${n}`, bodyOf(PAGE, n)), true);
    }
    for (let n = 0; n < 48; n++)
    {
        n % 3 === 0 || c.keeper.drop(`b/${n}`);
    }
    // The end: past 45, the last kept.
    assert.equal(c.keeper.freeInsideBytes(), 30 * PAGE);
    assert.equal(c.keeper.freeEndBytes(), 2 * PAGE);
    splitAdds(c.keeper);
    // The dropped counted as gone too: what goes from here is what left for room.
    const { gone } = c.keeper.figures();
    return ()=>c.keeper.figures().cooled + c.keeper.figures().gone - gone;
};
/** The bodies `withHoles` kept, whole. @param {any} reader */
const keptWhole = reader=>{
    for (let n = 0; n < 48; n += 3)
    {
        assert.deepEqual(reader.with(`b/${n}`, (/** @type {Uint8Array} */ b)=>b.slice()),
            bodyOf(PAGE, n), `body ${n}`);
    }
};

test('pages wanted of a full memory while the cache holds free ones: those are given, ends and'
    + ' middles, and no body is cooled; once they are gone, bodies leave as before', async()=>{
    const c = await cacheOver();
    const left = withHoles(c);
    const { run, keeper, reader } = c;
    /** @type {number[]} */
    const others = [];
    for (let page = run.pages.take(); page !== null; page = run.pages.take())
    {
        others.push(page.page);
    }
    assert.equal(run.pages.free(), 0);
    const held = keeper.figures().segmentBytes;
    for (let n = 1; n <= 32; n++)
    {
        const page = run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page');
        others.push(page.page);
        const { segmentBytes, freeGivenBytes } = keeper.figures();
        assert.equal(left(), 0, `page ${n}: no body left`);
        assert.equal(segmentBytes, held - freeGivenBytes);
        assert.ok(freeGivenBytes >= n * PAGE);
        splitAdds(keeper);
    }
    assert.equal(keeper.freeInsideBytes() + keeper.freeEndBytes(), 0);
    keptWhole(reader);
    // None free is left to give: a body goes for the next.
    others.push(run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page').page);
    assert.ok(left() > 0);
    assert.equal(new Set(others).size, others.length, 'no page given to two');
    others.forEach(page=>run.pages.give(page));
    run.close();
});

test('a run asked of a full cache takes the segments that hold the least, not those of whose pages'
    + ' it meets the fewest: their lists lie together, a page of each, and each goes whole',
async()=>{
    const { run, keeper, reader } = await cacheOver({ segmentBytes: MIB }, 64 * MIB);
    for (let n = 0; keeper.placedBytes() < 40 * MIB; n++)
    {
        assert.equal(reader.put(`b/${n}`, bodyOf(PAGE, n)), true);
    }
    const taken = [];
    for (let page = run.pages.take(); page !== null; page = run.pages.take())
    {
        taken.push(page.page);
    }
    const { hot } = keeper.figures();
    const at = run.place(MIB / 2);
    const gone = hot - keeper.figures().hot;
    assert.ok(gone > 0 && gone <= MIB / PAGE, `${gone} bodies for a run of ${MIB / 2 / PAGE} pages`);
    run.give(at);
    taken.forEach(page=>run.pages.give(page));
    run.close();
});

test('a segment weighed with no page to give is weighed again: the pages its next body leaves'
    + ' before it are the run\'s at once, those of one dropped given, and no body goes', async()=>{
    const { run, keeper, reader } = await cacheOver();
    /** Every page free, taken. */
    const fill = ()=>{
        const taken = [];
        for (let page = run.pages.take(); page !== null; page = run.pages.take())
        {
            taken.push(page.page);
        }
        return taken;
    };
    const wanted = ()=>run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page').page;
    assert.equal(reader.put('first', bodyOf(PAGE, 1)), true);
    assert.equal(reader.put('second', bodyOf(PAGE, 2)), true);
    let taken = fill();
    // No page is free in it: a body goes.
    taken.push(wanted());
    assert.equal(keeper.figures().hot, 1);
    taken.forEach(page=>run.pages.give(page));
    // Its block starts four pages on: those before it had lain past the reach, and stay out.
    const held = keeper.figures().segmentBytes;
    assert.equal(reader.put('large', bodyOf(4 * PAGE, 3)), true);
    assert.equal(keeper.figures().segmentBytes, held + 4 * PAGE);
    assert.equal(keeper.freeInsideBytes(), 0);
    taken = fill();
    keeper.drop('large');
    assert.equal(keeper.freeEndBytes(), 4 * PAGE);
    taken.push(wanted(), wanted(), wanted(), wanted());
    assert.equal(keeper.figures().hot, 1, 'no body went');
    assert.equal(keeper.freeEndBytes(), 0);
    taken.forEach(page=>run.pages.give(page));
    run.close();
});

test('a segment stopped at a page of another\'s grows past it once that page is free: no segment is'
    + ' made beside it', async()=>{
    const { run, keeper, reader } = await cacheOver();
    assert.equal(reader.put('first', bodyOf(PAGE, 1)), true);
    // Read all the while, so it cannot leave.
    reader.with('first', ()=>{
        const taken = [];
        for (let page = run.pages.take(); page !== null; page = run.pages.take())
        {
            taken.push(page.page);
        }
        // Twice: the second finds it stopped still.
        assert.equal(reader.put('next', bodyOf(PAGE, 2)), false);
        assert.equal(reader.put('next', bodyOf(PAGE, 2)), false);
        taken.forEach(page=>run.pages.give(page));
        const { segments } = keeper.figures();
        assert.equal(reader.put('next', bodyOf(PAGE, 2)), true);
        assert.equal(keeper.figures().segments, segments);
    });
    run.close();
});

test('bodies cooled for pages wanted are the least recently read, none for lying in one segment'
    + ' with them: those read since stay', async()=>{
    let now = 0;
    const c = await cacheOver({ now: ()=>now });
    const { run, reader } = c;
    for (let n = 0; n < 48; n++)
    {
        assert.equal(reader.put(`b/${n}`, bodyOf(PAGE, n)), true);
    }
    now = 5000;
    // The clock reads are marked with is the keeper's, set at its sweeps.
    c.keeper.sweep();
    // Every other one read since, so each page of a segment lies between two of another age.
    for (let n = 0; n < 48; n += 2)
    {
        reader.with(`b/${n}`, ()=>0);
    }
    while (run.pages.free() > 0)
    {
        run.pages.take();
    }
    const hot = (/** @type {number} */ odd)=>Array.from({ length: 24 }, (_, k)=>2 * k + odd)
        .filter(n=>reader.look(`b/${n}`) === 'hot').length;
    const spare = c.keeper.freeInsideBytes() + c.keeper.freeEndBytes();
    for (let n = 0; n < spare / PAGE + 16; n++)
    {
        run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page');
    }
    assert.equal(hot(0), 24, 'read since: all there');
    assert.equal(hot(1), 24 - 16, 'one gone for each page past the free ones');
    splitAdds(c.keeper);
    run.close();
});

test('small bodies cooled for pages wanted go by the page, all that share it: not one here and'
    + ' one there by when each was read, which leaves no page bare until most are gone', async()=>{
    let now = 0;
    const c = await cacheOver({ now: ()=>now });
    const { run, keeper, reader } = c;
    // Sixteen a page, 64 pages of them; the read ones differ in age across every page.
    for (let n = 0; n < 1024; n++)
    {
        assert.equal(reader.put(`s/${n}`, bodyOf(4 * KIB, n & 0x7f)), true);
    }
    for (let age = 1; age < 16; age++)
    {
        now += 1000;
        keeper.sweep();
        for (let n = 0; n < 1024; n++)
        {
            n % 16 >= age && reader.with(`s/${n}`, ()=>0);
        }
    }
    while (run.pages.free() > 0)
    {
        run.pages.take();
    }
    const spare = (keeper.freeInsideBytes() + keeper.freeEndBytes()) / PAGE;
    const was = keeper.figures().hot;
    for (let n = 0; n < spare + 8; n++)
    {
        run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page');
    }
    assert.equal(was - keeper.figures().hot, 8 * 16, 'eight pages, those in them and no other');
    splitAdds(keeper);
    run.close();
});

test('room asked of the account, and a large body reserved past the budget: the free pages are'
    + ' the budget\'s first, and no body leaves', async()=>{
    const c = await cacheOver({ budget: 3 * MIB });
    const left = withHoles(c);
    const { keeper, reader } = c;
    assert.equal(keeper.figures().segmentBytes, 3 * MIB, 'the budget held whole');
    // A segment of its own, past a quarter of a shared one.
    assert.equal(reader.put('large', bodyOf(MIB + 5 * PAGE, 9)), true);
    assert.equal(left(), 0);
    assert.ok(keeper.figures().segmentBytes <= 3 * MIB);
    keptWhole(reader);
    assert.deepEqual(reader.with('large', b=>b.slice()), bodyOf(MIB + 5 * PAGE, 9));
    splitAdds(keeper);
    // The next one finds none free enough, and bodies go for it.
    assert.equal(reader.put('second', bodyOf(MIB + 5 * PAGE, 3)), true);
    assert.ok(left() > 0 && keeper.figures().segmentBytes <= 3 * MIB);
    c.run.close();
});

test('a page given back and taken by another: bodies are placed beside it, none on it, in its'
    + ' segment again once it is free; the segment let go gives it to nobody', async()=>{
    const c = await cacheOver();
    const left = withHoles(c);
    const { run, keeper, reader } = c;
    const bytes = ()=>new Uint8Array(run.memory.buffer);
    while (run.pages.free() > 0)
    {
        run.pages.take();
    }
    // All 32, each filled by who took it, as a frame is.
    const taken = Array.from({ length: 32 }, ()=>run.pages.withRoom(1, ()=>run.pages.take(),
        ()=>'no page').page);
    taken.forEach((page, n)=>bytes().fill(0x80 + n, page * PAGE, (page + 1) * PAGE));
    const whole = ()=>taken.forEach((page, n)=>assert.ok(bytes()
        .subarray(page * PAGE, (page + 1) * PAGE).every(byte=>byte === 0x80 + n), `page ${n}`));
    // No page anywhere: a body of one finds no room but by another leaving.
    assert.equal(reader.reserve('none', PAGE, reserveFlags({ onlyCopy: true, disk: 'never' }))
        === null || left() > 0, true);
    reader.abandon('none');
    whole();
    // Half of them free again: bodies go to those, and only those.
    const back = taken.splice(0, 16);
    back.forEach(page=>run.pages.give(page));
    for (let n = 0; n < 12; n++)
    {
        assert.equal(reader.put(`again/${n}`, bodyOf(PAGE, 50 + n)), true);
    }
    taken.forEach((page, n)=>bytes().fill(0x80 + n, page * PAGE, (page + 1) * PAGE));
    for (let n = 0; n < 12; n++)
    {
        assert.deepEqual(reader.with(`again/${n}`, b=>b.slice()), bodyOf(PAGE, 50 + n));
    }
    splitAdds(keeper);
    keeper.release('again/');
    keeper.release('b/');
    assert.equal(keeper.makeRoom(1), true);
    const free = run.pages.free();
    keeper.close();
    whole();
    // Taken still: a give of each is its holder's, one page each.
    const before = run.pages.free();
    assert.ok(before >= free);
    taken.forEach(page=>run.pages.give(page));
    assert.equal(run.pages.free(), before + taken.length);
    run.close();
});

test('pages given back lie with another between the bodies: a run of pages is not made over them,'
    + ' refused at once with no body gone for it; a body written anew larger is not placed over'
    + ' one', async()=>{
    for (const work of ['run', 'anew'])
    {
        const c = await cacheOver();
        const left = withHoles(c);
        const { run, keeper, reader } = c;
        while (run.pages.free() > 0)
        {
            run.pages.take();
        }
        for (let n = 0; n < 32; n++)
        {
            const { page } = run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page');
            new Uint8Array(run.memory.buffer).fill(0xee, page * PAGE, (page + 1) * PAGE);
        }
        assert.equal(left(), 0);
        if (work === 'run')
        {
            // Two there are: the page of the segment's lists and the first body's after it.
            const started = performance.now();
            assert.throws(()=>run.pages.withRoom(3, ()=>run.pages.takeRun(3), ()=>'no run'),
                (/** @type {any} */ e)=>e instanceof RoomRefused && e.why === 'apart');
            assert.ok(performance.now() - started < 500, 'at once');
            assert.equal(left(), 0, 'none cooled for a run that cannot be');
            keptWhole(reader);
        }
        else
        {
            // Its own block would hold it, but for the page after it. None else can leave.
            const stops = Array.from({ length: 15 }, (_, n)=>reader.lend(`b/${3 * n + 3}`));
            assert.equal(stops.every(one=>one !== null), true);
            assert.equal(reader.put('b/0', bodyOf(2 * PAGE, 77)), false);
            assert.deepEqual(reader.with('b/0', b=>b.slice()), bodyOf(PAGE, 0), 'as it was');
            const ee = new Uint8Array(run.memory.buffer).reduce((n, byte)=>n + (byte === 0xee
                ? 1 : 0), 0);
            assert.ok(ee >= 32 * PAGE, 'the other\'s pages untouched');
        }
        splitAdds(keeper);
        run.close();
    }
});

test('bodies of any size put and dropped, room asked, pages taken and given by another, in any'
    + ' order: nobody\'s bytes change, and the pages are the keeper\'s or another\'s, each once',
async()=>{
    let away = 0;
    for (let seed = 1; seed <= 12; seed++)
    {
        let state = seed * 7919;
        /** @param {number} most */
        const next = most=>(state = Math.imul(state, 1103515245) + 12345 >>> 0) % 65521 % most;
        let clock = 0;
        const { run, keeper, reader, empty } = await cacheOver({ now: ()=>clock, coldAfterMs: 50,
            segmentBytes: seed % 2 ? 4 * MIB : MIB }, 12 * MIB);
        /** @type {Map<string, Uint8Array>} */
        const bodies = new Map();
        /** @type {Map<number, number>} */
        const others = new Map();
        const memory = ()=>new Uint8Array(run.memory.buffer);
        for (let step = 0; step < 400; step++)
        {
            const what = next(10);
            clock += next(4);
            if (what < 4)
            {
                const length = [1 + next(3000), PAGE, 1 + next(6) * PAGE, 90_000 + next(400_000)][
                    next(4)];
                const body = bodyOf(length, step);
                if (reader.put(`x/${step}`, body, 0))
                {
                    bodies.set(`x/${step}`, body);
                }
            }
            else if (what < 7 && bodies.size > 0)
            {
                const name = [...bodies.keys()][next(bodies.size)];
                keeper.drop(name);
                bodies.delete(name);
            }
            else if (what === 7)
            {
                // Pages apart, as frames take them, or a run, as a place does.
                const length = next(4) === 0 ? 2 + next(12) : 1;
                for (let n = length > 1 ? 0 : next(60); n >= 0; n--)
                {
                    let from = -1;
                    try
                    {
                        from = run.pages.withRoom(length, ()=>run.pages.takeRun(length),
                            ()=>'none').page;
                    }
                    catch {
                        // Every body gone and every page another's.
                    }
                    for (let page = from; page >= 0 && page < from + length; page++)
                    {
                        assert.ok(!others.has(page));
                        others.set(page, step & 0xff);
                        memory().fill(step & 0xff, page * PAGE, (page + 1) * PAGE);
                    }
                }
            }
            else if (what === 8)
            {
                for (const page of [...others.keys()].slice(0, next(20)))
                {
                    run.pages.give(page);
                    others.delete(page);
                }
            }
            else
            {
                next(2) ? keeper.sweep() : keeper.makeRoom((1 + next(20)) * PAGE);
            }
            const { segmentBytes, metadataBytes } = keeper.figures();
            splitAdds(keeper);
            assert.ok(segmentBytes % PAGE === 0 && metadataBytes >= 0);
            for (const [name, body] of bodies)
            {
                const same = reader.with(name, (/** @type {Uint8Array} */ now)=>
                    Buffer.compare(now, body) === 0);
                // Gone for room, or cooled away with no disk: no more ours to look for.
                same === null || same === undefined ? bodies.delete(name)
                    : assert.ok(same, `seed ${seed}, step ${step}: ${name}`);
            }
            for (const [page, mark] of others)
            {
                const at = page * PAGE;
                assert.ok(memory()[at] === mark && memory()[at + 40_000] === mark
                    && memory()[at + PAGE - 1] === mark, `seed ${seed}, step ${step}: ${page}`);
            }
        }
        away += keeper.figures().freeGivenBytes;
        bodies.clear();
        keeper.close();
        assert.equal(run.pages.free() + others.size, empty, `seed ${seed}: every page back`);
        run.close();
    }
    assert.ok(away > 100 * PAGE, `${away / PAGE} pages given`);
});

test('room lists: a span withdrawn is no room and joins nothing until restored; bodies grow'
    + ' up to it, not over it; lists moved to a larger range keep it', ()=>{
    const buddy = createBuddy(MIB);
    const at = buddy.place(PAGE - 512);
    assert.equal(at, 0);
    assert.equal(buddy.freeSpans(PAGE, MIB), 15 * PAGE);
    // The smallest block with a whole page first: the one beside the body.
    assert.equal(buddy.withdraw(PAGE, MIB), PAGE);
    assert.equal(buddy.withdrawAt(3 * PAGE, PAGE), true);
    assert.equal(buddy.withdrawAt(3 * PAGE, PAGE), false, 'withdrawn already');
    assert.equal(buddy.withdrawAt(0, PAGE), false, 'a body lies there');
    assert.equal(buddy.freeSpans(PAGE, MIB), 13 * PAGE);
    assert.equal(buddy.end(), PAGE - 512);
    assert.deepEqual(buddy.ownersWithin(0, MIB).length, 1);
    assert.equal(buddy.formable(2 * PAGE, PAGE, MIB), 2 * PAGE, 'free but for one withdrawn');
    assert.equal(buddy.formable(MIB, PAGE, MIB), -1, 'a body lies in it');
    const wide = buddy.grown(2 * MIB, { buffer: new ArrayBuffer(200_000), at: 0 });
    for (const one of [buddy, wide])
    {
        assert.ok(one.away(PAGE) && one.away(3 * PAGE) && !one.away(2 * PAGE));
        // Every page placed in: none of them on either.
        const places = new Set();
        for (let place = one.place(PAGE); place >= 0; place = one.place(PAGE))
        {
            places.add(place / PAGE);
        }
        assert.equal(places.size, one.bytes / PAGE - 3);
        assert.ok(!places.has(1) && !places.has(3) && !places.has(0));
        places.forEach(page=>one.give(page * PAGE, PAGE));
        one.give(0, PAGE - 512);
        assert.equal(one.empty(), true);
        one.restore(PAGE);
        one.restore(3 * PAGE);
        assert.throws(()=>one.restore(PAGE), /no room withdrawn/);
        assert.equal(one.place(one.bytes), 0, 'one block again');
    }
});

test('bodies of a block as large as a segment\'s first lists cover fill segments one after'
    + ' another: none is made for want of a list; lists are not grown where the segment cannot'
    + ' be, its next page another\'s or the budget full', async()=>{
    // Lists of 2 MiB at first, on pages of 64 KiB: a block for 1.4 MiB is all of them.
    const length = 1_400_000;
    // The budget counts a segment to its reach: 15.3 MiB of eight such bodies.
    const c = await cacheOver({ segmentBytes: 16 * MIB, budget: 100 * MIB }, 200 * MIB);
    for (let n = 0; n < 40; n++)
    {
        assert.equal(c.reader.put(`mip/${n}`, bodyOf(length, n), 0), true);
    }
    // Eight blocks of 2 MiB a segment.
    assert.equal(c.keeper.figures().segments, 5);
    for (let n = 0; n < 40; n++)
    {
        assert.deepEqual(c.reader.with(`mip/${n}`, b=>b.length), length);
    }
    c.run.close();

    const stay = reserveFlags({ onlyCopy: true, disk: 'never' });
    const d = await cacheOver({ segmentBytes: 16 * MIB, budget: 20 * MIB }, 80 * MIB);
    const lists = ()=>d.keeper.figures().metadataBytes;
    assert.equal(d.reader.put('first', bodyOf(length, 1), stay), true);
    assert.equal(lists(), buddyBytes(2 * MIB));
    // The page after it another's, and the one its next block starts at, found so by a body its
    // lists have a block for: the first alone would lie in the gap before that block.
    const hold = d.reader.lend('first');
    const next = (/** @type {{ at: number }} */ (hold).at + 1.5 * MIB) / PAGE;
    assert.ok(d.run.pages.takeAt(next, 1) !== null);
    assert.equal(d.reader.put('small', bodyOf(200 * KIB, 2), stay), true);
    assert.equal(d.keeper.figures().segments, 2);
    // A block of 4 MiB: the second segment's lists grow for it, the first's stay.
    assert.equal(d.reader.put('larger', bodyOf(3 * MIB, 3), stay), true);
    assert.equal(lists(), buddyBytes(2 * MIB) + buddyBytes(8 * MIB));
    d.run.close();

    // Room left in the budget, not enough for such a body: refused, the lists as they were.
    const e = await cacheOver({ segmentBytes: 16 * MIB, budget: 2 * MIB }, 80 * MIB);
    assert.equal(e.reader.put('first', bodyOf(length, 1), stay), true);
    assert.equal(e.reader.put('refused', bodyOf(length, 2), stay), false);
    assert.equal(e.keeper.figures().metadataBytes, buddyBytes(2 * MIB));
    e.run.close();
});

for (const every of [2, 4, 8])
{
    test(`one body in ${every} gone, each hole given to address room reached: runs of a quarter`
        + ' and of a whole segment are made still', async()=>{
        const SEGMENT = 4 * MIB;
        const run = await createMemory({ memory: { hot: 40 * MIB, limit: 120 * MIB,
            reserve: 32 * MIB }, threads: 2 });
        const keeper = await run.openKeeper({ segmentBytes: SEGMENT, budget: 34 * MIB,
            disk: null });
        const reader = run.reader({ ...keeper.calls });
        let bodies = 0;
        while (keeper.placedBytes() < 32 * MIB)
        {
            assert.equal(reader.put(`b/${bodies++}`, bodyOf(PAGE, 1)), true);
        }
        while (run.pages.take() !== null)
        {
            // The rest another's: the holes are all there is.
        }
        let holes = 0;
        for (let n = 0; n < bodies; n += every)
        {
            keeper.drop(`b/${n}`);
            holes++;
        }
        run.reach(run.place(holes * PAGE, { reaching: true }), 0, holes * PAGE);
        assert.equal(keeper.freeInsideBytes() + keeper.freeEndBytes(), 0, 'every hole given');
        for (const length of [SEGMENT / 4, SEGMENT])
        {
            run.give(run.place(length));
        }
        run.close();
    });
}

test('a body that needs pages given back: another block of the segment serves where the first is'
    + ' another\'s, and one whose page came free is looked at again in the same tick', async()=>{
    const c = await cacheOver({ now: ()=>0, budget: 3 * MIB });
    const { run, keeper, reader } = c;
    const stays = reserveFlags({ onlyCopy: true, disk: 'never' });
    const put = (/** @type {string} */ name)=>reader.put(name, bodyOf(PAGE, 7), stays);
    // None can leave but as it is dropped: a body goes where a page is free, or nowhere.
    for (let n = 0; n < 48; n++)
    {
        assert.equal(put(`b/${n}`), true);
    }
    for (let n = 0; n < 48; n += 2)
    {
        keeper.drop(`b/${n}`);
    }
    while (run.pages.take() !== null)
    {
        // The rest another's: the holes are all there is.
    }
    const taken = Array.from({ length: 24 }, ()=>run.pages.withRoom(1, ()=>run.pages.take(),
        ()=>'no page').page).sort((a, b)=>a - b);
    const { segmentsMade, hot } = keeper.figures();
    // The one hole free again is the highest, not the first looked at.
    run.pages.give(/** @type {number} */ (taken.pop()));
    assert.equal(put('one'), true);
    assert.equal(put('none'), false, 'the look of this tick: every hole another\'s');
    run.pages.give(/** @type {number} */ (taken.shift()));
    assert.equal(put('two'), true, 'the first hole free since');
    assert.equal(keeper.figures().hot, hot + 2);
    assert.equal(keeper.figures().segmentsMade, segmentsMade, 'no segment made');
    run.close();
});

for (const [pinned, apart] of [[false, false], [true, false], [false, true], [true, true]])
{
    test(`every hole given to a frame of a space ${apart ? 'only another thread opened'
        : 'open here'}, ${pinned ? 'all of them pinned: no body leaves for a run' : 'a run of a'
        + ' segment\'s length is made of bodies and frames together'}`, async()=>{
        const SEGMENT = 4 * MIB;
        const FRAMES = 1024;
        const run = await createMemory({ memory: { hot: 40 * MIB, limit: 120 * MIB }, threads: 2,
            small: 256 * KIB });
        assert.equal(run.place(PAGE), NULL_FRAME);
        const tableAt = run.place(FRAMES * 4);
        const quietAt = run.place(quietBytes({ slots: 8 }));
        const framesAt = run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count }));
        const keeper = await run.openKeeper({ segmentBytes: SEGMENT, budget: 34 * MIB,
            disk: null });
        const reader = run.reader({ ...keeper.calls });
        let bodies = 0;
        while (keeper.placedBytes() < 32 * MIB)
        {
            assert.equal(reader.put(`b/${bodies++}`, bodyOf(PAGE, 1)), true);
        }
        while (run.pages.take() !== null)
        {
            // The rest another's: the holes are all there is.
        }
        const table = new Uint32Array(run.memory.buffer, tableAt, FRAMES);
        closeTable(table);
        // Another thread's: an opening of the account of its own, so this one's has no frames.
        const { at, first, count } = run.pages;
        const pages = apart ? openPages({ memory: run.memory, at, first, count,
            identity: run.identity.identities.join() }) : run.pages;
        const quiet = openQuiet({ memory: run.memory, at: quietAt, slots: 8,
            identity: pages.identity });
        const space = openFrames({ memory: run.memory, table, nullFrame: NULL_FRAME,
            pages, quiet, at: framesAt,
            pageFile: { evict: ()=>true, restore: ()=>false, drop: ()=>true } });
        let holes = 0;
        for (let n = 0; n < bodies; n += 2)
        {
            keeper.drop(`b/${n}`);
            holes++;
        }
        // Each asked for as a taker's page, given back and mapped: a space short of pages puts
        // out a frame of its own before the keeper is asked.
        const asked = Array.from({ length: holes }, ()=>run.pages.withRoom(1,
            ()=>run.pages.take(), ()=>'no page').page);
        assert.equal(keeper.freeInsideBytes() + keeper.freeEndBytes(), 0);
        asked.forEach(page=>run.pages.give(page));
        for (let frame = 0; run.pages.free() > 0; frame++)
        {
            assert.equal(space.map(frame * PAGE, PAGE), 'ok');
        }
        assert.ok(run.pages.heldByOthers(-1) >= holes - 1, 'each a frame\'s but its state page');
        const { hot } = keeper.figures();
        if (pinned)
        {
            assert.equal(space.pin(0, run.pages.heldByOthers(-1) * PAGE), 'ok');
            // At once, though the thread of the space says nothing: its words do.
            const started = performance.now();
            assert.throws(()=>run.place(SEGMENT), RoomRefused);
            assert.ok(performance.now() - started < 400);
            assert.equal(keeper.figures().hot, hot);
        }
        else
        {
            // The space's own thread, between two looks of the taker's.
            const unserve = serveWhileWaiting(()=>{
                apart && space.settle();
            });
            run.give(run.place(SEGMENT));
            unserve();
            assert.ok(keeper.figures().hot >= hot - SEGMENT / PAGE);
        }
        run.close();
    });
}

test('memory held of a full run, the budget with room for it: the least read body goes and its page'
    + ' serves; more than a page of it has a segment\'s run', async()=>{
    const c = await cacheOver();
    const { run, keeper, reader } = c;
    for (let n = 0; n < 40; n++)
    {
        assert.equal(reader.put(`b/${n}`, bodyOf(PAGE, n)), true);
    }
    reader.with('b/0', ()=>undefined);
    /** @type {number[]} */
    const others = [];
    for (let page = run.pages.take(); page !== null; page = run.pages.take())
    {
        others.push(page.page);
    }
    const { cooled, gone } = keeper.figures();
    const left = ()=>keeper.figures().cooled + keeper.figures().gone - cooled - gone;
    const small = reader.hold('w/0', 512);
    assert.ok(small !== null, 'a page for it');
    assert.ok(left() >= 1 && left() <= 3, `${left()} bodies went`);
    // More of the same page need nobody's.
    const was = left();
    assert.ok(reader.hold('w/1', 512) !== null);
    assert.equal(left(), was);
    for (let n = 2; n < 6; n++)
    {
        assert.ok(reader.hold(`w/${n}`, 200 * KIB) !== null, `held ${n}`);
    }
    splitAdds(keeper);
    others.forEach(page=>run.pages.give(page));
    await keeper.close();
    run.close();
});

test('a place wanted by its address: the bodies there move, small ones, large ones and one of a'
    + ' segment of its own, each whole where it lies next; what is read stays, none is cooled',
async()=>{
    const c = await cacheOver({}, 48 * MIB);
    const { run, keeper, reader } = c;
    let seed = 5;
    const random = (/** @type {number} */ most)=>{
        seed = Math.imul(seed, 1103515245) + 12345 & 0x7fffffff;
        return (seed >>> 8) % most;
    };
    /** @type {number[]} */
    const sizes = [];
    for (let n = 0; n < 200; n++)
    {
        sizes.push(n === 90 ? 2 * MIB + 5 : n % 3 === 0 ? 100 + random(9000)
            : n % 3 === 1 ? 20 * KIB + random(70 * KIB) : 65 * KIB + random(200 * KIB));
        assert.equal(reader.put(`b/${n}`, bodyOf(sizes[n], n)), true);
    }
    const whole = ()=>sizes.forEach((size, n)=>assert.deepEqual(reader.with(`b/${n}`,
        (/** @type {Uint8Array} */ b)=>b.slice()), bodyOf(size, n), `body ${n}`));
    const placeOf = (/** @type {number} */ n)=>/** @type {number} */ (reader.with(`b/${n}`,
        (/** @type {Uint8Array} */ b)=>b.byteOffset));
    const { cooled, gone } = keeper.figures();
    /** Whether a page of the run's memory is nobody's. @param {number} at */
    const free = at=>!run.pages.taken(at / PAGE);
    for (const n of [0, 1, 2, 90, 91, 150, 199])
    {
        const at = placeOf(n) & -PAGE;
        const length = (1 + random(6)) * PAGE;
        keeper.clearPlace(at, length);
        for (let page = at; page < at + length; page += PAGE)
        {
            assert.ok(page >= 48 * MIB || free(page), `page ${page / PAGE} for body ${n}`);
        }
        assert.ok(placeOf(n) >= at + length || placeOf(n) + sizes[n] <= at);
        splitAdds(keeper);
        whole();
    }
    assert.ok(keeper.figures().moved > 10);
    assert.deepEqual([keeper.figures().cooled, keeper.figures().gone], [cooled, gone]);
    // One being read keeps its page; the next ask has it.
    reader.with('b/5', (/** @type {Uint8Array} */ b)=>{
        const at = b.byteOffset & -PAGE;
        keeper.clearPlace(at, PAGE);
        assert.equal(free(at), false);
        assert.deepEqual(b.slice(), bodyOf(sizes[5], 5));
    });
    const at = placeOf(5) & -PAGE;
    keeper.clearPlace(at, PAGE);
    assert.equal(free(at), true);
    whole();
    await keeper.close();
    run.close();
});

test('a place wanted in a full memory: the bodies there are cooled, as none is free to move to',
    async()=>{
        const c = await cacheOver();
        const { run, keeper, reader } = c;
        for (let n = 0; n < 100; n++)
        {
            assert.equal(reader.put(`b/${n}`, bodyOf(PAGE, n)), true);
        }
        /** @type {number[]} */
        const others = [];
        for (let page = run.pages.take(); page !== null; page = run.pages.take())
        {
            others.push(page.page);
        }
        const at = /** @type {number} */ (reader.with('b/40', b=>b.byteOffset));
        const { moved } = keeper.figures();
        keeper.clearPlace(at, 2 * PAGE);
        assert.ok(run.pages.free() >= 2, `${run.pages.free()} free`);
        assert.ok(run.pages.takeAt(at / PAGE, 2) !== null);
        assert.ok(keeper.figures().moved - moved <= 1);
        assert.deepEqual(reader.with('b/70', (/** @type {Uint8Array} */ b)=>b.slice()),
            bodyOf(PAGE, 70));
        others.forEach(page=>run.pages.give(page));
        await keeper.close();
        run.close();
    });

test('an index the full memory refused room gets it of the bodies: its names are not packed at'
    + ' each put', async()=>{
    const run = await createMemory({ memory: { hot: 40 * MIB }, threads: 2 });
    const keeper = await run.openKeeper({ segmentBytes: 4 * MIB, disk: null });
    const reader = run.reader({ ...keeper.calls });
    const body = new Uint8Array(20_000);
    for (let n = 0; n < 12_000; n++)
    {
        assert.ok(reader.put(`${n}/${'name'.repeat(20)}`, body), `put ${n}`);
    }
    const { namesPacked, indexRefused } = keeper.figures();
    assert.ok(namesPacked < 20, `${namesPacked} times packed`);
    assert.equal(indexRefused, null);
    assert.ok(reader.look(`11999/${'name'.repeat(20)}`) === 'hot');
    run.close();
});
