/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How a taker's wait for room ends (`pages.withRoom`): a page comes, or those that could
 * give say that none can. A giver that is slow is waited for; one that says it has none, or
 * that is gone, is not. The other threads are played on this one, at a turn of the wait
 * (`serveWhileWaiting`) or inside a write of the page file, so each race is exact;
 * `room-wait.itest.js` has them on threads of their own.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { serveWhileWaiting } from './bell.js';
import { bodyOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { framesBytes, openFrames } from './frames.js';
import { closeTable, fileSource } from './frames-space.fixture.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { createMemory, openMemory } from './memory.js';
import { KIND_WRITING, RoomRefused, SPACE_KINDS, bindingJournal, openPages } from './pages.js';
import { openQuiet, quietBytes } from './quiet.js';

const KIB = 1024;
const MIB = 1024 * KIB;
const F = 65536;
const FRAMES = 512;

/** `work`'s answer or its `RoomRefused`, and the ms it took. @param {() => unknown} work */
const ended = work=>{
    const started = performance.now();
    /** @type {{ got?: any, refused?: RoomRefused, ms: number }} */
    const how = { ms: 0 };
    try
    {
        how.got = work();
    }
    catch (e){
        assert.ok(e instanceof RoomRefused, String(e));
        how.refused = e;
    }
    how.ms = performance.now() - started;
    return how;
};

/** This thread held `ms`. @param {number} ms */
const held = ms=>{
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** An account of 8 pages, all taken, opened by two threads: `mine` waits, `other` acts meanwhile. */
const account = ()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 9, shared: true });
    const ids = openIdentities({ memory: new SharedArrayBuffer(identitiesBytes({ count: 4 })),
        at: 0,
        count: 4,
        boundMs: 5 });
    const open = ()=>openPages({ identity: ids.join(), memory, at: 0, first: 1, count: 8 });
    const mine = open();
    const other = open();
    /** @type {number[]} */
    const pages = [];
    for (let got = other.take(); got !== null; got = other.take())
    {
        pages.push(got.page);
        other.placed(got.page);
    }
    const space = other.joinSpace();
    other.joined(space);
    other.hold(space, 8);
    return { ids, mine, other, pages, space };
};

test('a page given for a taker\'s want and taken by another first: the want stands still, and the'
    + ' giver gives again', ()=>{
    const { mine, other, pages, space } = account();
    let gave = 0;
    let stolen = 0;
    const unserve = serveWhileWaiting(()=>{
        while (other.demand() > 0 && pages.length > 0)
        {
            const page = /** @type {number} */ (pages.pop());
            other.give(page);
            other.hold(space, -1);
            other.met(1);
            gave++;
            // Taken before the taker wakes, as a take that found it free just then.
            if (gave === 1 && mine.take() !== null)
            {
                stolen++;
            }
            other.ringRoom();
        }
    });
    try
    {
        const { got, ms } = ended(()=>mine.withRoom(1, ()=>mine.take(), ()=>'no page'));
        assert.equal(stolen, 1);
        assert.ok(got?.page > 0, 'a page came');
        assert.equal(gave, 2, 'given once more, no more than that');
        assert.ok(ms < 500, `${ms} ms`);
        assert.deepEqual([mine.demand(), mine.takersDemand()], [0, 0]);
    }
    finally
    {
        unserve();
    }
});

test('a page that comes while a taker waits is that taker\'s: a later take of another thread is'
    + ' refused it, and takes the next', ()=>{
    const { mine, other, pages } = account();
    /** @type {unknown[]} */
    const later = [];
    let turns = 0;
    const unserve = serveWhileWaiting(()=>{
        if (turns++ === 0)
        {
            other.give(/** @type {number} */ (pages.pop()));
            later.push(other.take(), other.takeRun(1), other.free());
        }
    });
    try
    {
        const { got } = ended(()=>mine.withRoom(1, ()=>mine.take(), ()=>'no page'));
        assert.equal(got?.page, 8, 'the page given');
        assert.deepEqual(later, [null, null, 0], 'none free to the later one');
        other.give(/** @type {number} */ (pages.pop()));
        assert.equal(other.take()?.page, 7, 'nobody waits: free to any');
    }
    finally
    {
        unserve();
    }
});

test('a taker that waits and is said gone owes nobody a page: its want and its turn go with it',
    ()=>{
        const { ids, mine, other, pages } = account();
        let turns = 0;
        const unserve = serveWhileWaiting(()=>{
            if (turns++ === 0)
            {
                ids.gone(mine.id);
                other.give(/** @type {number} */ (pages.pop()));
            }
        });
        try
        {
            const started = performance.now();
            assert.throws(()=>mine.withRoom(1, ()=>mine.take(), ()=>'no page'), /said gone/);
            assert.ok(performance.now() - started < 500, 'at its next look');
            assert.deepEqual([other.demand(), other.takersDemand()], [0, 0]);
            assert.equal(other.free(), 1);
            assert.equal(other.take()?.page, 8);
        }
        finally
        {
            unserve();
        }
    });

test('a give with no ring reaches a taker that waits', ()=>{
    const { mine, other, pages } = account();
    let turns = 0;
    const unserve = serveWhileWaiting(()=>{
        if (turns++ === 3)
        {
            other.give(/** @type {number} */ (pages.pop()));
        }
    });
    try
    {
        const { got, ms } = ended(()=>mine.withRoom(1, ()=>mine.take(), ()=>'no page'));
        assert.equal(got?.page, 8);
        assert.ok(ms < 500, `${ms} ms`);
    }
    finally
    {
        unserve();
    }
});

/**
 * A run of 8 MiB whose RAM a space's frames fill, its page file `evict` over a map; the
 * space's quiet joined by another thread's identity too.
 *
 * @param {(n: number) => boolean} evict  the `n`th put-out: whether the file takes it
 */
const framesOf = async evict=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 4,
        small: 256 * KIB });
    const nullFrame = run.place(F);
    const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
    assert.equal(nullFrame, F);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
        slots: 8, identity: run.identity });
    /** @type {Map<string, Uint8Array>} */
    const out = new Map();
    let n = 0;
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
        at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
        pageFile: { evict(name, view){
            if (!evict(n++))
            {
                return false;
            }
            out.set(name, view.slice());
            return true;
        }, restore(name, view){
            view.set(/** @type {Uint8Array} */ (out.get(name)));
            return true;
        }, drop: name=>out.delete(name) } });
    for (let frame = 0; run.pages.free() > 0; frame++)
    {
        assert.equal(space.map(frame * F, F), 'ok');
    }
    return { run, space, quiet };
};

for (const insideMs of [150, 1300])
{
    test(`a taker's own put-outs wait ${insideMs} ms for another thread's section: the page comes`
        + ' as the section ends, no page more put out meanwhile', async()=>{
        const { run, space, quiet } = await framesOf(()=>true);
        // A reader of the space on another thread, inside its section as the taker asks.
        const reader = openQuiet({ memory: run.memory, at: quiet.at, slots: 8,
            identity: run.identity.identities.join() });
        const slot = reader.join();
        reader.enter(slot);
        const began = performance.now();
        let left = 0;
        const unserve = serveWhileWaiting(()=>{
            if (left === 0 && performance.now() - began > insideMs)
            {
                left = performance.now();
                reader.leave(slot);
            }
        });
        try
        {
            const { refused, ms } = ended(()=>run.pages.withRoom(1,
                ()=>run.pages.take(), ()=>'no page'));
            assert.equal(refused, undefined, `${refused?.message}`);
            assert.ok(performance.now() - left < 300, `${ms} ms in all, the section ${insideMs}`);
            assert.equal(space.figures().pagesOut, 1);
            assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
        }
        finally
        {
            unserve();
            run.close();
        }
    });
}

test('a page file that refuses a put-out for now is asked again; one that refuses every one ends'
    + ' the wait', async()=>{
    const passing = await framesOf(n=>n >= 3);
    try
    {
        const { refused, ms } = ended(()=>passing.run.pages.withRoom(1,
            ()=>passing.run.pages.take(), ()=>'no page'));
        assert.equal(refused, undefined, `${refused?.message}`);
        assert.ok(ms < 500, `${ms} ms`);
        assert.equal(passing.space.figures().evictFailed, 3);
    }
    finally
    {
        passing.run.close();
    }
    const never = await framesOf(()=>false);
    try
    {
        const { refused, ms } = ended(()=>never.run.pages.withRoom(1,
            ()=>never.run.pages.take(), ()=>'no page'));
        assert.equal(refused?.why, 'timed-out');
        assert.match(refused?.message ?? '', new RegExp('none given in 1000 ms \\(waited 1\\d+ ms,'
            + ' no step of a giver; 1 wanted, 0 on the way,'
            + ' 0 the keeper may give\\); asked \\d+ times; '));
        assert.ok(ms < 1500, `${ms} ms`);
    }
    finally
    {
        never.run.close();
    }
});

test('a run whose frames take longer to write than a run is kept stays its asker\'s: another\'s ask'
    + ' waits its turn', async()=>{
    /** @type {number[]} */
    const asked = [];
    /** @type {any} */
    let other = null;
    const { run } = await framesOf(()=>{
        held(400);
        asked.push(other.askRun(2));
        return true;
    });
    const identities = run.identity.identities;
    const id = identities.join();
    other = openPages({ identity: id, memory: run.memory, at: run.pages.at,
        first: run.pages.first, count: run.pages.count, spaces: run.pages.spaces,
        room: run.pages.room });
    try
    {
        const { refused } = ended(()=>run.place(4 * F));
        assert.equal(refused, undefined, `${refused?.message}`);
        assert.deepEqual(asked, [0, 0, 0, 0], 'four frames written, the slot never another\'s');
    }
    finally
    {
        run.close();
    }
});

test('a keeper whose every body is lent says it has none: the taker is refused then, not when a'
    + ' second is over', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 4,
        small: 256 * KIB });
    try
    {
        const keeper = await run.openKeeper({ segmentBytes: MIB, disk: memoryDisk() });
        await keeper.ready();
        const reader = run.reader(keeper.calls);
        for (let n = 0; run.pages.free() > 18; n++)
        {
            assert.ok(reader.put(`b/${n}`, bodyOf(60 * KIB, n & 255)));
            assert.ok(reader.lend(`b/${n}`) !== null);
        }
        for (let got = run.pages.take(); got !== null; got = run.pages.take())
        {
            run.pages.placed(got.page);
        }
        keeper.sweep();
        assert.ok(run.pages.spare() > 0, 'it said it may give');
        const { refused, ms } = ended(()=>run.pages.withRoom(1, ()=>run.pages.take(),
            ()=>'no page'));
        assert.equal(refused?.why, 'none');
        assert.equal(refused?.message, 'no page; no space of frames holds a page to give');
        assert.ok(ms < 500, `${ms} ms`);
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
    }
    finally
    {
        run.close();
    }
});

/**
 * `n` spaces over one run's pages, a process each, on this thread but each with an identity
 * of its own; frames mapped in turn until no page is free. The run's own opening has no page file:
 * it waits for the spaces.
 *
 * @param {number} n @param {(space: number, put: number) => boolean} evict
 */
const spacesOf = async(n, evict)=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 10,
        small: 256 * KIB });
    assert.equal(run.place(F), F);
    const { identities } = run.identity;
    const spaces = Array.from({ length: n }, (_, k)=>{
        const identity = identities.join();
        const pages = openPages({ identity, memory: run.memory, at: run.pages.at,
            first: run.pages.first, count: run.pages.count, spaces: run.pages.spaces,
            room: run.pages.room });
        const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
        closeTable(table);
        const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
            slots: 8, identity });
        let puts = 0;
        const space = openFrames({ memory: run.memory, table, nullFrame: F, pages, quiet,
            prefix: `s${k}/`,
            at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
            pageFile: { evict: ()=>evict(k, puts++), restore: ()=>false, drop: ()=>true } });
        // A reader of the space on another thread, whose section a put-out waits for.
        const quiet2 = openQuiet({ memory: run.memory, at: quiet.at, slots: 8,
            identity: identities.join() });
        return { space, quiet: quiet2, slot: quiet2.join(), identity };
    });
    for (let frame = 0; run.pages.free() > 0; frame++)
    {
        assert.equal(spaces[frame % n].space.map(Math.floor(frame / n) * F, F), 'ok');
    }
    return { run, spaces };
};

test('one page wanted of three spaces is put out once: a space that looks sees what another has on'
    + ' its way', async()=>{
    const { run, spaces } = await spacesOf(3, ()=>true);
    for (const { quiet, slot } of spaces)
    {
        quiet.enter(slot);
    }
    let turns = 0;
    const unserve = serveWhileWaiting(()=>{
        if (++turns === 20)
        {
            const figures = spaces.map(({ space })=>space.figures());
            assert.equal(run.pages.coming(), 1, 'one on its way in all');
            assert.equal(figures.reduce((sum, one)=>sum + one.evicting, 0), 1);
            for (const { quiet, slot } of spaces)
            {
                quiet.leave(slot);
            }
        }
        for (const { space } of spaces)
        {
            space.settle();
        }
    });
    try
    {
        const { refused } = ended(()=>run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page'));
        assert.equal(refused, undefined, refused?.message);
        assert.equal(spaces.reduce((sum, { space })=>sum + space.figures().pagesOut, 0), 1);
        assert.equal(run.pages.coming(), 0);
    }
    finally
    {
        unserve();
        run.close();
    }
});

for (const seed of [1, 2, 3, 4])
{
    test(`seed ${seed}: spaces that look in any order, sections that end when they do and a page`
        + ' file that refuses at times: every want is met, a frame put out for each and none more',
    async()=>{
        let state = seed * 7919;
        /** @param {number} n */
        const next = n=>{
            state = (state * 1103515245 + 12345) >>> 0;
            return (state >>> 8) % n;
        };
        let refusals = 0;
        const { run, spaces } = await spacesOf(3, ()=>{
            const takes = next(5) !== 0;
            refusals += takes ? 0 : 1;
            return takes;
        });
        const inside = spaces.map(()=>false);
        const unserve = serveWhileWaiting(()=>{
            const k = next(3);
            const { quiet, slot } = spaces[k];
            if (next(3) === 0)
            {
                inside[k] = !inside[k];
                quiet[inside[k] ? 'enter' : 'leave'](slot);
            }
            spaces[next(3)].space.settle();
        });
        try
        {
            const asks = 25;
            for (let ask = 0; ask < asks; ask++)
            {
                const { got, refused } = ended(()=>run.pages.withRoom(1, ()=>run.pages.take(),
                    ()=>'no page'));
                assert.equal(refused, undefined, refused?.message);
                run.pages.placed(got.page);
            }
            const sum = (/** @type {(figures: any) => number} */ of)=>spaces.reduce(
                (all, { space })=>all + of(space.figures()), 0);
            // One thread looks at a time here, so no two put out for one want at once.
            assert.equal(sum(one=>one.pagesOut), asks);
            assert.equal(sum(one=>one.evictions), asks + refusals, 'and one for each refused');
            assert.ok(refusals > 0);
        }
        finally
        {
            unserve();
            run.close();
        }
    });
}

test('a giver whose put-out fails after a while and is then said gone is waited for no more: the'
    + ' want is back in force, and the taker refused with the numbers of then', async()=>{
    // One space, a reader of it inside its section.
    const { run, spaces: [one] } = await spacesOf(1, ()=>false);
    one.quiet.enter(one.slot);
    const began = performance.now();
    let gone = 0;
    let coming = -1;
    const unserve = serveWhileWaiting(()=>{
        if (gone === 0)
        {
            one.space.settle();
            coming = run.pages.coming();
            if (performance.now() - began > 1200)
            {
                gone = performance.now();
                // Quiet comes and the file refuses it, the thread's last call.
                one.quiet.leave(one.slot);
                one.space.settle();
                run.identity.identities.gone(one.identity.id);
            }
        }
    });
    try
    {
        const { refused } = ended(()=>run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page'));
        const ms = performance.now() - gone;
        assert.equal(coming, 1, 'waited for while it was on its way');
        assert.ok(gone > 0);
        assert.equal(refused?.why, 'timed-out');
        assert.match(refused?.message ?? '', new RegExp('^no page; 1 page asked of the spaces of'
            + ' frames, none given in 1000 ms \\(waited 2\\d\\d\\d ms, .*; 1 wanted,'
            + ' 0 on the way, 0 the keeper may give\\); asked \\d+ times; '));
        assert.ok(ms > 900 && ms < 1500, `${ms} ms after its end`);
    }
    finally
    {
        unserve();
        run.close();
    }
});

/**
 * A run of 8 MiB whose RAM a keeper's bodies and pages that cannot leave fill, `segment`
 * bytes a segment; with `apart`, such a page after each body, so no two bodies' pages lie
 * side by side.
 *
 * @param {number} segment @param {boolean} apart
 */
const bodiesOf = async(segment, apart)=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 4,
        small: 256 * KIB });
    assert.equal(run.place(F), F);
    const keeper = await run.openKeeper({ segmentBytes: segment, disk: memoryDisk() });
    await keeper.ready();
    const reader = run.reader(keeper.calls);
    /** @param {number} left */
    const fill = left=>{
        let bodies = 0;
        for (; run.pages.free() > left && reader.put(`b/${bodies}`, bodyOf(60 * KIB,
            bodies & 255)); bodies++)
        {
            const got = apart ? run.pages.take() : null;
            if (got !== null)
            {
                run.pages.placed(got.page);
            }
        }
        for (let got = run.pages.take(); got !== null; got = run.pages.take())
        {
            run.pages.placed(got.page);
        }
        keeper.sweep();
        return bodies;
    };
    return { run, keeper, fill };
};

test('a run the keeper cannot make, its bodies a page each with pages between, is refused at once'
    + ' and no body goes for it', async()=>{
    const { run, keeper, fill } = await bodiesOf(64 * KIB, true);
    try
    {
        const bodies = fill(4);
        assert.ok(run.pages.spare() >= 40, `it may give ${run.pages.spare()} pages, apart`);
        const { refused, ms } = ended(()=>run.place(8 * F));
        assert.equal(refused?.why, 'apart');
        assert.ok(ms < 300, `${ms} ms`);
        assert.deepEqual([keeper.figures().hot, keeper.figures().gaveForDemand], [bodies, 0]);
        assert.equal(run.pages.run(), null);
        // A page of it is another matter.
        assert.ok(ended(()=>run.pages.withRoom(1, ()=>run.pages.take(), ()=>'')).got !== null);
    }
    finally
    {
        run.close();
    }
});

test('a run the keeper can make is made of its segments in a row, no more of them than it needs',
    async()=>{
        const { run, keeper, fill } = await bodiesOf(MIB, false);
        try
        {
            const bodies = fill(20);
            const { got, refused, ms } = ended(()=>run.place(8 * F));
            assert.equal(refused, undefined, refused?.message);
            assert.ok(got > 0 && ms < 500, `${ms} ms`);
            const went = bodies - keeper.figures().hot;
            assert.ok(went >= 7 && went <= 16, `${went} bodies went: a segment's`);
            assert.equal(run.pages.run(), null);
        }
        finally
        {
            run.close();
        }
    });

test('the frames of a range need no run: mapped on the keeper\'s pages apart', async()=>{
    const { run, fill } = await bodiesOf(64 * KIB, true);
    try
    {
        const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
        closeTable(table);
        const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
            slots: 8, identity: run.identity });
        const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages,
            quiet, pageFile: null,
            at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })) });
        assert.equal(space.map(0, F), 'ok');
        fill(4);
        const map = ()=>{
            const answer = space.map(F, 16 * F);
            return answer === 'later' ? null : answer;
        };
        const { got, refused, ms } = ended(()=>run.pages.withRoom(16, map, ()=>'no pages'));
        assert.equal(refused, undefined, refused?.message);
        assert.equal(got, 'ok');
        assert.ok(ms < 1000, `${ms} ms`);
        assert.equal(run.pages.demand(), 0);
    }
    finally
    {
        run.close();
    }
});

test('a thread inside its own section of a space waits for none of that space\'s put-outs, which'
    + ' wait for it: a page and a run are refused at once', async()=>{
    const { run, quiet } = await framesOf(()=>true);
    quiet.enter(quiet.join());
    try
    {
        const page = ended(()=>run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page'));
        assert.equal(page.refused?.why, 'pinned');
        assert.match(page.refused?.message ?? '', /inside a section of/);
        const row = ended(()=>run.place(8 * F));
        assert.equal(row.refused?.why, 'apart');
        assert.ok(page.ms < 300 && row.ms < 300, `${page.ms} and ${row.ms} ms`);
        assert.equal(run.pages.coming(), 0, 'nothing put out for them');
        assert.deepEqual([run.pages.demand(), run.pages.run()], [0, null]);
    }
    finally
    {
        run.close();
    }
});

for (const mine of [true, false])
{
    test(`a put-out held back by ${mine ? 'this thread\'s own' : 'another thread\'s long'} section`
        + ' does not keep the keeper from being asked: its page comes', async()=>{
        const { run, fill } = await bodiesOf(64 * KIB, true);
        try
        {
            const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
            closeTable(table);
            const at = run.place(quietBytes({ slots: 8 }));
            const quiet = openQuiet({ memory: run.memory, at, slots: 8, identity: run.identity });
            const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages,
                quiet, at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
                pageFile: { evict: ()=>true, restore: ()=>false, drop: ()=>true } });
            assert.equal(space.map(0, 4 * F), 'ok');
            fill(4);
            const reader = mine ? quiet : openQuiet({ memory: run.memory, at, slots: 8,
                identity: run.identity.identities.join() });
            reader.enter(reader.join());
            space.evictNow(0, 4 * F);
            assert.equal(run.pages.coming(), 4, 'on their way, and held back');
            const { got, refused, ms } = ended(()=>run.pages.withRoom(1, ()=>run.pages.take(),
                ()=>'no page'));
            assert.equal(refused, undefined, refused?.message);
            assert.ok(got.page > 0 && ms < 500, `${ms} ms`);
        }
        finally
        {
            run.close();
        }
    });
}

test('pages given apart are no step towards a run: its wait ends a second after its ask, whatever'
    + ' else is given meanwhile', ()=>{
    const { mine, other } = account();
    const began = performance.now();
    const unserve = serveWhileWaiting(()=>{
        // Steps for others, for longer than the wait may take.
        if (performance.now() - began < 4000)
        {
            other.step();
        }
    });
    try
    {
        const { refused, ms } = ended(()=>mine.withRoom(3, ()=>mine.takeRun(3), ()=>'no run'));
        assert.equal(refused?.why, 'timed-out');
        assert.ok(ms > 900 && ms < 1500, `${ms} ms`);
        assert.match(refused?.message ?? '', /not made in 1000 ms \(/);
    }
    finally
    {
        unserve();
    }
});

test('a run chosen whose pages never come ends in 5 s, never a fault\'s 30', async()=>{
    // The run's pages on their way, held back by another thread's section for good.
    const { run, quiet } = await framesOf(()=>true);
    const reader = openQuiet({ memory: run.memory, at: quiet.at, slots: 8,
        identity: run.identity.identities.join() });
    reader.enter(reader.join());
    try
    {
        const { refused, ms } = ended(()=>run.place(8 * F));
        assert.equal(refused?.why, 'timed-out');
        assert.ok(ms > 4500 && ms < 5800, `${ms} ms`);
        assert.equal(run.pages.run(), null);
    }
    finally
    {
        run.close();
    }
});

test('a keeper whose thread ends while it empties segments for a run: the asker waits a second, not'
    + ' the 5 a run may take, and the next run begins with nothing said of it', ()=>{
    const { ids, mine, other } = account();
    // The keeper on a thread of its own, saying what it may give.
    const keeping = openPages({ identity: ids.join(), memory: mine.memory, at: 0, first: 1,
        count: 8 });
    keeping.setSpare(4);
    const began = performance.now();
    let gone = 0;
    const unserve = serveWhileWaiting(()=>{
        const run = other.run();
        if (gone === 0 && run !== null)
        {
            keeping.keeperRun(run.generation, 'making');
            if (performance.now() - began > 1200)
            {
                gone = performance.now();
                ids.gone(keeping.id);
            }
        }
    });
    try
    {
        const { refused } = ended(()=>mine.withRoom(3, ()=>mine.takeRun(3), ()=>'no run'));
        assert.ok(gone > 0, 'waited for while the keeper was at it');
        assert.equal(refused?.why, 'timed-out');
        assert.ok(performance.now() - gone < 1500, `${performance.now() - gone} ms after`);
        // Another keeper, and a run it has not looked at: not taken for one being made.
        other.setSpare(4);
        const next = ended(()=>mine.withRoom(3, ()=>mine.takeRun(3), ()=>'no run'));
        assert.equal(next.refused?.why, 'timed-out');
        assert.ok(next.ms < 1500, `${next.ms} ms`);
    }
    finally
    {
        unserve();
    }
});

/**
 * A run with no page file whose RAM one space's frames fill: `clean` of them a source's, the
 * rest written by the program.
 *
 * @param {number} clean
 */
const noFileOf = async clean=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 8 * MIB }, threads: 6,
        small: 256 * KIB });
    assert.equal(run.place(F), F);
    /** @param {import('./frames.js').PageFile | null} pageFile @param {any} memory */
    const spaceOn = (pageFile, memory)=>{
        const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
        closeTable(table);
        const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
            slots: 8, identity: memory.identity });
        return { quiet, space: openFrames({ memory: run.memory, table, nullFrame: F,
            pages: memory, quiet, pageFile,
            at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })) }) };
    };
    const { quiet, space } = spaceOn(null, run.pages);
    const other = openPages({ identity: run.identity.identities.join(), memory: run.memory,
        at: run.pages.at, first: run.pages.first, count: run.pages.count,
        spaces: run.pages.spaces, room: run.pages.room });
    const { source } = fileSource();
    assert.equal(space.source(0, clean * F, source), 'ok');
    for (let frame = 0; frame < clean; frame++)
    {
        assert.equal(space.fault(frame), 'ok');
    }
    let mapped = clean;
    return { run, space, quiet, other, withFile: ()=>spaceOn({ evict: ()=>true, restore: ()=>false,
        drop: ()=>true }, other), fill(){
        for (; run.pages.free() > 0; mapped++)
        {
            assert.equal(space.map(mapped * F, F), 'ok');
        }
        return mapped - clean;
    } };
};

test('a run with no page file: a source\'s clean frames are put out for a page and for a run, and'
    + ' no frame its program wrote', async()=>{
    const { run, space, fill } = await noFileOf(40);
    try
    {
        const dirty = fill();
        assert.ok(dirty > 20);
        const page = ended(()=>run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page'));
        assert.ok(page.got?.page > 0 && page.ms < 300, page.refused?.message);
        const row = ended(()=>run.place(8 * F));
        assert.ok(row.got > 0 && row.ms < 300, row.refused?.message);
        const figures = space.figures();
        assert.equal(figures.resident, 40 + dirty - 9, 'nine clean ones went');
        assert.deepEqual([figures.pagesOut, figures.evictFailed], [0, 0]);
        // Until none is left: then at once, saying why.
        let more = 0;
        let last = ended(()=>run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page'));
        for (; last.got !== undefined; more++)
        {
            last = ended(()=>run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page'));
        }
        assert.equal(more, 31, 'every clean one, one by one');
        assert.equal(last.refused?.why, 'pinned');
        assert.match(last.refused?.message ?? '', /the run has no page file$/);
        assert.ok(last.ms < 300, `${last.ms} ms`);
        assert.equal(space.figures().resident, dirty);
    }
    finally
    {
        run.close();
    }
});

test('a run with no page file whose thread is inside its section, and one whose frames are all'
    + ' written: refused at once, nothing put out; where another thread has a page file the'
    + ' dirty ones are waited for', async()=>{
    const inside = await noFileOf(40);
    try
    {
        inside.fill();
        inside.quiet.enter(inside.quiet.join());
        const { refused, ms } = ended(()=>inside.run.pages.withRoom(1,
            ()=>inside.run.pages.take(), ()=>'no page'));
        assert.equal(refused?.why, 'pinned');
        assert.ok(ms < 300, `${ms} ms`);
        assert.equal(inside.run.pages.coming(), 0);
    }
    finally
    {
        inside.run.close();
    }
    const written = await noFileOf(1);
    try
    {
        written.withFile();
        written.space.unmap(0, F);
        written.space.settle();
        written.fill();
        const page = ended(()=>written.run.pages.withRoom(1, ()=>written.run.pages.take(),
            ()=>'no page'));
        assert.equal(page.refused?.why, 'timed-out', 'its thread may still put one out');
        assert.ok(page.ms > 900 && page.ms < 1500, `${page.ms} ms`);
    }
    finally
    {
        written.run.close();
    }
});

test('a thread with no frames of its own, short of a page none of the spaces\' frames can'
    + ' give: refused at once, as a run is; one that may go still is waited for', async()=>{
    const { run, space, other, withFile, fill } = await noFileOf(1);
    const take = ()=>ended(()=>other.withRoom(1, ()=>other.take(), ()=>'no page'));
    try
    {
        fill();
        // The source's frame may go: its thread puts it out as it looks.
        let looks = 0;
        const unserve = serveWhileWaiting(()=>{
            if (looks++ === 3)
            {
                space.settle();
                space.map(500 * F, F);
            }
        });
        const waited = take();
        unserve();
        assert.ok(looks > 3, 'waited for');
        assert.ok(waited.ms < 900, `${waited.ms} ms`);
        // Every frame written now, and no page file in the run.
        space.unmap(0, F);
        space.settle();
        fill();
        const none = take();
        assert.equal(none.refused?.why, 'pinned');
        assert.match(none.refused?.message ?? '', /^no page; no frame of any space can go/);
        assert.ok(none.ms < 300, `${none.ms} ms`);
        assert.deepEqual([other.demand(), other.takersDemand()], [0, 0]);
        // With a page file of its own it puts one out itself.
        withFile();
        assert.ok(take().got?.page > 0);
    }
    finally
    {
        run.close();
    }
});

/** The three that ask `withRoom`: a thread with frames of its own, a run's, one with none. */
const askers = /** @type {[string, (run: any, other: any) => any][]} */ ([
    ['a page asked by a thread with frames', run=>run.pages.withRoom(1, ()=>run.pages.take(),
        ()=>'no page')],
    ['a run', run=>run.place(8 * F)],
    ['a page asked by a thread with none', (_, other)=>other.withRoom(1, ()=>other.take(),
        ()=>'no page')],
]);
for (const [what, ask] of askers)
{
    test(`${what}, every frame pinned: it comes once a pin is let go of, and is refused as pinned`
        + ' where none is within a second', async()=>{
        const { run, space, other } = await noFileOf(100);
        try
        {
            // What its source did not fill lies free: taken, so frames alone could give.
            while (run.pages.free() > 0)
            {
                run.place(F);
            }
            assert.equal(space.pin(0, 100 * F), 'ok');
            const started = performance.now();
            let letGo = 0;
            const unserve = serveWhileWaiting(()=>{
                if (letGo === 0 && performance.now() - started > 5)
                {
                    letGo = performance.now();
                    space.release(0, 100 * F);
                }
                letGo > 0 && space.settle();
            });
            const came = ended(()=>ask(run, other));
            unserve();
            assert.equal(came.refused, undefined, came.refused?.message);
            assert.ok(letGo > 0 && came.ms < 300, `${came.ms} ms`);
            // Pinned again, as many as the pages left hold.
            for (let frame = 0; frame < 100; frame++)
            {
                space.pin(frame * F, F);
            }
            assert.equal(space.figures().pinned, space.figures().resident);
            const never = ended(()=>ask(run, other));
            assert.equal(never.refused?.why, 'pinned', never.refused?.message);
            assert.ok(never.ms > 950 && never.ms < 1400, `${never.ms} ms`);
            assert.deepEqual([run.pages.demand(), run.pages.takersDemand(), run.pages.run()],
                [0, 0, null]);
        }
        finally
        {
            run.close();
        }
    });
}

test('a run the frames cannot make and the asking thread\'s own keeper can: the wait serves the'
    + ' keeper, not kept awake by its own refusals', async()=>{
    const { run, fill } = await bodiesOf(MIB, false);
    try
    {
        const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
        closeTable(table);
        const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
            slots: 8, identity: run.identity });
        const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages,
            quiet, at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
            pageFile: { evict: ()=>true, restore: ()=>false, drop: ()=>true } });
        // Frames that stay: the giver refuses each run, and has nothing else to say.
        assert.equal(space.map(0, 4 * F), 'ok');
        assert.equal(space.pin(0, 4 * F), 'ok');
        fill(20);
        const { got, refused, ms } = ended(()=>run.place(8 * F));
        assert.equal(refused, undefined, refused?.message);
        assert.ok(got > 0 && ms < 500, `${ms} ms`);
        space.release(0, 4 * F);
    }
    finally
    {
        run.close();
    }
});

test('a thread that leaves its wait, or gives no more, as another asks who waits and gives is'
    + ' nobody: no error', async()=>{
    const run = await createMemory({ memory: { hot: 4 << 20 }, threads: 4, spaces: 8 });
    const head = new Int32Array(run.memory.buffer, run.pages.at, bindingJournal(8) + 32);
    // As the two words of an entry are read apart: a ticket yet, its thread gone from it.
    const entry = bindingJournal(8) + 2;
    head.set([0, 7, 1, 3], entry);
    assert.equal(run.pages.late(), 0);
    head.fill(0, entry, entry + 4);
    // The pages said, and who said them already let go of (`H_SPARE`, `H_GIVER`).
    head[22] = 5;
    assert.equal(run.pages.spare(), 0);
    head[22] = 0;
    run.close();
});

for (const [how, choose] of /** @type {[string, boolean][]} */ ([['on their way, held back by another thread\'s long section', false],
    ['chosen by a space that then does nothing', true],
    ['pinned right after they were chosen', true]]))
{
    test(`a run whose frames are ${how}: the keeper, which can make it of its bodies, is asked for`
        + ' it soon', async()=>{
        const { run, keeper, fill } = await bodiesOf(MIB, false);
        try
        {
            const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
            closeTable(table);
            const at = run.place(quietBytes({ slots: 8 }));
            // The space another thread's, so this one has no way to put its frames out itself.
            const its = choose ? openMemory(run.memory) : run;
            const quiet = openQuiet({ memory: run.memory, at, slots: 8, identity: its.identity });
            const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: its.pages,
                quiet, at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
                pageFile: { evict: ()=>true, restore: ()=>false, drop: ()=>true } });
            assert.equal(space.map(0, 8 * F), 'ok');
            fill(8);
            assert.ok(run.pages.spare() >= 40, `the keeper may give ${run.pages.spare()}`);
            const reader = openQuiet({ memory: run.memory, at, slots: 8,
                identity: run.identity.identities.join() });
            reader.enter(reader.join());
            let chosen = 0;
            const unserve = serveWhileWaiting(()=>{
                const asked = run.pages.run();
                if (choose && asked !== null && asked.page < 0 && chosen === 0)
                {
                    chosen = run.pages.chooseRun(asked.generation, framePage(run));
                    how.startsWith('pinned') && assert.equal(space.pin(0, 8 * F), 'ok');
                }
            });
            const { got, refused, ms } = ended(()=>run.place(8 * F));
            unserve();
            assert.equal(refused, undefined, `${ms} ms: ${refused?.message}`);
            assert.ok(got > 0 && ms < 500, `${ms} ms`);
            assert.ok(keeper.figures().gaveForDemand >= 8);
            assert.equal(run.pages.run(), null);
        }
        finally
        {
            run.close();
        }
    });
}
/** The first page a frame of a space lies on. @param {any} run */
const framePage = run=>{
    for (let page = run.pages.first; ; page++)
    {
        if (run.pages.framer(page) >= 0)
        {
            return page;
        }
    }
};

test('a run whose frames wait for a section, the keeper\'s bodies no run: the frames are chosen'
    + ' again and make it once the section is left', async()=>{
    const { run, keeper, fill } = await bodiesOf(64 * KIB, true);
    try
    {
        const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
        closeTable(table);
        const at = run.place(quietBytes({ slots: 8 }));
        const quiet = openQuiet({ memory: run.memory, at, slots: 8, identity: run.identity });
        const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages,
            quiet, at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
            pageFile: { evict: ()=>true, restore: ()=>false, drop: ()=>true } });
        assert.equal(space.map(0, 8 * F), 'ok');
        const bodies = fill(4);
        const reader = openQuiet({ memory: run.memory, at, slots: 8,
            identity: run.identity.identities.join() });
        const slot = reader.join();
        reader.enter(slot);
        const left = performance.now() + 150;
        let inside = true;
        const unserve = serveWhileWaiting(()=>{
            if (inside && performance.now() > left)
            {
                inside = false;
                reader.leave(slot);
            }
        });
        const { got, refused, ms } = ended(()=>run.place(8 * F));
        unserve();
        assert.equal(refused, undefined, `${ms} ms: ${refused?.message}`);
        assert.ok(got > 0 && ms >= 145 && ms < 400, `${ms} ms`);
        assert.equal(keeper.figures().hot, bodies, 'no body went for it');
    }
    finally
    {
        run.close();
    }
});

test('a run left to a keeper that does not answer is its alone for half a second, then any'
    + ' space\'s to choose again', ()=>{
    const { ids, mine, other, space } = account();
    const keeping = openPages({ identity: ids.join(), memory: mine.memory, at: 0, first: 1,
        count: 8 });
    keeping.setSpare(4);
    const began = performance.now();
    /** When it was the keeper's alone, first and last. @type {number[]} */
    const alone = [];
    /** @type {Set<number>} */
    const late = new Set();
    let says = false;
    const unserve = serveWhileWaiting(()=>{
        const run = other.run();
        run !== null && run.page < 0 && !run.toKeeper && other.chooseRun(run.generation, 1);
        run?.toKeeper && alone.push(performance.now() - began);
        // A space that read the ask before it was left to the keeper chooses too late.
        run?.toKeeper && late.add(other.chooseRun(run.generation, 1));
        run?.toKeeper && says && keeping.keeperRun(run.generation, 'none');
    });
    const asked = ()=>ended(()=>mine.withRoom(3, ()=>mine.takeRun(3), ()=>'no run', undefined,
        undefined, performance.now() + 800));
    assert.equal(asked().refused?.why, 'timed-out');
    assert.deepEqual([...late], [-1]);
    const silent = [...alone];
    // One that says none is done with it at once.
    alone.length = 0;
    says = true;
    assert.equal(asked().refused?.why, 'timed-out');
    unserve();
    assert.equal(alone.length, 1);
    assert.ok(silent[0] >= 45 && silent[0] < 200, `from ${silent[0]} ms`);
    const last = silent.at(-1) ?? 0;
    assert.ok(last > 450 && last < 700, `to ${last} ms`);
    assert.equal(mine.run(), null);
    assert.ok(space >= 0);
});

test('a run left to the keeper is not chosen by a space, nor left to it while a frame is written',
    async()=>{
        const { run, space, keeper } = await withFrames();
        try
        {
            const { run: asked } = run.pages;
            const generation = run.pages.askRun(8);
            assert.ok(generation !== 0);
            run.pages.run = ()=>{
                const got = asked();
                return got && { ...got, toKeeper: true };
            };
            space.settle();
            assert.equal(asked()?.page, -1, 'the keeper\'s alone');
            run.pages.run = asked;
            space.settle();
            assert.ok((asked()?.page ?? -1) > 0, 'any space\'s again');
            run.pages.dropRun();
            // A write under way, as its space counts it.
            const { at } = /** @type {{ at: number }} */ (run.pages.spaceAt(0));
            const writing = new Int32Array(run.memory.buffer, at);
            Atomics.add(writing, SPACE_KINDS + KIND_WRITING, 1);
            const { hot } = keeper.figures();
            const { refused } = ended(()=>run.pages.withRoom(8, ()=>run.pages.takeRun(8),
                ()=>'no run', undefined, undefined, performance.now() + 300));
            Atomics.sub(writing, SPACE_KINDS + KIND_WRITING, 1);
            assert.equal(refused?.why, 'timed-out');
            assert.equal(keeper.figures().hot, hot, 'no body went');
        }
        finally
        {
            run.close();
        }
    });
/** The keeper's bodies and 8 frames beside them, another thread inside its section for good. */
const withFrames = async()=>{
    const { run, keeper, fill } = await bodiesOf(MIB, false);
    const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
    closeTable(table);
    const at = run.place(quietBytes({ slots: 8 }));
    const quiet = openQuiet({ memory: run.memory, at, slots: 8, identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages,
        quiet, at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
        pageFile: { evict: ()=>true, restore: ()=>false, drop: ()=>true } });
    assert.equal(space.map(0, 8 * F), 'ok');
    fill(8);
    const reader = openQuiet({ memory: run.memory, at, slots: 8,
        identity: run.identity.identities.join() });
    reader.enter(reader.join());
    return { run, keeper, space };
};

test('a taker refused that asks again goes before those that came after its first ask, and one that'
    + ' asks again late does not', ()=>{
    for (const [late, wants] of /** @type {[number, boolean][]} */ ([[0, true], [1100, false]]))
    {
        const { mine, other, pages } = account();
        const no = ()=>'no page';
        assert.ok(ended(()=>mine.withRoom(1, ()=>mine.take(), no)).refused);
        held(late);
        // The first take of each is before it waits.
        let takes = 0;
        let looks = 0;
        /** @type {{ page: number } | null} */
        let first = null;
        const got = other.withRoom(1, ()=>{
            if (++takes === 2)
            {
                // One page comes free as both want it.
                other.give(/** @type {number} */ (pages.pop()));
                try
                {
                    mine.withRoom(1, ()=>{
                        if (++looks === 1)
                        {
                            return null;
                        }
                        first = mine.take();
                        // The one look it has here: the other thread waits beneath it.
                        throw new Error('looked');
                    }, no);
                }
                catch (e){
                    assert.match(String(e), /looked/);
                }
                first === null || other.give(pages.pop() ?? NaN);
            }
            return other.take();
        }, no);
        assert.ok(got !== null);
        assert.equal(first !== null, wants, `${late} ms after the refusal`);
    }
});

test('a run whose frames, more than it needs, wait for a reader that never leaves: made of the'
    + ' cache\'s bodies in well under a second', async()=>{
    const { run, keeper, fill } = await bodiesOf(MIB, false);
    try
    {
        const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
        closeTable(table);
        const at = run.place(quietBytes({ slots: 8 }));
        const quiet = openQuiet({ memory: run.memory, at, slots: 8, identity: run.identity });
        const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages,
            quiet, at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
            pageFile: { evict: ()=>true, restore: ()=>false, drop: ()=>true } });
        assert.equal(space.map(0, 40 * F), 'ok');
        // Not to the last page: the cache would take each body in for one put out, by thousands.
        fill(4);
        const reader = openQuiet({ memory: run.memory, at, slots: 8,
            identity: run.identity.identities.join() });
        reader.enter(reader.join());
        const { got, refused, ms } = ended(()=>run.place(8 * F));
        assert.equal(refused, undefined, `${ms} ms: ${refused?.message}`);
        assert.ok(got > 0 && ms < 700, `${ms} ms`);
        assert.ok(keeper.figures().gaveForDemand >= 8);
    }
    finally
    {
        run.close();
    }
});

/** @param {Awaited<ReturnType<typeof framesOf>>['run']} run */
const pageOf = run=>run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page');

test('a wait of a second and more is counted, with the thread whose section held it', async()=>{
    const { run, quiet } = await framesOf(()=>true);
    const other = run.identity.identities.join();
    const reader = openQuiet({ memory: run.memory, at: quiet.at, slots: 8, identity: other });
    const slot = reader.join();
    assert.deepEqual(run.pages.figures().longWaits, { times: 0, ms: 0, longest: null });
    const began = performance.now();
    reader.enter(slot);
    const unserve = serveWhileWaiting(()=>{
        performance.now() - began > 1300 && reader.inside(slot) && reader.leave(slot);
    });
    try
    {
        const { got, ms } = ended(()=>pageOf(run));
        assert.ok(got !== null && ms > 1200, `${ms} ms`);
        const { times, ms: all, longest } = run.pages.figures().longWaits;
        assert.equal(times, 1);
        assert.ok(Math.abs(all - ms) < 100 && longest?.ms === all, `${all} of ${ms}`);
        assert.deepEqual([longest?.wanted, longest?.thread, longest?.heldBy],
            [1, run.identity.place, other.place]);
        // One had at once is none of them.
        assert.ok(pageOf(run) !== null);
        assert.equal(run.pages.figures().longWaits.times, 1);
    }
    finally
    {
        unserve();
        run.close();
    }
});

test('a thread that waits for pages in Cellar lets go of what others wait for at each look,'
    + ' and waits past a pin\'s second while a reader has pages of it', async()=>{
    const { run, space } = await framesOf(()=>true);
    for (let frame = 0; frame < FRAMES; frame++)
    {
        space.pin(frame * F, F);
    }
    let looks = 0;
    let inside = 0;
    const began = performance.now();
    run.pages.settledBy(()=>{
        looks++;
        // A wait it came to itself would ask it nothing.
        inside += run.pages.withRoom(0, ()=>1, ()=>'') === 1 ? 1 : 0;
        if (performance.now() - began > 1500)
        {
            space.release(0, F);
            return false;
        }
        return true;
    });
    try
    {
        const { got, refused, ms } = ended(()=>pageOf(run));
        assert.equal(refused, undefined, refused?.message);
        assert.ok(got !== null && ms >= 1400 && ms < 2500, `${ms} ms`);
        assert.ok(looks > 5 && inside === looks);
        // With none, a pin is waited for a second.
        run.pages.settledBy(null);
        const plain = ended(()=>pageOf(run));
        assert.equal(plain.refused?.why, 'pinned');
        assert.ok(plain.ms > 900 && plain.ms < 1500, `${plain.ms} ms`);
    }
    finally
    {
        run.close();
    }
});

test('a want that rises again while it is answered is answered after a turn of the loop: the calls'
    + ' that only the loop serves are served between', async()=>{
    const { mine, other } = account();
    let answers = 0;
    let served = 0;
    /** How many answers there had been as each turn of the loop came. @type {number[]} */
    const turns = [];
    const end = mine.onWanted(()=>{
        // Whoever waits wants again before the answer is done.
        if (++answers < 300)
        {
            other.askRun(2);
            other.dropRun();
        }
    });
    const call = setInterval(()=>{
        served++;
        turns.push(answers);
    }, 1);
    other.askRun(2);
    other.dropRun();
    await new Promise(resolve=>{
        const look = ()=>(answers < 300 ? setTimeout(look, 1) : resolve(undefined));
        look();
    });
    clearInterval(call);
    end();
    assert.equal(answers, 300);
    assert.ok(served > 3 && turns[0] < 200, `${served} served, the first after ${turns[0]}`);
});
