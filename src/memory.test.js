/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's memory as one object (`memory.js`): its sizes refused out of their
 * rules, its head read back by another opening and refused where it is not
 * Cellar's or of another layout, ranges placed small and large and given back,
 * nothing written outside the head and the ranges placed, the accounts and the
 * keeper through it, and one report whose pages add up.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { RunBroken, createMemory, openMemory } from './memory.js';
import { createRingMemory, openRing, ringBytes } from './ring.js';
import { createJournalMemory, journalBytes, openJournal } from './journal.js';
import { bodyOf } from './cache.fixture.js';
import { createLinkMemory } from './link.js';
import { Fenced, GONE_BOUND_MS, LockHeld } from './identity.js';

const MIB = 1 << 20;
const GIB = 2 ** 30;

test('sizes out of their rules are refused at once, naming the rule and the numbers', async()=>{
    await assert.rejects(createMemory({ memory: { hot: 17 * GIB } }), /past the most, 16 GiB/);
    await assert.rejects(createMemory({ memory: { hot: 8 * MIB, limit: 4 * MIB } }),
        /hot <= limit <= 3 \* hot/);
    await assert.rejects(createMemory({ memory: { hot: 8 * MIB, limit: 25 * MIB } }),
        /hot <= limit <= 3 \* hot/);
    await assert.rejects(createMemory({ memory: { hot: 8 * MIB, limit: 20 * MIB },
        diskRoom: 4 * MIB }), /wants 0\.01 GiB on the disk, which has room for 0\.00 GiB/);
    await assert.rejects(createMemory({ memory: { hot: 0 } }), /hot RAM of 0 bytes/);
    const hot = { hot: 8 * MIB };
    for (const small of [3 * 65536, 32768, 2 ** 31, NaN])
    {
        await assert.rejects(createMemory({ memory: hot, small }),
            new RegExp(`small ranges in ${small} bytes: a power of two from 64 KiB to 1 GiB`));
    }
    for (const spaces of [0, 1.5, 1 << 17])
    {
        await assert.rejects(createMemory({ memory: hot, spaces }),
            new RegExp(`memory: spaces ${spaces}, not an integer from 1`));
    }
    for (const slots of [0, -1, 1 << 17])
    {
        await assert.rejects(createMemory({ memory: hot, readers: { slots } }),
            new RegExp(`memory: a reader's slots ${slots}, not an integer from 1`));
    }
});

test('hot RAM past 4 GiB is a 64-bit memory: its address and its frame table\'s 8-byte'
    + ' entries said by the head, read the same on another thread; its pages placed past'
    + ' 4 GiB', async()=>{
    const run = await createMemory({ memory: { hot: 5 * GIB }, threads: 4 });
    const other = openMemory(run.memory);
    assert.deepEqual([run.address, run.entryBytes], ['i64', 8]);
    assert.deepEqual([other.address, other.entryBytes], ['i64', 8]);
    assert.equal(other.hot, 5 * GIB);
    // A page past 4 GiB, taken on the other thread: the memory grown to it by a BigInt.
    const high = other.pages.takeAt(other.pages.first + other.pages.count - 1, 1);
    assert.ok(high !== null && high.page * 65536 > 4 * GIB, 'a page past 4 GiB');
    const words = new Int32Array(run.memory.buffer, high.page * 65536, 4);
    Atomics.store(words, 1, 7);
    assert.equal(Atomics.load(new Int32Array(other.memory.buffer, high.page * 65536, 4), 1), 7);
    other.pages.give(high.page);
    other.close();
    run.close();
});

test('a memory opened on another thread reads its head; a foreign or other head is refused',
    async()=>{
        const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 4,
            accounts: { tab: { limit: 2 * MIB, kinds: { guest: Infinity, cache: MIB } } } });
        const other = openMemory(run.memory);
        // A memory of 4 GiB or less: 32-bit addresses, a frame table of 4-byte entries,
        // the same read from the head on every thread.
        assert.deepEqual([run.address, run.entryBytes], ['i32', 4]);
        assert.deepEqual([other.address, other.entryBytes], ['i32', 4]);
        assert.equal(other.hot, 8 * MIB);
        assert.equal(other.limit, 24 * MIB);
        assert.notEqual(other.identity.id, run.identity.id);
        assert.equal(other.account('tab').take(MIB, 'guest'), true);
        assert.equal(run.account('tab').figures().used, MIB, 'one account, from either');
        assert.throws(()=>openMemory(new WebAssembly.Memory({ initial: 1, maximum: 2,
            shared: true })), /not a memory createMemory made/);
        assert.throws(()=>openMemory(/** @type {any} */ (new WebAssembly.Memory({ initial: 1 }))),
            /not a shared WebAssembly.Memory/);
        // An older layout's head: refused, naming both.
        const head = new Int32Array(run.memory.buffer, 0, 4);
        head[1] = 0;
        assert.throws(()=>openMemory(run.memory), /layout 0, 32-bit, and this Cellar reads layout 1/);
        head[1] = 1;
        other.close();
        run.close();
    });

test('ranges placed small and large share the pages, are given back, and nothing outside the'
    + ' head and them is written', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const all = new Uint8Array(run.memory.buffer);
    const head = run.figures().head;
    const before = run.figures().pages.free;
    const ringAt = run.place(ringBytes({ capacity: 4096 }));
    const shape = { records: 16, bytes: 64 };
    const journalAt = run.place(journalBytes(shape));
    const bigAt = run.place(600_000);
    assert.equal(ringAt % 64, 0);
    assert.notEqual(Math.floor(ringAt / 65536), Math.floor(bigAt / 65536));
    assert.equal(Math.floor(ringAt / 65536), Math.floor(journalAt / 65536),
        'small ranges share a page');
    assert.equal(run.figures().pages.free, before - 10, 'the large one a run of its pages');
    // Everything but the head and the ranges placed: one value, then used.
    /** @type {[number, number][]} */
    const ranges = [[0, head], [ringAt, ringBytes({ capacity: 4096 })],
        [journalAt, journalBytes(shape)], [bigAt, 600_000]];
    const inside = (/** @type {number} */ at)=>ranges.some(([from, length])=>at >= from
        && at < from + length);
    for (let at = head; at < all.length; at++)
    {
        if (!inside(at))
        {
            all[at] = 0xee;
        }
    }
    const ring = openRing(createRingMemory({ capacity: 4096, memory: run.memory, at: ringAt }));
    assert.equal(ring.write(Uint8Array.of(1, 2, 3)), true);
    const journal = openJournal(createJournalMemory({ ...shape, memory: run.memory,
        at: journalAt }));
    journal.draft(4).setInt32(0, 9, true);
    assert.equal(journal.read(journal.commit(), view=>view.getInt32(0, true)), 9);
    all.fill(7, bigAt, bigAt + 600_000);
    let outside = 0;
    for (let at = head; at < all.length; at++)
    {
        outside += !inside(at) && all[at] !== 0xee ? 1 : 0;
    }
    assert.equal(outside, 0, 'nothing written outside the ranges placed');
    run.give(ringAt);
    run.give(journalAt);
    run.give(bigAt);
    assert.throws(()=>run.give(bigAt), /no range placed/);
    assert.equal(run.figures().pages.free, before);
    assert.equal(run.figures().places.small.used, 0);
    run.close();
});

test('the keeper and its readers through the object; one report adds up the pages', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB, limit: 32 * MIB }, threads: 4 });
    const keeper = await run.openKeeper({ budget: 4 * MIB, segmentBytes: 256 * 1024 });
    const calls = { reserve: keeper.reserve, raise: (/** @type {string} */ name)=>keeper.raise(name),
        raiseLater: ()=>{}, drop: (/** @type {string} */ name)=>{
            keeper.drop(name);
        } };
    const other = openMemory(run.memory);
    const reader = other.reader(calls);
    assert.equal(reader.put('a', bodyOf(5000, 1)), true);
    assert.equal(run.reader(calls).with('a', body=>body.length), 5000);
    const at = other.place(8192);
    const figures = run.figures();
    assert.equal(figures.keeper?.hotBytes, 5000);
    // Every page of the account: free, the small ranges', or taken by the keeper.
    const pages = figures.pages;
    assert.equal(pages.free + figures.places.small.bytes / 65536 + figures.places.runBytes / 65536
        + Math.ceil((figures.keeper?.segmentBytes ?? 0) / 65536)
        + Math.ceil((figures.keeper?.indexBytes ?? 0) / 65536), pages.count,
    'every page accounted for');
    assert.equal(figures.commit.limit, 32 * MIB);
    other.close();
    assert.throws(()=>run.give(at), /no range placed/, 'its close gave its range back');
    run.close();
});

for (const seen of [true, false])
{
    test(`the places' lock held by a thread that died ${seen ? 'and was fenced: another\'s gone'
        + ' completes, the holder\'s ranges given back on its way' : 'unseen: another\'s gone'
        + ' is LockHeld within the bound, and said again once the holder is fenced completes'}`,
    async()=>{
        const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
        const before = run.figures();
        const x = openMemory(run.memory);
        const y = openMemory(run.memory);
        x.place(4096);
        x.place(600_000);
        y.place(4096);
        // Y died inside a place or a give: the places' lock, word 7 of the head, its.
        Atomics.store(new Int32Array(run.memory.buffer, 0, 8), 7, y.identity.id);
        if (!seen)
        {
            const started = performance.now();
            assert.throws(()=>run.identities.gone(x.identity.id), LockHeld);
            const waited = performance.now() - started;
            assert.ok(waited >= GONE_BOUND_MS && waited < 3 * GONE_BOUND_MS,
                `LockHeld after ${waited.toFixed(0)} ms`);
        }
        run.identities.fence(y.identity.id);
        assert.doesNotThrow(()=>run.identities.gone(x.identity.id));
        assert.equal(Atomics.load(new Int32Array(run.memory.buffer, 0, 8), 7), 0, 'the lock free');
        const after = run.figures();
        assert.deepEqual([after.places.small.used, after.places.runs, after.pages.free],
            [before.places.small.used, before.places.runs, before.pages.free],
            'X\'s ranges and Y\'s given back');
        const at = run.place(4096);
        run.give(at);
        run.close();
    });
}

test('two threads opening the keeper at once: one opens it, the other is refused by name; a'
    + ' reader meanwhile is refused; an opening that fails leaves the word free', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const other = openMemory(run.memory);
    const shape = { budget: 4 * MIB, segmentBytes: 256 * 1024 };
    await assert.rejects(run.openKeeper({ budget: -1 }), /a budget of -1 bytes/);
    const first = run.openKeeper(shape);
    assert.throws(()=>other.reader(/** @type {any} */ ({})), /one is being opened/);
    const second = other.openKeeper(shape);
    const settled = await Promise.allSettled([first, second]);
    assert.deepEqual(settled.map(one=>one.status), ['fulfilled', 'rejected']);
    assert.match(String(/** @type {PromiseRejectedResult} */ (settled[1]).reason),
        /its keeper is open already, or being opened/);
    other.close();
    run.close();
});

test('a thread said gone while it opens the keeper frees the claim for another, and its own'
    + ' opening publishes nothing', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const other = openMemory(run.memory);
    const shape = { budget: 4 * MIB, segmentBytes: 256 * 1024 };
    const dying = other.openKeeper(shape);
    assert.throws(()=>run.reader(/** @type {any} */ ({})), /one is being opened/);
    run.identities.gone(other.identity.id);
    // Claimed at once, before the dying opening runs on: the gone freed the word.
    const mine = run.openKeeper(shape);
    await assert.rejects(dying, /Fenced|said gone/);
    assert.ok(await mine);
    run.reader(/** @type {any} */ ({}));
    run.close();
});

/**
 * A worker as `attach` sees it, that never joins: its listeners counted, and
 * what it is posted cloned as a port clones it.
 */
const neverJoins = ()=>{
    /** @type {Set<string>} */
    const listening = new Set();
    /** @param {string} name @param {Function} take */
    const key = (name, take)=>`${name} ${String(take).length}`;
    return {
        listening,
        posted: 0,
        /** @param {any} message */
        postMessage(message){
            structuredClone(message);
            this.posted++;
        },
        terminate: ()=>undefined,
        on: (/** @type {string} */ name, /** @type {Function} */ take)=>{
            listening.add(key(name, take));
        },
        off: (/** @type {string} */ name, /** @type {Function} */ take)=>{
            listening.delete(key(name, take));
        },
    };
};

/** What an attach may leave behind, to compare before and after. @param {any} run */
const held = run=>{
    const figures = run.figures();
    return { live: figures.identities.live, small: figures.places.small.used,
        runs: figures.places.runBytes, free: figures.pages.free, workers: figures.workers };
};

test('an attach that fails - no room for its link, an extra that does not clone - gives back'
    + ' all it took: the identity, the range, the link, the listeners', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const before = held(run);
    const worker = neverJoins();
    await assert.rejects(run.attach(worker, { link: { capacity: 64 * MIB } }), /no room/);
    assert.deepEqual(held(run), before);
    assert.equal(worker.listening.size, 0);
    await assert.rejects(run.attach(worker, { extra: ()=>{} }), { name: 'DataCloneError' });
    assert.deepEqual(held(run), before);
    assert.equal(worker.listening.size, 0);
    run.close();
});

test('the memory closed while an attach waits: the worker ended first, the attach fails as'
    + ' ended, and nothing is given back twice', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const other = openMemory(run.memory);
    const before = held(other);
    const worker = neverJoins();
    const attaching = run.attach(worker, { timeoutMs: 2000 });
    await new Promise(resolve=>setTimeout(resolve, 20));
    assert.equal(worker.posted, 1);
    run.close();
    await assert.rejects(attaching, /ended before it joined: the memory was closed/);
    assert.equal(worker.listening.size, 0);
    assert.deepEqual(held(other), { ...before, live: before.live - 1 }, 'the run parted');
    other.close();
});

test('a limit that is no whole number of pages is rounded up to one, as hot is', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 8 * MIB + 1000 } });
    const other = openMemory(run.memory);
    assert.equal(run.limit, 8 * MIB + 65536);
    assert.equal(other.limit, 8 * MIB + 65536);
    assert.equal(run.figures().commit.limit, 8 * MIB + 65536);
    other.close();
    run.close();
});

test('a fenced thread gives nothing: a zombie\'s give of its own range, reclaimed and placed'
    + ' again by another, is refused and the other\'s range stays', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const zombie = openMemory(run.memory);
    const at = zombie.place(600_000);
    const small = zombie.place(256);
    run.identities.gone(zombie.identity.id);
    const again = run.place(600_000);
    const againSmall = run.place(256);
    assert.deepEqual([again, againSmall], [at, small], 'the same ranges placed again');
    assert.throws(()=>zombie.give(at), Fenced);
    assert.throws(()=>zombie.give(small), Fenced);
    run.give(again);
    run.give(againSmall);
    run.close();
});

test('a thread fenced closes its memory all the same: no step refuses, and its gone after leaves'
    + ' every page whole', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const free = run.figures().pages.free;
    const zombie = openMemory(run.memory);
    zombie.place(600_000);
    zombie.place(256);
    run.identities.fence(zombie.identity.id);
    assert.doesNotThrow(()=>zombie.close());
    assert.doesNotThrow(()=>zombie.close(), 'and again');
    run.identities.gone(zombie.identity.id);
    assert.equal(run.figures().pages.free, free);
    run.close();
});

test('a fence that lands inside close ends that step alone: the close goes on, takes every'
    + ' repair off and parts', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const free = run.figures().pages.free;
    const zombie = openMemory(run.memory);
    zombie.place(600_000);
    // The fence lands as close gives back the zombie's run: inside its reclaim.
    const retake = zombie.pages.retake;
    zombie.pages.retake = (page, mark)=>{
        run.identities.fence(zombie.identity.id);
        return retake(page, mark);
    };
    assert.doesNotThrow(()=>zombie.close());
    assert.equal(zombie.identities.figures().repairs, 0, 'every repair of it taken off');
    run.identities.gone(zombie.identity.id);
    assert.equal(run.figures().pages.free, free);
    run.close();
});

test('close answers how many repairs of primitives opened by hand it dropped: 0 where their'
    + ' openers closed them first', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const shape = { records: 16, writers: 4, slotBytes: 64 };
    for (const closedFirst of [true, false])
    {
        const here = openMemory(run.memory);
        const journal = openJournal(createJournalMemory({ ...shape, memory: run.memory,
            at: run.place(journalBytes(shape)) }), { identity: here.identity });
        if (closedFirst)
        {
            journal.close();
        }
        assert.equal(here.close(), closedFirst ? 0 : 1);
        assert.equal(here.close(), 0, 'closed already');
    }
    run.close();
});

test('a run whose page a host gave by hand gives back only its own: RunBroken on its give,'
    + ' counted on its owner\'s gone, never another\'s page given', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const free = run.figures().pages.free;
    const other = openMemory(run.memory);
    const page = (/** @type {number} */ at)=>at / 65536 + 3;
    // Live: the host gives a page of its run through the pages; another thread takes it.
    const at = run.place(600_000);
    run.pages.give(page(at));
    let taken = -1;
    for (let k = 0; k < 64 && taken !== page(at); k++)
    {
        const one = /** @type {{ page: number }} */ (other.pages.take());
        taken = one.page;
    }
    assert.equal(taken, page(at), 'the page is the other\'s now');
    assert.throws(()=>run.give(at), RunBroken);
    assert.equal(other.pages.takerOf(page(at)), other.identity.id, 'the other\'s page kept');
    assert.deepEqual([run.figures().places.runs, run.figures().places.foreignPages], [0, 1]);
    // Repair: a dead thread's run, a page of it given by hand: counted, no throw.
    const dying = openMemory(run.memory);
    const lost = dying.place(600_000);
    run.pages.give(page(lost));
    assert.doesNotThrow(()=>run.identities.gone(dying.identity.id));
    assert.deepEqual([run.figures().places.runs, run.figures().places.foreignPages], [0, 2]);
    other.close();
    assert.equal(run.figures().pages.free, free, 'every other page given back');
    run.close();
});

test('a run\'s page given by hand and placed by another primitive is that one\'s: the run\'s give'
    + ' is RunBroken and its repair counts it, the other\'s placed page left placed', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const other = openMemory(run.memory);
    const third = (/** @type {number} */ at)=>at / 65536 + 3;
    /** The page given by hand, taken and placed by `other` as a frame or a keeper does. @param {number} page */
    const placedByOther = page=>{
        run.pages.give(page);
        for (let k = 0; k < 64; k++)
        {
            const one = /** @type {{ page: number }} */ (other.pages.take());
            if (one.page === page)
            {
                other.pages.placed(page);
                return;
            }
        }
        assert.fail(`page ${page} not taken again`);
    };
    const at = run.place(600_000);
    placedByOther(third(at));
    assert.throws(()=>run.give(at), RunBroken);
    assert.equal(run.pages.taken(third(at)), true, 'the other\'s placed page still placed');
    assert.deepEqual([run.figures().places.runs, run.figures().places.foreignPages], [0, 1]);
    const dying = openMemory(run.memory);
    const lost = dying.place(600_000);
    placedByOther(third(lost));
    run.identities.gone(dying.identity.id);
    assert.equal(run.pages.taken(third(lost)), true, 'kept through the repair too');
    assert.deepEqual([run.figures().places.runs, run.figures().places.foreignPages], [0, 2]);
    run.close();
});

test('a fenced thread\'s close clears the root of the keeper it closed: another opens one after',
    async()=>{
        const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
        const keeping = openMemory(run.memory);
        await keeping.openKeeper();
        run.identities.fence(keeping.identity.id);
        keeping.close();
        run.identities.gone(keeping.identity.id);
        const keeper = await run.openKeeper();
        assert.equal(typeof keeper.figures().reserved, 'number', 'a keeper open over it again');
        run.close();
    });

test('a close runs every step whatever one throws, and throws what failed after the last, in one'
    + ' AggregateError', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const here = openMemory(run.memory);
    const free = run.figures().pages.free;
    await here.openKeeper();
    here.place(600_000);
    // A step that throws LockHeld: the link opened through the object fails its close.
    const { a } = createLinkMemory();
    const link = here.link(a);
    link.close = ()=>{
        throw new LockHeld('a link', 7, 1000);
    };
    /** @type {unknown} */
    let thrown;
    try
    {
        here.close();
    }
    catch (e){
        thrown = e;
    }
    assert.ok(thrown instanceof AggregateError, `${thrown}`);
    assert.ok(thrown.errors.length === 1 && thrown.errors[0] instanceof LockHeld);
    assert.match(thrown.message, /1 of its steps failed: LockHeld: a link: the lock is held/);
    assert.equal(here.identities.figures().repairs, 0, 'every repair taken off: it parted');
    assert.equal(run.figures().pages.free, free, 'its run and its keeper\'s pages given back');
    const keeper = await run.openKeeper();
    assert.equal(typeof keeper.figures().reserved, 'number', 'the keeper\'s root cleared');
    run.close();
});

test('a keeper opened through the object gives back every page it held at its close, the host\'s'
    + ' or the object\'s: a new keeper starts from the same free pages', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    const other = openMemory(run.memory);
    const before = other.pages.free();
    for (let round = 0; round < 2; round++)
    {
        const keeper = await run.openKeeper({ budget: 4 * MIB, segmentBytes: 256 * 1024 });
        const calls = { reserve: keeper.reserve, raise: (/** @type {string} */ name)=>keeper
            .raise(name), raiseLater: ()=>{}, drop: (/** @type {string} */ name)=>{
            keeper.drop(name);
        } };
        assert.equal(run.reader(calls).put('a', bodyOf(100_000, round)), true);
        assert.ok(other.pages.free() < before, 'its index and a segment taken');
        keeper.close();
        assert.equal(other.pages.free(), before, `round ${round}: every page back`);
        assert.throws(()=>other.reader(calls), /no keeper is open/);
    }
    await run.openKeeper({ budget: 4 * MIB, segmentBytes: 256 * 1024 });
    run.close();
    assert.equal(other.pages.free(), before, 'and at the object\'s close');
    other.close();
});

/** A keeper's calls for a reader of it. @param {any} keeper */
const callsOf = keeper=>({ reserve: keeper.reserve,
    raise: (/** @type {string} */ name)=>keeper.raise(name), raiseLater: ()=>{},
    drop: (/** @type {string} */ name)=>{
        keeper.drop(name);
    } });

test('a keeper\'s close gives its pages back before its root: an open in the middle of it is'
    + ' refused, and a second close after a new keeper opened touches neither', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    const other = openMemory(run.memory);
    const shape = { budget: 4 * MIB, segmentBytes: 256 * 1024 };
    const before = other.pages.free();
    const first = await run.openKeeper(shape);
    assert.equal(run.reader(callsOf(first)).put('a', bodyOf(100_000, 1)), true);
    // In the middle of its end, another thread opens a keeper.
    const retake = run.pages.retake;
    /** @type {Promise<unknown> | null} */
    let racing = null;
    run.pages.retake = (page, mark)=>{
        racing ??= other.openKeeper(shape);
        return retake(page, mark);
    };
    first.close();
    run.pages.retake = retake;
    await assert.rejects(/** @type {any} */ (racing), /open already/);
    assert.equal(other.pages.free(), before, 'every page back');
    const second = await other.openKeeper(shape);
    assert.equal(other.reader(callsOf(second)).put('b', bodyOf(100_000, 2)), true);
    const kept = other.pages.free();
    first.close();
    assert.equal(other.pages.free(), kept, 'the new keeper\'s pages untouched');
    assert.equal(run.reader(callsOf(second)).with('b', body=>body.length), 100_000);
    second.close();
    assert.equal(other.pages.free(), before);
    other.close();
    run.close();
});

for (const closes of [true, false])
{
    test(`a keeper whose thread is ${closes ? 'fenced as it closes it' : 'said gone without'
        + ' closing it'}: its gone gives its pages back and frees its root`, async()=>{
        const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
        const x = openMemory(run.memory);
        const before = run.pages.free();
        const keeper = await x.openKeeper({ budget: 4 * MIB, segmentBytes: 256 * 1024 });
        assert.equal(x.reader(callsOf(keeper)).put('a', bodyOf(100_000, 1)), true);
        const kept = run.pages.free();
        if (closes)
        {
            run.identities.fence(x.identity.id);
            keeper.close();
            assert.equal(run.pages.free(), kept, 'a fenced close changes no page');
            assert.notEqual(Atomics.load(new Int32Array(run.memory.buffer, 0, 16), 6), 0,
                'its root still set');
        }
        run.identities.gone(x.identity.id);
        assert.equal(run.pages.free(), before, 'every page back by its gone');
        const next = await run.openKeeper({ budget: 4 * MIB, segmentBytes: 256 * 1024 });
        next.close();
        assert.equal(run.pages.free(), before);
        run.close();
    });
}

test('a close that throws keeps on its error the count of repairs it dropped', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const here = openMemory(run.memory);
    const { a } = createLinkMemory();
    here.link(a).close = ()=>{
        throw new Error('a step that fails');
    };
    /** @type {any} */
    let thrown;
    try
    {
        here.close();
    }
    catch (e){
        thrown = e;
    }
    assert.ok(thrown instanceof AggregateError);
    assert.equal(/** @type {any} */ (thrown).dropped, 0);
    run.close();
});
