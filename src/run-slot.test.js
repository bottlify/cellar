/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The account's one slot for a run asked (`Pages.askRun`), wanted by a thread inside a
 * section of its frames while another's ask has it whose pages are those frames: they leave
 * once the thread leaves its section, which it does not while it waits for the slot. The
 * slot passes to it at once, and the other's run is made after.
 * The same circle where that thread ends its space: it waits for no section of its own.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { bodyOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { closeTable } from './frames-space.fixture.js';
import { framesBytes, openFrames } from './frames.js';
import { createMemory } from './memory.js';
import { WrongLayout } from './bytes.js';
import { openPages } from './pages.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { openQuiet, quietBytes } from './quiet.js';

const KIB = 1024;
const MIB = 1024 * KIB;
const F = 65536;
const FRAMES = 600;

/**
 * A full run: a keeper's bodies in segments of 4 MiB, which can make a run, and the rest the
 * frames of a space this thread is inside a section of; `other` the account as another
 * thread has it open.
 *
 * @param {number} [bodies]  the keeper's, 0 for a run only frames can make
 */
const fullRun = async(bodies = 130)=>{
    const run = await createMemory({ memory: { hot: 24 * MIB, limit: 72 * MIB }, threads: 4,
        small: 256 * KIB });
    const keeper = await run.openKeeper({ segmentBytes: 4 * MIB, disk: memoryDisk() });
    await keeper.ready();
    const reader = run.reader(keeper.calls);
    for (let n = 0; n < bodies; n++)
    {
        assert.equal(reader.put(`b/${n}`, bodyOf(60 * KIB, 1)), true);
    }
    const nullFrame = run.place(F);
    const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
        slots: 8, identity: run.identity });
    const slot = quiet.join();
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
        at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
        pageFile: { evict: ()=>true, restore: ()=>false, drop: ()=>true } });
    for (let frame = 0; run.pages.free() > 0; frame++)
    {
        assert.equal(space.map(frame * F, F), 'ok');
    }
    const { at, first, count } = run.pages;
    const other = openPages({ memory: run.memory, at, first, count,
        identity: run.identity.identities.join() });
    quiet.enter(slot);
    return { run, space, other, leave: ()=>quiet.leave(slot) };
};

/** A table of identities for one thread more than the first. */
const twoIds = ()=>openIdentities({ at: 0, count: 2,
    memory: new SharedArrayBuffer(identitiesBytes({ count: 2 })) });
/** A run of 16 pages placed and given back: the ms it took. @param {any} run */
const placed = run=>{
    const started = performance.now();
    run.give(run.place(16 * F));
    return performance.now() - started;
};

for (const inside of [true, false])
{
    test('a run asked by one that does not wait for it, of the frames of a space whose thread'
        + ` asks for a run ${inside ? 'inside' : 'outside'} its section: that thread has its run`
        + ' at once',
    async()=>{
        const { run, space, other, leave } = await fullRun();
        inside || leave();
        const asked = other.askRun(4);
        assert.ok(asked !== 0);
        // Chosen over its frames before it waits: it finds that as it does.
        space.settle();
        assert.ok((run.pages.run()?.page ?? -1) > 0);
        const ms = placed(run);
        assert.ok(ms < 500, `waited for an ask nobody waits for: ${ms} ms`);
        assert.equal(other.runAsks(asked), false, 'its ask gave way');
        assert.ok(other.askRun(4) !== 0, 'and is asked again');
        other.dropRun();
        inside && leave();
        run.close();
    });
}

test('a run another thread waits for, of the frames of a space whose thread is inside its'
    + ' section and asks for a run: that thread has its run at once, the other its own after',
async()=>{
    const { run, space, other, leave } = await fullRun();
    let ms = -1;
    const got = other.withRoom(4, ()=>{
        // Asked and waited for by now: the other thread's turn, between two looks.
        if (ms < 0 && run.pages.run() !== null)
        {
            ms = placed(run);
            leave();
        }
        // The turn of the thread whose frames the other's run is made of.
        space.settle();
        return other.takeRun(4);
    }, ()=>'no run');
    assert.ok(ms >= 0 && ms < 500, `waited for an ask that waited for it: ${ms} ms`);
    assert.ok(got.page > 0);
    run.close();
});

test('a space ended by a thread inside its own section of it: thrown at once, as the frames wait'
    + ' for that section, and ended by the close after it', async()=>{
    const { run, space, leave } = await fullRun();
    assert.throws(()=>space.close({ end: true }), /leave the section, then close again/);
    // A thread that may not block asks again by its contract.
    const wait = Atomics.wait;
    Reflect.set(Atomics, 'wait', ()=>{
        throw new TypeError('no blocking here');
    });
    try
    {
        assert.equal(space.close({ end: true }), false);
    }
    finally
    {
        Reflect.set(Atomics, 'wait', wait);
    }
    const held = run.pages.free();
    leave();
    assert.equal(space.close({ end: true }), true);
    assert.ok(run.pages.free() > held, 'its pages given back');
    assert.equal(run.pages.heldByOthers(-1), 0);
    run.close();
});

test('a taker outside every section holds the slot, only frames of a waiting thread\'s space left'
    + ' for it: that thread asks its own run at once, and is told there is none', async()=>{
    const { run, space, other, leave } = await fullRun(0);
    let ms = -1;
    const got = other.withRoom(4, ()=>{
        if (ms < 0 && run.pages.run() !== null)
        {
            const started = performance.now();
            assert.throws(()=>run.place(16 * F), (/** @type {any} */ e)=>e.why === 'apart');
            ms = performance.now() - started;
            leave();
        }
        space.settle();
        return other.takeRun(4);
    }, ()=>'no run');
    assert.ok(ms >= 0 && ms < 500, `waited for one that waited for it: ${ms} ms`);
    assert.ok(got.page > 0, 'and the other has its run after');
    run.close();
});

test('a run asked while the thread of a space waits for pages inside its section: the space\'s own'
    + ' look chooses none of its frames for it', async()=>{
    const { run, space, other, leave } = await fullRun(0);
    const asked = other.askRun(4);
    let looked = 0;
    assert.throws(()=>run.pages.withRoom(1, ()=>{
        if (run.pages.takersDemand() > 0)
        {
            space.settle();
            looked++;
            assert.equal(run.pages.run()?.page, -1, 'none chosen');
            assert.equal(space.figures().gaveForRun, 0);
        }
        return null;
    }, ()=>'no page'), (/** @type {any} */ e)=>e.why === 'pinned');
    assert.ok(looked > 0);
    // Its wait over and its section left, they are chosen.
    leave();
    space.settle();
    assert.equal(other.runAsks(asked), true);
    assert.ok((run.pages.run()?.page ?? -1) > 0);
    run.close();
});

test('a run whose pages are free already, each owed to a charge: others go for it, and it is taken',
    async()=>{
        const run = await createMemory({ memory: { hot: 24 * MIB, limit: 72 * MIB,
            reserve: 16 * MIB }, threads: 4, small: 256 * KIB });
        const nullFrame = run.place(F);
        const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
        closeTable(table);
        const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
            slots: 8, identity: run.identity });
        const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
            at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
            pageFile: { evict: ()=>true, restore: ()=>false, drop: ()=>true } });
        const hole = run.place(16 * F);
        const room = run.place(16 * F, { reaching: true });
        for (let frame = 0; run.pages.free() > 0; frame++)
        {
            assert.equal(space.map(frame * F, F), 'ok');
        }
        run.give(hole);
        run.reach(room, 0, 16 * F);
        assert.equal(run.pages.free(), 0, '16 pages in a row nobody has, and none to take');
        const ms = placed(run);
        assert.ok(ms < 500, `${ms} ms`);
        assert.equal(run.pages.demand(), 0);
        run.give(room);
        run.close();
    });

test('of two takers held up by each other the younger alone is refused; one that has its pages and'
    + ' is gone since the look is no circle, but looked at again', async()=>{
    const { run, other: a, leave } = await fullRun(0);
    const b = openPages({ memory: run.memory, at: run.pages.at, first: run.pages.first,
        count: run.pages.count, identity: run.identity.identities.join() });
    a.insideBy(a, 40, ()=>true);
    b.insideBy(b, 41, ()=>true);
    /** @type {Record<string, boolean>} */
    const refused = {};
    // One that wants a page, then one that wants a run, which is not spared as the oldest.
    for (const wanted of [1, 4])
    {
        let looks = 0;
        a.giveBy(()=>{
            looks++;
            if (looks === 1)
            {
                // Alone inside a section: it waits for none that waits.
                a.heldUp();
            }
            if (looks === 2)
            {
                b.giveBy(()=>{
                    b.seeWaited();
                    a.seeWaited();
                    refused[`younger of ${wanted}`] = b.heldUp();
                    refused[`oldest of ${wanted}`] = a.heldUp();
                    return 'told';
                });
                assert.throws(()=>b.withRoom(1, ()=>null, ()=>'b'), /told/);
                // As `a` saw it before `b` went.
                refused[`gone of ${wanted}`] = a.heldUp();
            }
            return looks < 3 ? 0 : 'over';
        });
        assert.throws(()=>a.withRoom(wanted, ()=>null, ()=>'a'), /over/);
    }
    assert.deepEqual(refused, { 'younger of 1': true, 'oldest of 1': false, 'gone of 1': false,
        'younger of 4': true, 'oldest of 4': true, 'gone of 4': false });
    leave();
    run.close();
});

test('a taker said gone and not repaired yet, its place in the table still there: its space is held'
    + ' up by it no more', async()=>{
    const { run, other: a, leave } = await fullRun(0);
    const identities = run.identity.identities;
    const b = openPages({ memory: run.memory, at: run.pages.at, first: run.pages.first,
        count: run.pages.count, identity: identities.join() });
    b.insideBy(b, 41, ()=>true);
    /** @type {boolean[]} */
    const seen = [];
    b.giveBy(()=>{
        a.seeWaited();
        seen.push(a.waitedIn(41));
        // Its thread ended here, as it waits: fenced, its repairs still to run.
        identities.fence(b.id);
        a.seeWaited();
        seen.push(a.waitedIn(41));
        return 'ended';
    });
    assert.throws(()=>b.withRoom(1, ()=>null, ()=>'b'));
    assert.deepEqual(seen, [true, false]);
    leave();
    run.close();
});

test('a run\'s floor past 2^17 pages, 8 GiB of RAM: the generation beside it stands, and the ask is'
    + ' answered', ()=>{
    // The words alone: no page of these is ever touched.
    const count = 2 ** 17 + 64;
    const memory = new WebAssembly.Memory({ initial: 16, maximum: 65536, shared: true });
    const identities = twoIds();
    const pages = openPages({ memory, at: 0, first: 16, count, identity: identities.join() });
    const space = pages.joinSpace();
    pages.joined(space);
    pages.hold(space, 1);
    const asked = pages.askRun(4);
    for (const floor of [2 ** 17 - 1, 2 ** 17, count])
    {
        pages.unchooseRun(asked, 16, 16 + floor);
        assert.equal(pages.run()?.floor, 16 + floor);
    }
    pages.refuseRun(asked, 2);
    assert.equal(pages.runRefused(asked), 2, 'the answer of this ask still');
    pages.dropRun();
});

test('the account of a build whose words lay elsewhere is refused, not read as this one\'s', ()=>{
    const memory = new WebAssembly.Memory({ initial: 2, maximum: 16, shared: true });
    const identities = twoIds();
    // The tag of the words as they lay before a run's slot had its owner.
    new Int32Array(memory.buffer)[2] = -0x504d0000 + 64;
    assert.throws(()=>openPages({ memory, at: 0, first: 2, count: 8, identity: identities.join() }),
        WrongLayout);
});

/**
 * `Atomics[name]` as `made` makes it of its own, while `work` runs.
 *
 * @param {'load' | 'add' | 'store'} name @param {(was: any) => any} made
 * @param {() => void} work
 */
const patched = (name, made, work)=>{
    const was = Atomics[name];
    /** @type {any} */ (Atomics)[name] = made(was);
    try
    {
        work();
    }
    finally
    {
        /** @type {any} */ (Atomics)[name] = was;
    }
};
/** The words of the run asked: its choice, its generation. */
const AT = 13;
const GENERATION = 15;

for (const [what, name, index] of /** @type {['asks' | 'lets go', 'add' | 'store', number][]} */ ([
    ['asks', 'add', GENERATION], ['lets go', 'store', AT]]))
{
    test(`a thread that ends as it ${what}, the slot held in its name: said gone, the slot is`
        + ' free, and the next run is asked and made', async()=>{
        const { run, other, leave } = await fullRun();
        leave();
        what === 'lets go' && assert.ok(other.askRun(4) !== 0);
        // Ended there for good: nothing after this step of it is done.
        assert.throws(()=>patched(name, was=>(/** @type {any[]} */ ...args)=>{
            if (args[1] === index)
            {
                throw new Error('ended here');
            }
            return was(...args);
        }, ()=>(what === 'asks' ? other.askRun(4) : other.dropRun())), /ended here/);
        assert.equal(run.pages.askRun(4), 0, 'held in its name');
        run.pages.gone(other.id);
        assert.ok(run.pages.askRun(4) !== 0, 'nobody holds it');
        run.pages.dropRun();
        const ms = placed(run);
        assert.ok(ms < 500, `${ms} ms`);
        run.close();
    });
}

test('a refusal, a floor and the keeper\'s word said of an ask that gave way as they are written:'
    + ' none reaches the ask after it', async()=>{
    for (const say of [
        (/** @type {any} */ pages, /** @type {number} */ asked)=>pages.refuseRun(asked, 2, true),
        (/** @type {any} */ pages, /** @type {number} */ asked)=>pages.unchooseRun(asked,
            pages.first + 9, pages.first + 200),
        (/** @type {any} */ pages, /** @type {number} */ asked)=>pages.keeperRun(asked, 'none')])
    {
        const { run, other, leave } = await fullRun();
        const asked = other.askRun(4);
        let next = 0;
        patched('load', was=>(/** @type {any[]} */ ...args)=>{
            const value = was(...args);
            // The first of the ask's words it reads: another ask has the slot from there on.
            if (next === 0 && args[1] >= GENERATION && args[1] < GENERATION + 5)
            {
                next = -1;
                other.dropRun();
                next = other.askRun(4);
            }
            return value;
        }, ()=>say(run.pages, asked));
        assert.ok(next > 0);
        assert.equal(run.pages.runRefused(next), 0, 'not refused');
        assert.equal(run.pages.run()?.floor, run.pages.first, 'its floor its own');
        assert.notEqual(run.pages.wantedRun(), null, 'the keeper may make it');
        other.dropRun();
        leave();
        run.close();
    }
});
