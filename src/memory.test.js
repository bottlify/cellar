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
import { execFileSync } from 'node:child_process';
import { test } from './test.fixture.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { RunBroken, createMemory, openMemory } from './memory.js';
import { createRingMemory, openRing, ringBytes } from './ring.js';
import { createJournalMemory, journalBytes, openJournal } from './journal.js';
import { bodyOf } from './cache.fixture.js';
import { openKeeper } from './keeper.js';
import { openPages } from './pages.js';
import { createReader } from './reader.js';
import { memoryDisk } from './disk.fixture.js';
import { createLinkMemory, linkBytes, openLink } from './link.js';
import { Fenced, GONE_BOUND_MS, LockHeld } from './identity.js';
import { WrongLayout, isBufferOf } from './bytes.js';
import { NoRoom } from './reader.js';

const MIB = 1 << 20;
const GIB = 2 ** 30;

test('a limit out of hot <= limit <= hot + min(2 * hot, half the disk\'s room) is switched to the'
    + ' nearest allowed and said on the console', async()=>{
    const said = /** @type {string[]} */ ([]);
    const error = console.error;
    console.error = (/** @type {string} */ text)=>{
        said.push(text);
    };
    try
    {
        const cases = [
            [{ memory: { hot: 8 * MIB, limit: 4 * MIB } }, 8 * MIB, /the least allowed/],
            [{ memory: { hot: 8 * MIB, limit: 25 * MIB } }, 24 * MIB, /the most allowed/],
            [{ memory: { hot: 8 * MIB, limit: 20 * MIB }, diskRoom: 4 * MIB }, 10 * MIB,
                /half the disk's room of 0\.00 GiB\): switched to 0\.01 GiB, the most allowed/],
            [{ memory: { hot: 8 * MIB, limit: 20 * MIB }, diskRoom: 64 * MIB }, 20 * MIB, null],
            // No disk's room known, no page file: the limit not given is the RAM, not a
            // promise of pages nothing holds.
            [{ memory: { hot: 8 * MIB } }, 8 * MIB, null],
            [{ memory: { hot: 8 * MIB }, diskRoom: 64 * MIB }, 24 * MIB, null],
            // The other half of the disk is the files' a program writes and the cache's.
            [{ memory: { hot: 8 * MIB }, diskRoom: 32 * MIB }, 24 * MIB, null],
            [{ memory: { hot: 8 * MIB }, diskRoom: 20 * MIB }, 18 * MIB, null],
            [{ memory: { hot: 8 * MIB }, diskRoom: 4 * MIB }, 10 * MIB, null],
            // Whole pages, and never less than the RAM, however little the disk has.
            [{ memory: { hot: 8 * MIB }, diskRoom: 3 * 65536 }, 8 * MIB + 65536, null],
            [{ memory: { hot: 8 * MIB }, diskRoom: 65536 }, 8 * MIB, null],
            [{ memory: { hot: 8 * MIB }, diskRoom: 0 }, 8 * MIB, null],
        ];
        for (const [options, limit, message] of /** @type {any[]} */ (cases))
        {
            said.length = 0;
            const run = await createMemory(options);
            assert.equal(run.limit, limit);
            assert.equal(run.figures().commit.limit, limit);
            if (message === null)
            {
                assert.equal(said.length, 0);
            }
            else
            {
                assert.equal(said.length, 1);
                assert.match(said[0], message);
            }
            run.close();
        }
    }
    finally
    {
        console.error = error;
    }
});

test('hot RAM past 16 GiB, and hot and a reserve past it together, are no longer refused by'
    + ' Cellar: asked of the engine, made where it makes them, else refused in its own words',
async()=>{
    for (const memory of [{ hot: 17 * GIB, limit: 17 * GIB }, { hot: 8 * GIB, limit: 8 * GIB,
        reserve: 9 * GIB }])
    {
        const addresses = memory.hot + (memory.reserve ?? 0);
        let engine = /** @type {any} */ (null);
        try
        {
            new WebAssembly.Memory(/** @type {any} */ ({ address: 'i64', initial: 1n,
                maximum: BigInt(addresses / 65536), shared: true }));
        }
        catch (e){
            engine = e;
        }
        let thrown = /** @type {any} */ (null);
        try
        {
            const run = await createMemory({ memory, threads: 4 });
            assert.deepEqual([run.hot, run.reserve, run.address], [memory.hot,
                memory.reserve ?? 0, 'i64']);
            run.close();
        }
        catch (e){
            thrown = e;
        }
        if (engine === null)
        {
            assert.equal(thrown, null, `${addresses} bytes the engine makes: made`);
            continue;
        }
        assert.ok(thrown instanceof RangeError, `${addresses} bytes: refused`);
        assert.match(thrown.message, new RegExp(`this engine made no shared memory64 of \\d+`
            + ` bytes, ${addresses} at most`));
        assert.equal(/** @type {any} */ (thrown.cause)?.message, engine.message,
            'in the engine\'s own words');
    }
});

test('sizes out of their rules are refused at once, naming the rule and the numbers', async()=>{
    await assert.rejects(createMemory({ memory: { hot: 2 * 2 ** 40, reserve: GIB } }),
        /hot RAM of 2048.00 GiB and a reserve of 1.00 GiB: past the 2048.00 GiB of addresses a/);
    await assert.rejects(createMemory({ memory: { hot: 3 * 2 ** 40 } }),
        /past the 2048.00 GiB of addresses a place word of Cellar's names \(4294967296 grains/);
    await assert.rejects(createMemory({ memory: { hot: 8 * MIB, limit: NaN } }),
        /a limit of NaN bytes/);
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
        assert.throws(()=>openMemory(run.memory), e=>e instanceof WrongLayout
            && /layout 0, 32-bit, and this Cellar reads layout 7/.test(e.message));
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

test('a place reaching is charged the pages its writes reach, not its length: cork\'s tables'
    + ' over a 16 GiB space, 29 MiB long, cost what they were reached to', async()=>{
    const tables = 29 * MIB;
    const run = await createMemory({ memory: { hot: 64 * MIB, reserve: 32 * MIB }, threads: 4 });
    assert.equal(run.reserve, 32 * MIB);
    const free = ()=>run.figures().pages.free;
    const before = free();
    const at = run.place(tables, { reaching: true });
    assert.ok(at >= run.hot, 'in the room past the RAM');
    assert.equal(free(), before, 'nothing charged by its place');
    const bytes = new Uint8Array(run.memory.buffer);
    assert.equal(bytes.length >= at + tables, true, 'the memory reaches the whole of it');
    assert.equal(bytes[at + tables - 1], 0, 'zeros where nothing was reached');
    // A guest's few mapped regions: its flags' bytes for them, the last page's too.
    run.reach(at, 0, 100);
    run.reach(at, 3 * 65536 + 10, 5 * 65536 + 1);
    run.reach(at, tables - 4, tables);
    run.reach(at, 1, 2);
    const reached = 1 + 3 + 1;
    assert.equal(free(), before - reached, 'a page of the RAM for each page reached, once');
    assert.deepEqual([run.figures().places.runBytes, run.figures().places.reservedBytes],
        [reached * 65536, tables], 'the report says both');
    // Reached on another thread: the same pages, charged once.
    const other = openMemory(run.memory);
    other.reach(at, 0, 6 * 65536);
    assert.equal(free(), before - reached - 2, 'pages 1 and 2 of it charged by the other');
    // The other read a page unreached as this thread reached it: its charge goes back.
    const seen = other.pages.charged;
    other.pages.charged = ()=>false;
    other.reach(at, 0, 65536);
    other.pages.charged = seen;
    assert.equal(free(), before - reached - 2, 'a page reached by two at once charged once');
    bytes.fill(5, at, at + 6 * 65536);
    run.give(at);
    assert.equal(free(), before, 'its charge given back with it');
    assert.equal(run.figures().places.reservedBytes, 0);
    const again = run.place(tables, { reaching: true });
    assert.equal(again, at, 'its room placed again');
    assert.equal(new Uint8Array(run.memory.buffer).subarray(at, at + 6 * 65536).some(b=>b !== 0),
        false, 'the pages reached before are zeros');
    // The plain place of the same table: charged whole.
    const plain = run.place(tables);
    assert.equal(free(), before - tables / 65536);
    run.give(plain);
    other.close();
    run.close();
});

test('a place reaching and its reach refused out of their rules: no reserve, no such range,'
    + ' bytes outside it, no page of the RAM left to charge', async()=>{
    await assert.rejects(createMemory({ memory: { hot: 8 * GIB, reserve: 2 * 2 ** 40 } }),
        /past the 2048.00 GiB of addresses a place word of Cellar's names/);
    await assert.rejects(createMemory({ memory: { hot: 8 * MIB, reserve: 0.5 } }),
        /a reserve's bytes/);
    const none = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    assert.equal(none.reserve, 0);
    assert.throws(()=>none.place(65536, { reaching: true }), /no room for 65536 bytes reserved/);
    assert.throws(()=>none.place(65536, { reaching: /** @type {any} */ (1) }), /reaching of 1: a boolean/);
    none.close();
    const run = await createMemory({ memory: { hot: 8 * MIB, reserve: 1000 }, threads: 4 });
    assert.equal(run.reserve, 65536, 'rounded up to a page');
    const small = run.place(64, { reaching: true });
    assert.ok(small >= run.hot, 'a small one reaching is a page of the room');
    assert.throws(()=>run.place(64, { reaching: true }), /no room/);
    assert.throws(()=>run.reach(small, 0, 65537), /bytes 0 to 65537 of a range of 65536/);
    assert.throws(()=>run.reach(small, 5, 5), /bytes 5 to 5/);
    const plain = run.place(MIB);
    assert.throws(()=>run.reach(plain, 0, 1), /no range placed reaching at/);
    assert.throws(()=>run.reach(small + 65536, 0, 1), /no range placed reaching at/);
    // Every page of the RAM taken: the reach is refused, nothing charged.
    const taken = [];
    for (let page = run.pages.take(); page !== null; page = run.pages.take())
    {
        taken.push(page.page);
    }
    assert.throws(()=>run.reach(small, 0, 1),
        /no room to reach byte 0 of the range at .*; no space of frames holds a page to give/);
    assert.equal(run.figures().places.runBytes, MIB, 'the plain run alone');
    run.pages.give(taken.pop() ?? 0);
    run.reach(small, 0, 1);
    for (const page of taken)
    {
        run.pages.give(page);
    }
    run.give(small);
    run.give(plain);
    run.close();
    await assert.rejects(createMemory({ memory: { hot: 3 * GIB, reserve: 2 * GIB } })
        .then(big=>{
            const address = big.address;
            big.close();
            throw new Error(address);
        }), /^Error: i64$/, 'addresses past 4 GiB: a memory64');
});

test('a thread said gone gives back its places reaching and their charges', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB, reserve: 4 * MIB }, threads: 4 });
    const free = ()=>run.figures().pages.free;
    const before = free();
    const gone = openMemory(run.memory);
    const at = gone.place(2 * MIB, { reaching: true });
    gone.reach(at, 0, 3 * 65536);
    assert.equal(free(), before - 3);
    run.identities.gone(gone.identity.id);
    assert.equal(free(), before, 'every charge given back');
    assert.equal(run.place(2 * MIB, { reaching: true }), at, 'and its room');
    run.close();
});

test('a reach stopped at any step on a thread then said gone: each page charged once or not at'
    + ' all, and no page of the RAM held for one not charged, however often', async()=>{
    const names = /** @type {const} */ (['load', 'store', 'or', 'and', 'compareExchange',
        'exchange', 'add', 'sub']);
    /** @type {Record<string, Function>} */
    const real = Object.fromEntries(names.map(name=>[name, /** @type {any} */ (Atomics)[name]]));
    const stop = new Error('stopped');
    const run = await createMemory({ memory: { hot: 16 * MIB, reserve: MIB }, threads: 8 });
    const free = ()=>run.figures().pages.free;
    const before = free();
    const at = run.place(MIB, { reaching: true });
    let steps;
    for (let last = 1; ; last++)
    {
        const thread = openMemory(run.memory);
        let step = 0;
        for (const name of names)
        {
            /** @type {any} */ (Atomics)[name] = (/** @type {any[]} */ ...args)=>{
                if (isBufferOf(run.memory, args[0].buffer) && ++step === last)
                {
                    throw stop;
                }
                return real[name](...args);
            };
        }
        let done = false;
        try
        {
            thread.reach(at, 0, 1);
            done = true;
        }
        catch (e){
            assert.equal(e, stop);
        }
        finally
        {
            Object.assign(Atomics, real);
        }
        run.identities.gone(thread.identity.id);
        const charged = run.figures().places.runBytes / 65536;
        assert.equal(free(), before - charged, `stopped at step ${last}: a page held for each`
            + ' page charged');
        if (done)
        {
            steps = last;
            break;
        }
    }
    assert.ok(steps > 3, `stopped at each of ${steps} steps`);
    run.reach(at, 0, 1);
    assert.equal(free(), before - 1, 'charged once, however many stopped on it');
    run.give(at);
    assert.equal(free(), before);
    run.close();
});

test('a reach that finds the RAM full as another thread charges the same page with its last'
    + ' free page is not refused: the page is charged, once', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, reserve: MIB }, threads: 4 });
    const other = openMemory(run.memory);
    const at = run.place(MIB, { reaching: true });
    const taken = [];
    while (run.pages.free() > 1)
    {
        taken.push(/** @type {{ page: number }} */ (run.pages.take()).page);
    }
    // The other looked, found the page not charged yet, and asks for a page as this
    // thread charges it with the last one.
    const take = other.pages.take;
    other.pages.take = ()=>{
        other.pages.take = take;
        run.reach(at, 0, 1);
        return take();
    };
    other.reach(at, 0, 1);
    assert.equal(run.figures().places.runBytes, 65536, 'charged once');
    assert.equal(run.pages.free(), 0);
    run.give(at);
    for (const page of taken)
    {
        run.pages.give(page);
    }
    other.close();
    run.close();
});

test('a keeper whose root lies past 2 GiB: its readers open, its close ends it, and the next'
    + ' opens', async()=>{
    const run = await createMemory({ memory: { hot: 3 * GIB }, threads: 4 });
    // The pages below 2 GiB taken: the keeper's arena takes its root above them.
    const below = run.pages.takeRun(2 * GIB / 65536 - run.pages.first);
    assert.ok(below !== null);
    for (let round = 0; round < 2; round++)
    {
        const keeper = await run.openKeeper({ budget: 4 * MIB, segmentBytes: 256 * 1024 });
        assert.ok(keeper.shared.root >= 2 * GIB, `round ${round}: a root past 2 GiB`);
        const calls = { ownThread: true, reserve: keeper.reserve, raise: (/** @type {string} */ name)=>keeper
            .raise(name), raiseLater: ()=>{}, drop: (/** @type {string} */ name)=>{
            keeper.drop(name);
        } };
        const reader = run.reader(calls);
        assert.equal(reader.put('a', bodyOf(100, round)), true);
        assert.equal(reader.with('a', body=>body.length), 100);
        reader.close();
        keeper.close();
    }
    for (let page = below.page; page < below.page + 2 * GIB / 65536 - run.pages.first; page++)
    {
        run.pages.give(page);
    }
    run.close();
});

test('the keeper and its readers through the object; one report adds up the pages', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB, limit: 32 * MIB }, threads: 4 });
    const keeper = await run.openKeeper({ budget: 4 * MIB, segmentBytes: 256 * 1024 });
    const calls = { ownThread: true, reserve: keeper.reserve, raise: (/** @type {string} */ name)=>keeper.raise(name),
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
        /** @param {any} message @param {any[]} transfer */
        postMessage(message, transfer){
            structuredClone(message, { transfer });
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

for (const fails of ['a gone that throws', 'a lock held by a live thread'])
{
    test(`a worker whose end meets ${fails} stops before its link's range is given back, the`
        + ' failure said on the console and not thrown by its exit event; its next end resumes'
        + ' and finishes', async()=>{
        const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
        const before = run.figures();
        /** @type {Map<string, Function>} */
        const listeners = new Map();
        const worker = { postMessage: ()=>undefined, terminate: ()=>undefined,
            on: (/** @type {string} */ name, /** @type {Function} */ take)=>listeners.set(name,
                take),
            off: (/** @type {string} */ name)=>listeners.delete(name) };
        const attaching = run.attach(worker, { timeoutMs: 5000 });
        const gone = run.identities.gone;
        // The places' lock, word 7 of the head, held by a live thread: the repair's
        // LockHeld past the bound.
        const lock = new Int32Array(run.memory.buffer, 0, 8);
        const holder = openMemory(run.memory);
        if (fails === 'a gone that throws')
        {
            run.identities.gone = ()=>{
                throw new Error('a gone that failed');
            };
        }
        else
        {
            Atomics.store(lock, 7, holder.identity.id);
        }
        const said = /** @type {unknown[]} */ ([]);
        const error = console.error;
        console.error = (/** @type {unknown} */ e)=>said.push(e);
        try
        {
            /** @type {Function} */ (listeners.get('exit'))(1);
        }
        finally
        {
            console.error = error;
            run.identities.gone = gone;
            Atomics.store(lock, 7, 0);
        }
        await assert.rejects(attaching, /ended before it joined/);
        assert.equal(said.length, 1);
        assert.match(String(/** @type {any} */ (said[0]).message), new RegExp('a worker\'s end'
            + ` \\(exit code 1\\) stopped at its repair.*${fails === 'a gone that throws'
                ? 'a gone that failed' : 'LockHeld|the lock is held'}`));
        const stopped = run.figures();
        assert.equal(stopped.places.runs, before.places.runs + 1, 'its link\'s range kept');
        assert.equal(stopped.workers, 1, 'its end left to resume');
        await run.end(worker);
        const after = run.figures();
        assert.equal(after.places.runs, before.places.runs, 'its link\'s range back');
        assert.equal(after.workers, 0);
        await assert.rejects(run.end(worker), /not attached here/, 'its end done once');
        holder.close();
        run.close();
    });
}

test('a place answers zeros: a small range and a run given back with bytes in them, placed again',
    async()=>{
        const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
        for (const bytes of [3000, 600_000])
        {
            const at = run.place(bytes);
            new Uint8Array(run.memory.buffer, at, bytes).fill(0xa5);
            run.give(at);
            const again = run.place(bytes);
            assert.equal(again, at, 'the same range placed again');
            assert.ok(new Uint8Array(run.memory.buffer, again, bytes).every(byte=>byte === 0),
                `${bytes} bytes of zeros`);
            run.give(again);
        }
        run.close();
    });

test('a thread that closed the object places, gives, links, attaches and opens a keeper no more',
    async()=>{
        const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
        const at = run.place(4096);
        run.close();
        assert.throws(()=>run.place(4096), /this thread closed it/);
        assert.throws(()=>run.give(at), /this thread closed it/);
        assert.throws(()=>run.link(createLinkMemory().a), /this thread closed it/);
        await assert.rejects(run.attach(/** @type {any} */ ({})), /this thread closed it/);
        await assert.rejects(run.openKeeper(), /this thread closed it/);
    });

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

test('a close stopped at what it opened that did not close closes the rest of it, gives back'
    + ' nothing and parts not; the next close retries that one, then finishes and answers the'
    + ' repairs it dropped', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const here = openMemory(run.memory);
    const free = run.figures().pages.free;
    await here.openKeeper();
    here.place(600_000);
    // A primitive opened by hand and left open: its repair dropped as the thread parts.
    const shape = { records: 16, writers: 4, slotBytes: 64 };
    openJournal(createJournalMemory({ ...shape, memory: run.memory,
        at: here.place(journalBytes(shape)) }), { identity: here.identity });
    // A step that throws LockHeld once: the link opened through the object fails its close.
    const { a } = createLinkMemory();
    const link = here.link(a);
    const close = link.close;
    let fails = 1;
    link.close = ()=>{
        if (fails-- > 0)
        {
            throw new LockHeld('a link', 7, 1000);
        }
        close();
    };
    assert.throws(()=>here.close(), (/** @type {any} */ e)=>e.cause instanceof AggregateError
        && e.cause.errors.length === 1 && e.cause.errors[0] instanceof LockHeld
        && /a close stopped at closing what it opened, resumed by the next close: 1 of what it/
            .test(e.message));
    assert.ok(run.figures().pages.free < free, 'its run kept');
    assert.ok(here.identities.figures().repairs > 0, 'not parted');
    assert.equal(Atomics.load(new Int32Array(run.memory.buffer, 0, 16), 6), 0,
        'the keeper closed all the same, its root cleared');
    assert.equal(here.close(), 1, 'resumed: the journal\'s repair dropped as it parted');
    assert.equal(link.closed(), true);
    assert.equal(here.close(), 0, 'a close again answers 0 and tries no step again');
    assert.equal(run.figures().pages.free, free, 'its runs and its keeper\'s pages given back');
    const next = await run.openKeeper();
    assert.equal(typeof next.figures().reserved, 'number', 'the keeper\'s root cleared');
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
        const calls = { ownThread: true, reserve: keeper.reserve, raise: (/** @type {string} */ name)=>keeper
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
const callsOf = keeper=>({ ownThread: true, reserve: keeper.reserve,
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

test('a keeper\'s opener said gone in the middle of its close: the gone ends it, a new keeper'
    + ' takes pages of its own mark, and the old close touches none of them', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    const x = openMemory(run.memory);
    const shape = { budget: 4 * MIB, segmentBytes: 256 * 1024 };
    const before = run.pages.free();
    const keeper = await x.openKeeper(shape);
    assert.equal(x.reader(callsOf(keeper)).put('a', bodyOf(100_000, 1)), true);
    const retake = x.pages.retake;
    let said = false;
    x.pages.retake = (page, mark)=>{
        if (!said)
        {
            said = true;
            run.identities.gone(x.identity.id);
        }
        return retake(page, mark);
    };
    keeper.close();
    x.pages.retake = retake;
    assert.equal(run.pages.free(), before, 'every page back by the gone');
    const next = await run.openKeeper(shape);
    assert.equal(run.reader(callsOf(next)).put('b', bodyOf(100_000, 2)), true);
    const kept = run.pages.free();
    keeper.close();
    assert.equal(run.pages.free(), kept, 'the old close touches no page of the new keeper');
    next.close();
    assert.equal(run.pages.free(), before);
    run.close();
});

test('a thread that dies in the middle of ending its keeper: its gone takes the end over and'
    + ' finishes it', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    const x = openMemory(run.memory);
    const shape = { budget: 4 * MIB, segmentBytes: 256 * 1024 };
    const before = run.pages.free();
    const keeper = await x.openKeeper(shape);
    assert.equal(x.reader(callsOf(keeper)).put('a', bodyOf(100_000, 1)), true);
    // The thread stops at its first page given back: as a terminated one would.
    const retake = x.pages.retake;
    x.pages.retake = ()=>{
        throw new Error('terminated');
    };
    assert.throws(()=>keeper.close(), /terminated/);
    x.pages.retake = retake;
    assert.ok(run.pages.free() < before, 'its pages still held');
    run.identities.gone(x.identity.id);
    assert.equal(run.pages.free(), before, 'every page back by its gone');
    const next = await run.openKeeper(shape);
    next.close();
    assert.equal(run.pages.free(), before);
    run.close();
});

test('a keeper\'s claim and its opener, mark and ender are made under the places\' lock: a'
    + ' thread stopped inside it is waited out by its gone, then its half claim ended', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    const x = openMemory(run.memory);
    const head = new Int32Array(run.memory.buffer, 0, 16);
    const before = run.pages.free();
    // x stopped inside its claim: the lock and the root its, the rest not written.
    head[7] = x.identity.id;
    head[6] = -x.identity.id;
    const started = performance.now();
    run.identities.gone(x.identity.id);
    const waited = performance.now() - started;
    assert.ok(waited >= GONE_BOUND_MS, `the holder waited out first: ${waited.toFixed(0)} ms`);
    assert.equal(head[7], 0, 'its lock broken');
    assert.equal(head[6], 0, 'its half claim ended');
    const keeper = await run.openKeeper({ budget: 4 * MIB, segmentBytes: 256 * 1024 });
    keeper.close();
    assert.equal(run.pages.free(), before);
    run.close();
});

test('every keeper\'s mark is a mark of its own past the runs\', the count of openings past an'
    + ' int32 included', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    const head = new Int32Array(run.memory.buffer, 0, 16);
    const before = run.pages.free();
    const marks = new Set();
    head[13] = 2 ** 31 - 2;
    for (let k = 0; k < 4; k++)
    {
        const keeper = await run.openKeeper({ budget: 4 * MIB, segmentBytes: 256 * 1024 });
        const mark = head[11];
        assert.ok(Number.isInteger(mark) && mark <= -258 && mark >= -(2 ** 31), `${mark}`);
        marks.add(mark);
        keeper.close();
        assert.equal(run.pages.free(), before);
    }
    assert.equal(marks.size, 4);
    run.close();
});

test('a limit or a disk\'s room of no number is refused by name', async()=>{
    for (const limit of [null, '20', 2n ** 30n, Infinity, Symbol('x')])
    {
        await assert.rejects(createMemory({ memory: { hot: 8 * MIB, limit: /** @type {any} */
            (limit) } }), /a limit of .* bytes: a finite number/);
    }
    for (const diskRoom of [NaN, '1', -1, null])
    {
        const options = { memory: { hot: 8 * MIB }, diskRoom: /** @type {any} */ (diskRoom) };
        await assert.rejects(createMemory(options),
            /a disk's room of .* bytes: a number of 0 or more/);
    }
});

test('a keeper whose open fails on the memory gives back every page it took, and the next opens',
    async()=>{
        const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
        const free = run.pages.free();
        const disk = { ...memoryDisk(), open: async()=>{
            throw new Error('the disk does not open');
        } };
        for (let attempt = 0; attempt < 3; attempt++)
        {
            await assert.rejects(run.openKeeper({ disk }), /the disk does not open/);
            assert.equal(run.pages.free(), free, `attempt ${attempt}: every page back`);
        }
        const keeper = await run.openKeeper({ disk: memoryDisk() });
        keeper.close();
        assert.equal(run.pages.free(), free);
        run.close();
    });

test('a run\'s keeper has the packs a bound of their own on a large disk, all the frames were'
    + ' promised left out of it; a host\'s own bound is kept', async()=>{
    for (const [said, most] of /** @type {[{ diskBytes?: number }, number][]} */ ([
        [{}, 80 * MIB - 8 * MIB], [{ diskBytes: 8 * MIB }, 8 * MIB]]))
    {
        const run = await createMemory({ memory: { hot: 8 * MIB, limit: 16 * MIB },
            diskRoom: 100 * MIB });
        const keeper = await run.openKeeper({ budget: 4 * MIB, segmentBytes: 256 * 1024,
            disk: memoryDisk(), ...said });
        await keeper.openPageFile({ diskRoom: 100 * MIB });
        assert.equal(keeper.figures().diskMostBytes, most);
        run.close();
    }
});

test('a link closed while its serve sleeps lets go of its range at the close: the range placed'
    + ' again for a link of the same thread is that link\'s alone, and the old serve ends',
async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const at = run.place(linkBytes());
    const ends = createLinkMemory({ memory: run.memory, at });
    /** @type {(value: string) => void} */
    let settleOld = ()=>{};
    const old = run.link(ends.a, { t: { m: ()=>'old', slow: ()=>new Promise(resolve=>{
        settleOld = resolve;
    }) } });
    const oldOther = openLink(ends.b);
    // A handler of the old side still running: its answer comes after the range is another's.
    oldOther.call('t', 'slow', []).catch(()=>{});
    const serving = old.serve().then(()=>'ended', e=>e);
    await new Promise(resolve=>setTimeout(resolve, 5));
    old.close();
    run.give(at);
    const again = run.place(linkBytes());
    assert.equal(again, at, 'the same range');
    const ends2 = createLinkMemory({ memory: run.memory, at: again });
    const fresh = run.link(ends2.a, { t: { m: ()=>'new', slow: ()=>'new' } });
    const other = openLink(ends2.b);
    // Calls in the new link's ring before the old serve's next turn, the first of the old
    // call's number.
    const asked = [other.call('t', 'slow', [], 2000), other.call('t', 'm', [], 2000)];
    settleOld('old');
    assert.equal(await Promise.race([serving, new Promise(resolve=>setTimeout(()=>resolve(
        'still serving'), 1000))]), 'ended', 'the old serve ended');
    assert.equal(fresh.closed(), false, 'the new link left open');
    const freshServing = fresh.serve();
    assert.deepEqual(await Promise.all(asked), ['new', 'new'], 'answered by its own side');
    fresh.close();
    other.close();
    oldOther.close();
    await freshServing;
    run.close();
});

test('a close whose worker\'s end meets a lock held stops before it gives back any range, says'
    + ' so, and the next close resumes the end and finishes', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const holder = openMemory(run.memory);
    const before = holder.figures();
    const worker = { postMessage: ()=>undefined, terminate: ()=>undefined, on: ()=>undefined,
        off: ()=>undefined };
    const attaching = run.attach(worker, { timeoutMs: 5000 }).catch(e=>e);
    const at = run.place(4096);
    // The places' lock, word 7 of the head, held by a live thread.
    const lock = new Int32Array(run.memory.buffer, 0, 8);
    Atomics.store(lock, 7, holder.identity.id);
    assert.throws(()=>run.close(), (/** @type {any} */ e)=>e.cause instanceof AggregateError
        && /a close stopped at ending its workers, resumed by the next close: 1 worker's end not/
            .test(e.message) && /stopped at its repair/.test(e.message));
    Atomics.store(lock, 7, 0);
    const stopped = holder.figures();
    assert.equal(stopped.places.runs, before.places.runs + 1, 'the link\'s range kept');
    assert.equal(stopped.places.small.used, before.places.small.used + 4096,
        'and the thread\'s own range');
    assert.equal(stopped.identities.live, before.identities.live, 'the thread not parted');
    assert.throws(()=>run.place(4096), /this thread closed it/, 'closed meanwhile');
    assert.equal(run.close(), 0, 'resumed and finished');
    const after = holder.figures();
    assert.deepEqual([after.places.runs, after.places.small.used, after.identities.live],
        [before.places.runs, before.places.small.used, before.identities.live - 1],
        'every range back, the thread parted');
    assert.match(String(await attaching), /ended before it joined/);
    assert.equal(run.close(), 0, 'a close done is done');
    assert.throws(()=>run.give(at), /this thread closed it/);
    holder.close();
});

test('run links place long records automatically only in their own memory', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const shape = { capacity: 4096 };
    const ends = createLinkMemory({ ...shape, memory: run.memory,
        at: run.place(linkBytes(shape)) });
    const a = run.link(ends.a);
    let received = '';
    const b = run.link(ends.b, { t: { text: (/** @type {string} */ value)=>{
        received = value;
    } } });
    const value = 'y'.repeat(10000);
    assert.doesNotThrow(()=>a.tell('t', 'text', [value]));
    assert.equal(a.figures().placed, 1);
    b.pump();
    assert.equal(received, value);
    const foreign = run.link(createLinkMemory(shape).a);
    assert.throws(()=>foreign.tell('t', 'text', [value]), /longer than/);
    assert.equal(run.close(), 0);
});

test('a memory closes both ends of a link with unread arena records in one close', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const shape = { capacity: 4096, gather: 8192 };
    const ends = createLinkMemory({ ...shape, memory: run.memory,
        at: run.place(linkBytes(shape)) });
    const a = run.link(ends.a, {}, { arena: run.arena });
    const b = run.link(ends.b, {}, { arena: run.arena });
    a.tell('t', 'm', ['x'.repeat(10000)]);
    b.tell('t', 'm', ['y'.repeat(10000)]);
    assert.equal(a.figures().placed, 1);
    assert.equal(b.figures().placed, 1);
    const pending = a.whenReleased();
    assert.equal(run.close(), 0);
    assert.equal(a.whenReleased(), null);
    assert.equal(b.whenReleased(), null);
    await pending;
});

test('a memory holds its link until an external reader drains the final record', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const shape = { capacity: 4096, gather: 8192 };
    const ends = createLinkMemory({ ...shape, memory: run.memory,
        at: run.place(linkBytes(shape)) });
    const a = run.link(ends.a, {}, { arena: run.arena });
    let got = '';
    const b = openLink(ends.b, { t: { m: (/** @type {string} */ value)=>{
        got = value;
    } } });
    const text = 'x'.repeat(10000);
    a.tell('t', 'm', [text]);
    assert.throws(()=>run.close(), /still closing/);
    b.pump();
    assert.equal(got, text);
    assert.equal(run.close(), 0);
    assert.equal(a.whenReleased(), null);
});

test('a close made inside a handler of a link this thread opened stops before it gives back any'
    + ' range, and the close after that link\'s pump has left finishes', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const holder = openMemory(run.memory);
    const before = holder.figures();
    const at = run.place(linkBytes());
    const ends = createLinkMemory({ memory: run.memory, at });
    /** @type {unknown} */
    let thrown = null;
    const side = run.link(ends.a, { t: { m: ()=>{
        try
        {
            run.close();
        }
        catch (e){
            thrown = e;
        }
        return 1;
    } } });
    const other = openLink(ends.b);
    other.call('t', 'm', []).catch(()=>{});
    side.pump();
    assert.match(String(/** @type {any} */ (thrown)?.message),
        /a close stopped at closing what it opened, resumed by the next close: 1 still closing/);
    assert.equal(holder.figures().places.runs, before.places.runs + 1, 'its range held');
    assert.equal(side.whenReleased(), null, 'released as its pump left');
    assert.equal(run.close(), 0, 'finished');
    assert.equal(holder.figures().places.runs, before.places.runs, 'its range back');
    other.close();
    holder.close();
});

test('a thread fenced inside the places\' lock, broken free of it and the lock taken by another,'
    + ' lets go of nobody\'s lock', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const other = run.identities.join();
    const lock = new Int32Array(run.memory.buffer, 0, 8);
    const at = run.place(32 * 65536);
    // Its give of a run, inside the lock at the account's give: said gone, its lock broken
    // and taken by another meanwhile, as another thread's repair and take would.
    const give = run.pages.give;
    run.pages.give = (/** @type {number} */ page)=>{
        assert.equal(Atomics.load(lock, 7), run.identity.id, 'inside the places\' lock');
        run.identities.fence(run.identity.id);
        Atomics.store(lock, 7, other.id);
        return give(page);
    };
    assert.throws(()=>run.give(at), Fenced);
    assert.equal(Atomics.load(lock, 7), other.id, 'the other\'s lock still its own');
});

test('a close stopped at a step resumes there: nothing after it given back and the thread not'
    + ' parted until the next close gives back every range it holds', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const holder = openMemory(run.memory);
    const here = openMemory(run.memory);
    const before = holder.figures();
    here.place(128 * 1024);
    const placed = holder.figures();
    // The places' lock, word 7 of the head, held by a live thread: the ranges' give
    // back is LockHeld past the bound.
    const lock = new Int32Array(run.memory.buffer, 0, 8);
    Atomics.store(lock, 7, holder.identity.id);
    try
    {
        assert.throws(()=>here.close(), (/** @type {any} */ e)=>e.cause instanceof LockHeld
            && /a close stopped at giving back its ranges, resumed by the next close/
                .test(e.message));
    }
    finally
    {
        Atomics.store(lock, 7, 0);
    }
    const stopped = holder.figures();
    assert.deepEqual(stopped.places, placed.places, 'its range kept');
    assert.equal(stopped.identities.live, placed.identities.live, 'the thread not parted');
    assert.throws(()=>here.place(4096), /this thread closed it/, 'closed meanwhile');
    assert.equal(here.close(), 0, 'resumed and finished');
    const after = holder.figures();
    assert.deepEqual(after.places, before.places, 'every range back');
    assert.equal(after.identities.live, before.identities.live - 1, 'the thread parted');
    assert.equal(here.close(), 0, 'a close done is done');
    holder.close();
    run.close();
});

test('a worker\'s end stopped at giving back its link\'s range resumes there: its repair and its'
    + ' link\'s close not made again', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const holder = openMemory(run.memory);
    const before = holder.figures();
    const worker = { postMessage: ()=>undefined, terminate: ()=>undefined, on: ()=>undefined,
        off: ()=>undefined };
    const attaching = run.attach(worker, { timeoutMs: 5000 }).catch(e=>e);
    const lock = new Int32Array(run.memory.buffer, 0, 8);
    const gone = run.identities.gone;
    let repairs = 0;
    // The places' lock taken by a live thread once the repair is done: the give is LockHeld.
    run.identities.gone = id=>{
        const said = gone(id);
        if (repairs++ === 0)
        {
            Atomics.store(lock, 7, holder.identity.id);
        }
        return said;
    };
    try
    {
        await assert.rejects(run.end(worker), /stopped at giving back its link's range/);
    }
    finally
    {
        Atomics.store(lock, 7, 0);
    }
    assert.equal(holder.figures().places.runs, before.places.runs + 1, 'its link\'s range kept');
    await run.end(worker);
    run.identities.gone = gone;
    assert.equal(repairs, 1, 'repaired once');
    assert.equal(holder.figures().places.runs, before.places.runs, 'its link\'s range back');
    assert.match(String(await attaching), /ended before it joined/);
    holder.close();
    run.close();
});

test('a keeper whose close stopped at giving back its place resumes there: a close again ends it,'
    + ' and a keeper opens after', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    const holder = openMemory(run.memory);
    const shape = { budget: 4 * MIB, segmentBytes: 256 * 1024 };
    const before = run.pages.free();
    const keeper = await run.openKeeper(shape);
    assert.equal(run.reader(callsOf(keeper)).put('a', bodyOf(100_000, 1)), true);
    const lock = new Int32Array(run.memory.buffer, 0, 8);
    Atomics.store(lock, 7, holder.identity.id);
    try
    {
        assert.throws(()=>keeper.close(), (/** @type {any} */ e)=>e.cause instanceof LockHeld
            && /a keeper's close stopped at giving back its place/.test(e.message));
    }
    finally
    {
        Atomics.store(lock, 7, 0);
    }
    assert.ok(run.pages.free() < before, 'its pages still held');
    await assert.rejects(holder.openKeeper(shape), /open already/, 'its root still set');
    keeper.close();
    assert.equal(run.pages.free(), before, 'every page back');
    const next = await holder.openKeeper(shape);
    next.close();
    assert.equal(run.pages.free(), before);
    holder.close();
    run.close();
});

test('a keeper whose close stopped is resumed by the memory\'s close: its place given back, a'
    + ' keeper opens after', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    const holder = openMemory(run.memory);
    const here = openMemory(run.memory);
    const shape = { budget: 4 * MIB, segmentBytes: 256 * 1024 };
    const before = run.pages.free();
    const keeper = await here.openKeeper(shape);
    const lock = new Int32Array(run.memory.buffer, 0, 8);
    Atomics.store(lock, 7, holder.identity.id);
    try
    {
        assert.throws(()=>keeper.close(), /a keeper's close stopped/);
    }
    finally
    {
        Atomics.store(lock, 7, 0);
    }
    const close = keeper.close;
    let closes = 0;
    keeper.close = ()=>{
        closes++;
        return close();
    };
    assert.equal(here.close(), 0);
    assert.equal(closes, 1, 'the keeper\'s close resumed by the memory\'s');
    assert.equal(run.pages.free(), before, 'every page back');
    const next = await holder.openKeeper(shape);
    next.close();
    holder.close();
    run.close();
});

test('a reader or a link closed on its own leaves the memory: the memory\'s close closes it not'
    + ' again, and the memory holds it not', async()=>{
    const { Session } = await import('node:inspector/promises');
    const session = new Session();
    session.connect();
    const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
    const keeper = await run.openKeeper();
    let closes = 0;
    /** @type {WeakRef<object>[]} */
    const refs = [];
    /** @param {{ close: () => unknown }} one */
    const counted = one=>{
        const close = one.close;
        one.close = ()=>{
            closes++;
            return close();
        };
        refs.push(new WeakRef(one));
        return one;
    };
    for (let n = 0; n < 100; n++)
    {
        counted(run.reader(callsOf(keeper))).close();
    }
    for (let n = 0; n < 10; n++)
    {
        counted(run.link(createLinkMemory().a)).close();
    }
    // A link closed inside its own handler, released as its pump leaves.
    const ends = createLinkMemory();
    const other = openLink(ends.b);
    counted(run.link(ends.a, { t: { m: ()=>{
        /** @type {any} */ (refs.at(-1)).deref().close();
        return 1;
    } } }));
    other.call('t', 'm', []).catch(()=>{});
    /** @type {any} */ (refs.at(-1)).deref().pump();
    other.close();
    await new Promise(resolve=>setImmediate(resolve));
    await session.post('HeapProfiler.collectGarbage');
    assert.equal(refs.filter(ref=>ref.deref() !== undefined).length, 0,
        'no reader or link closed held by the memory');
    keeper.close();
    run.close();
    assert.equal(closes, 111, 'each closed once');
    session.disconnect();
});

test('a keeper whose open fails and whose claim\'s give back meets a lock held says both, and the'
    + ' memory\'s close finishes giving it back', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const holder = openMemory(run.memory);
    const here = openMemory(run.memory);
    const free = run.pages.free();
    const lock = new Int32Array(run.memory.buffer, 0, 8);
    // The places' lock taken by a live thread while the keeper opens, after its claim.
    const disk = { ...memoryDisk(), open: async()=>{
        Atomics.store(lock, 7, holder.identity.id);
        throw new Error('the disk does not open');
    } };
    try
    {
        await assert.rejects(here.openKeeper({ disk }), (/** @type {any} */ e)=>
            e instanceof AggregateError && /the disk does not open/.test(e.message)
            && /a keeper's close stopped at giving back its place/.test(e.message)
            && e.errors[1].cause instanceof LockHeld);
    }
    finally
    {
        Atomics.store(lock, 7, 0);
    }
    await assert.rejects(holder.openKeeper(), /open already/, 'its claim still held');
    assert.equal(here.close(), 0, 'the memory\'s close resumes its end');
    assert.equal(run.pages.free(), free);
    const keeper = await holder.openKeeper();
    keeper.close();
    holder.close();
    run.close();
});

test('a close while its keeper opens stops for it; the open fails as closed, and where its end'
    + ' meets a lock held the keeper stays the thread\'s to close: the next close ends it',
async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    const holder = openMemory(run.memory);
    const here = openMemory(run.memory);
    const free = run.pages.free();
    const live = holder.figures().identities.live;
    /** @type {(value?: unknown) => void} */
    let letOpen = ()=>{};
    const gate = new Promise(resolve=>{
        letOpen = resolve;
    });
    const base = memoryDisk();
    const disk = { ...base, open: async(/** @type {string} */ name)=>{
        await gate;
        return base.open(name);
    } };
    const opening = here.openKeeper({ disk, budget: 4 * MIB, segmentBytes: 256 * 1024 });
    opening.catch(()=>{});
    await new Promise(resolve=>setImmediate(resolve));
    assert.throws(()=>here.close(), new RegExp('a close stopped at closing what it opened,'
        + ' resumed by the next close: 1 still closing'));
    assert.equal(holder.figures().identities.live, live, 'not parted while its keeper opens');
    // The open settles with the places' lock held by a live thread: its end stops at
    // giving back its place.
    const lock = new Int32Array(run.memory.buffer, 0, 8);
    Atomics.store(lock, 7, holder.identity.id);
    letOpen();
    try
    {
        await assert.rejects(opening, (/** @type {any} */ e)=>e instanceof AggregateError
            && /closed while its keeper was being opened/.test(e.message)
            && /a keeper's close stopped at giving back its place/.test(e.message));
    }
    finally
    {
        Atomics.store(lock, 7, 0);
    }
    assert.ok(run.pages.free() < free, 'its pages still held');
    assert.equal(here.close(), 0, 'the next close ends the keeper, then parts');
    assert.equal(run.pages.free(), free, 'every page back');
    assert.equal(holder.figures().identities.live, live - 1);
    const keeper = await holder.openKeeper();
    keeper.close();
    holder.close();
    run.close();
});

test('an open of the memory that fails after its pages\' opening gives back its place: the'
    + ' thread\'s failure thrown, its place free', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    const live = run.figures().identities.live;
    // The directory in the head made to place the runs' records off a word: the
    // thread's object fails after its pages opened.
    const head = new Int32Array(run.memory.buffer, 0, 16);
    const bytes = new Uint8Array(run.memory.buffer);
    const text = new TextDecoder().decode(bytes.slice(64, 64 + head[3]));
    const directory = JSON.parse(text);
    directory.runs.at += 2;
    const broken = new TextEncoder().encode(JSON.stringify(directory));
    bytes.set(broken, 64);
    head[3] = broken.length;
    try
    {
        for (let attempt = 0; attempt < 3; attempt++)
        {
            assert.throws(()=>openMemory(run.memory), RangeError);
            assert.equal(run.figures().identities.live, live, `attempt ${attempt}: its place free`);
        }
    }
    finally
    {
        const whole = new TextEncoder().encode(text);
        bytes.fill(0, 64, 64 + broken.length);
        bytes.set(whole, 64);
        head[3] = whole.length;
    }
    openMemory(run.memory).close();
    run.close();
});

test('a run view follows growth through another memory handle where supported', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB } });
    const view = run.bytes();
    const before = view.byteLength;
    const peer = structuredClone(run.memory);
    peer.grow(1);
    new Uint8Array(peer.buffer)[before] = 42;
    const now = run.bytes(before + 1);
    assert.equal(now[before], 42);
    if ('toResizableBuffer' in run.memory)
    {
        assert.equal(view.byteLength, before + 65536);
        assert.equal(now, view);
    }
    assert.throws(()=>run.bytes(now.byteLength + 1), RangeError);
    await run.close();
});

test('a run without a growable buffer renews its view only when short', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB } });
    Object.defineProperty(run.memory, 'toResizableBuffer', { value: undefined });
    const view = run.bytes();
    run.memory.grow(1);
    assert.equal(run.bytes(view.length), view);
    const grown = run.bytes(view.length + 1);
    assert.notEqual(grown, view);
    assert.equal(run.bytes(grown.length), grown);
    await run.close();
});

test('a keeper whose code does not come, its file not fetched, fails to open with its claim and'
    + ' its pages given back: the next open, here or on another thread, succeeds', ()=>{
    // In a process of its own, where no other test loaded the keeper before.
    const answered = execFileSync(process.execPath, ['--input-type=module', '-e', `
        import { registerHooks } from 'node:module';
        import { createMemory, openMemory } from ${JSON.stringify(
        new URL('./memory.js', import.meta.url).href)};
        let refuse = true;
        registerHooks({ load(url, context, next){
            if (refuse && url.endsWith('/keeper.js'))
            {
                throw new Error('not fetched');
            }
            return next(url, context);
        } });
        const run = await createMemory({ memory: { hot: 4 << 20 }, threads: 4 });
        const free = run.pages.free();
        const said = [];
        for (let n = 0; n < 2; n++)
        {
            await run.openKeeper().catch(e=>said.push(e.message));
        }
        const same = run.pages.free() === free;
        refuse = false;
        const other = openMemory(run.memory);
        const keeper = await other.openKeeper();
        keeper.close();
        const again = await run.openKeeper();
        again.close();
        other.close();
        run.close();
        console.log(JSON.stringify({ said, same }));
    `], { encoding: 'utf8' });
    const { said, same } = JSON.parse(answered);
    assert.equal(said.length, 2);
    assert.ok(said.every((/** @type {string} */ one)=>/not fetched/.test(one)), said.join('; '));
    assert.equal(same, true, 'no page kept');
});

test('a window asked for: homes within the RAM, 128 MiB up or a quarter of a smaller one, wherever'
    + ' the head ends; the RAM, the room and the memory\'s length as without', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB, reserve: 16 * MIB,
        window: 64 * MIB }, threads: 4 });
    assert.deepEqual(run.window, { at: 8 * MIB, bytes: 24 * MIB });
    assert.deepEqual([run.hot, run.reserve, run.address], [32 * MIB, 16 * MIB, 'i32']);
    assert.ok(run.memory.buffer.byteLength < 2 * MIB);
    const reached = run.place(4 * MIB, { reaching: true });
    assert.ok(reached >= 32 * MIB, 'the room lies past the RAM');
    run.give(reached);
    // Another thread's opening reads it from the head.
    const other = openMemory(run.memory);
    assert.deepEqual(other.window, run.window);
    other.close();
    run.close();
    const plain = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    assert.equal(plain.window, null);
    plain.close();
    for (const [hot, threads] of [[512, 4], [2048, 250], [2048, 4], [4096, 4], [6144, 4]])
    {
        const large = await createMemory({ memory: { hot: hot * MIB, window: 2048 * MIB },
            threads });
        assert.deepEqual(large.window, { at: 128 * MIB,
            bytes: Math.min(2048, hot - 128) * MIB }, `${hot} MiB`);
        assert.ok(large.memory.buffer.byteLength < 64 * MIB);
        large.close();
    }
});

test('a place that does not wait answers -1 for want of room; who holds a page is said by its kind',
    async()=>{
        const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 2 });
        const at = run.place(2 * MIB, { wait: false });
        assert.ok(at > 0);
        const page = at / 65536;
        assert.equal(run.pages.holderOf(page).by, 'placed');
        const taken = run.pages.take();
        assert.ok(taken !== null);
        assert.deepEqual(run.pages.holderOf(taken.page), { by: 'taken', id: run.pages.id });
        run.pages.give(taken.page);
        assert.deepEqual(run.pages.holderOf(taken.page), { by: 'free', id: 0 });
        assert.equal(run.place(64 * MIB, { wait: false }), -1);
        assert.throws(()=>run.place(64 * MIB), RangeError);
        assert.throws(()=>run.place(MIB, { wait: /** @type {any} */ (1) }), TypeError);
        const keeper = await run.openKeeper({ disk: null });
        const reader = run.reader({ ...keeper.calls });
        reader.put('a', new Uint8Array(65536));
        const lent = reader.lend('a');
        assert.equal(run.pages.holderOf(Math.floor((lent?.at ?? 0) / 65536)).by, 'cache');
        run.close();
    });

test('a table placed under a name and a body of a keeper on the run\'s arena are told apart: each'
    + ' said for what it is, and only the body\'s page one the keeper may move out of', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 2 });
    const { pages } = run;
    // As a host that opens its keeper on the arena of the run, and places tables of its own.
    const keeper = await openKeeper({ memory: run.arena, disk: null, segmentBytes: MIB,
        budget: 8 * MIB });
    const reader = createReader({ shared: keeper.shared, keeper: keeper.calls });
    assert.equal(reader.put('body', new Uint8Array(65536)), true);
    const body = Math.floor((reader.lend('body')?.at ?? 0) / 65536);
    const tables = /** @type {{ page: number }} */ (pages.takeRun(4)).page;
    pages.placed(tables, 4, pages.named('tables'));
    const plain = /** @type {{ page: number }} */ (pages.take()).page;
    pages.placed(plain);
    assert.equal(pages.holderOf(body).by, 'cache');
    assert.deepEqual(pages.holderOf(tables + 3), { by: 'placed', id: 0, name: 'tables' });
    assert.deepEqual(pages.holderOf(plain), { by: 'placed', id: 0 });
    assert.deepEqual([body, tables, plain].map(page=>pages.movable(page)), [true, false, false]);
    // Of any thread's opening, by the page's word alone.
    const other = openPages({ memory: run.memory, at: pages.at, first: pages.first,
        count: pages.count, room: pages.room, identity: run.identity.identities.join() });
    assert.equal(other.holderOf(tables).name, 'tables');
    // Given back by its name, not without it.
    assert.equal(pages.retake(tables), false);
    assert.equal(pages.retake(tables, pages.named('tables')), true);
    pages.give(tables);
    assert.equal(pages.holderOf(tables).by, 'free');
    for (const name of ['', 'toolong', 'Up', 'a1', 'a b'])
    {
        assert.throws(()=>pages.named(name), RangeError, name);
    }
    const marks = ['a', 'z', 'aa', 'az', 'ba', 'zzzzzz', 'tables', 'arena'];
    assert.equal(new Set(marks.map(pages.named)).size, marks.length);
    keeper.close();
    run.close();
});

test('a place and spans under a name: holderOf says it of each of their pages, on any thread, and'
    + ' nothing else of them changes', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 3 });
    const sound = run.spans(MIB, { name: 'sound' });
    const plain = run.place(MIB);
    // Last: what lies after it is free for it to grow.
    const files = run.place(5 * 65536, { name: 'files' });
    const page = (/** @type {number} */ at)=>Math.floor(at / 65536);
    const named = (/** @type {any} */ of, /** @type {number} */ at)=>of.pages.holderOf(page(at));
    assert.deepEqual([named(run, files).by, named(run, files + 2 * 65536).name],
        ['placed', 'files']);
    assert.equal(named(run, sound.memory.at).name, 'sound');
    assert.equal(named(run, plain).name, undefined);
    assert.ok(named(run, plain).id > 0, 'its record, as before');
    // Read by another thread's opening of the same memory.
    const other = openMemory(run.memory);
    assert.deepEqual([named(other, files).name, named(other, sound.memory.at).name],
        ['files', 'sound']);
    // Grown, it keeps its name; given back and placed again with none, it has none.
    assert.equal(run.grow(files, 6 * 65536), files);
    assert.equal(named(run, files + 5 * 65536).name, 'files');
    run.give(files);
    assert.equal(named(run, files).by, 'free');
    const again = run.place(5 * 65536);
    assert.equal(named(run, again).name, undefined);
    other.close();
    // A small range lies among others: its page is all of theirs.
    assert.ok(run.place(100, { name: 'files' }) > 0);
    for (const name of ['', 'toolong', 'Up'])
    {
        assert.throws(()=>run.place(MIB, { name }), RangeError, name);
        assert.throws(()=>run.spans(MIB, { name }), RangeError, name);
    }
    run.close();
});

test('growIfRoom: a range grown where it lies, or -1 with nothing changed and nothing made: a run'
    + ' of pages, a small range and a span', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 2 });
    const at = run.place(MIB);
    assert.equal(run.growIfRoom(at, 17 * 65536), at);
    const after = run.pages.takeAt(at / 65536 + 17, 1);
    assert.ok(after !== null);
    run.pages.placed(after.page);
    assert.equal(run.growIfRoom(at, 18 * 65536), -1);
    assert.throws(()=>run.grow(at, 18 * 65536), /the range at .* is 1114112 bytes, and page/);
    const small = run.place(100);
    assert.equal(run.growIfRoom(small, 120), small);
    assert.equal(run.growIfRoom(small, 60_000), -1);
    assert.throws(()=>run.grow(small, 60_000), NoRoom);
    const spans = run.spans(MIB);
    const span = spans.place(3000);
    assert.equal(spans.growIfRoom(span, 200_000), -1);
    assert.throws(()=>spans.grow(span, 200_000), NoRoom);
    const made = await bytesPerCall(()=>{
        run.growIfRoom(at, 18 * 65536);
        spans.growIfRoom(span, 200_000);
    });
    assert.ok(made < 8, `${made} bytes a call: ${allocatedWhere()}`);
    assert.throws(()=>run.growIfRoom(at + 512, 10), RangeError);
    run.close();
});

test('whole: the memory is made as long as it may be, and nothing grows it, with a window and'
    + ' without; its pages are written no more than in one that grows', async()=>{
    const { grow } = WebAssembly.Memory.prototype;
    let grown = 0;
    WebAssembly.Memory.prototype.grow = function(/** @type {number} */ by){
        grown += Number(by) > 0 ? 1 : 0;
        return grow.call(this, by);
    };
    try
    {
        for (const window of [0, 2 ** 31])
        {
            /** @type {number[]} */
            const touched = [];
            for (const whole of [true, false])
            {
                grown = 0;
                const run = await createMemory({ threads: 4,
                    memory: { hot: 64 * MIB, reserve: 16 * MIB, window, whole } });
                const other = openMemory(run.memory);
                const keeper = await run.openKeeper({ segmentBytes: 4 * MIB, disk: null });
                const reader = run.reader({ ...keeper.calls });
                for (let n = 0; n < 60; n++)
                {
                    assert.ok(reader.put(`${n}`, bodyOf(200_000, n)));
                    n % 6 === 0 && assert.ok(reader.hold(`held/${n}`, 100_000));
                    other.place(3 * 65536);
                }
                const reserved = run.place(8 * MIB, { reaching: true });
                run.reach(reserved, 0, 8 * MIB);
                run.spans(MIB, { most: 4 * MIB }).place(1000);
                touched.push(run.pages.figures().touched);
                for (let page = run.pages.take(); page !== null; page = run.pages.take());
                whole ? assert.deepEqual([grown, run.memory.buffer.byteLength], [0, 80 * MIB])
                    : assert.ok(grown > 0);
                other.close();
                run.close();
            }
            assert.ok(touched[0] <= touched[1] * 1.02, `${touched} pages`);
        }
    }
    finally
    {
        WebAssembly.Memory.prototype.grow = grow;
    }
});

test('whole, and an engine without the room: a memory that grows, and the console says so',
    async()=>{
        const { Memory } = WebAssembly;
        const { warn } = console;
        /** @type {string[]} */
        const said = [];
        console.warn = (/** @type {string} */ line)=>void said.push(line);
        WebAssembly.Memory = /** @type {any} */ (class extends Memory {
            /** @param {any} shape */
            constructor(shape){
                if (shape.initial > 100)
                {
                    throw new RangeError('could not allocate memory');
                }
                super(shape);
            }
        });
        try
        {
            const run = await createMemory({ memory: { hot: 32 * MIB, whole: true }, threads: 2 });
            assert.ok(run.memory.buffer.byteLength < 4 * MIB);
            assert.ok(run.place(8 * MIB) > 0);
            assert.equal(said.length, 1);
            assert.match(said[0], /not made whole, it grows as it is used: .*could not allocate/);
            run.close();
        }
        finally
        {
            WebAssembly.Memory = Memory;
            console.warn = warn;
        }
    });

test('growIfRoom in a page of small ranges, and a refusal that names whose the page after is',
    async()=>{
        const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 2, small: 65536 });
        /** @type {number[]} */
        const small = [];
        for (let k = 0; k < 400; k++)
        {
            small.push(run.place(600));
        }
        // The segment of small ranges holds 64 KiB of them: the last lies in a page of its own.
        const later = small[small.length - 1];
        assert.equal(run.growIfRoom(later, 1000), later);
        assert.equal(run.growIfRoom(later, 40_000), -1);
        const at = run.place(MIB);
        const after = run.pages.takeAt(at / 65536 + 16, 1);
        assert.ok(after !== null);
        run.pages.placed(after.page, 1, run.pages.named('sound'));
        assert.throws(()=>run.grow(at, 2 * MIB), /page \d+ is placed as sound/);
        run.close();
    });

test('every page Cellar places of its own is named: the segment of small ranges, the pages of them'
    + ' after it, the keeper\'s ranges', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 2, small: 65536 });
    const keeper = await run.openKeeper({ disk: null });
    run.reader({ ...keeper.calls }).put('body', bodyOf(300_000, 1));
    const small = Array.from({ length: 400 }, ()=>run.place(600));
    const { first, count } = run.pages;
    const names = ()=>Array.from({ length: count }, (_, k)=>run.pages.holderOf(first + k))
        .filter(({ by })=>by === 'placed').map(({ name })=>name ?? 'none');
    assert.ok(!names().includes('none'));
    assert.ok(names().filter(name=>name === 'small').length >= 3);
    // Named, they are ranges as before: given back whole.
    small.forEach(at=>run.give(at));
    assert.ok(names().filter(name=>name === 'small').length <= 2);
    run.close();
});

test('an initial length is a hint, with pages charged only on use', async()=>{
    const hot = 32 * MIB;
    const run = await createMemory({ memory: { hot, initial: 5 * MIB + 1 }, threads: 4 });
    const base = await createMemory({ memory: { hot }, threads: 4 });
    const peer = openMemory(run.memory);
    try
    {
        assert.equal(run.memory.buffer.byteLength, 5 * MIB + 65536);
        assert.equal(run.figures().pages.free, base.figures().pages.free);
        assert.equal(run.figures().commit.limit, base.figures().commit.limit);
        assert.equal(run.figures().head, base.figures().head);
        assert.equal(run.limit, hot);
        const first = run.place(8 * MIB);
        assert.ok(run.memory.buffer.byteLength >= first + 8 * MIB);
        new Uint8Array(run.memory.buffer)[first + 7 * MIB] = 123;
        assert.equal(new Uint8Array(peer.memory.buffer)[first + 7 * MIB], 123);
        run.give(first);
        assert.equal(run.figures().pages.free, base.figures().pages.free);
    }
    finally
    {
        peer.close();
        run.close();
        base.close();
    }
    for (const memory of [{ hot, initial: 64 * MIB }, { hot, initial: 1, whole: true }])
    {
        const full = await createMemory({ memory, threads: 4 });
        assert.equal(full.memory.buffer.byteLength, hot);
        full.close();
    }
    for (const initial of [-1, 0.1, NaN, Infinity])
    {
        await assert.rejects(createMemory({ memory: { hot, initial } }), /initial bytes/);
    }
});

test('a refused preferred initial length falls back to the head under the same maximum', async()=>{
    const Constructor = WebAssembly.Memory;
    const sizes = /** @type {number[][]} */ ([]);
    const warn = console.warn;
    WebAssembly.Memory = new Proxy(Constructor, {
        construct(target, args, receiver){
            sizes.push([args[0].initial, args[0].maximum]);
            if (args[0].initial === 256)
            {
                throw new RangeError('initial size rejected by test');
            }
            return Reflect.construct(target, args, receiver);
        },
    });
    try
    {
        console.warn = ()=>{};
        const run = await createMemory({ memory: { hot: 32 * MIB, initial: 16 * MIB },
            threads: 4 });
        assert.deepEqual(sizes[0], [256, 512]);
        assert.ok(sizes[1][0] < sizes[0][0]);
        assert.equal(sizes[1][1], sizes[0][1]);
        assert.equal(run.limit, 32 * MIB);
        run.close();
    }
    finally
    {
        WebAssembly.Memory = Constructor;
        console.warn = warn;
    }
});
