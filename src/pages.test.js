/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One memory's pages from one account in the memory: taken from the bottom,
 * single or in runs, a page given before said so, the memory grown to the
 * highest page given and no further - what it holds is what was given - and a
 * keeper whose arena is runs of the same pages, the cache and whatever else the
 * host takes pages for one memory under one account.
 */

import assert from 'node:assert/strict';
import { WrongLayout, isBufferOf } from './bytes.js';
import { test } from './test.fixture.js';
import { Worker } from 'node:worker_threads';
import { FRAMED, PAGE_BYTES, SWAPPED, bindingJournal, framedBy, openPages, pageArena,
    pagesAccountBytes } from './pages.js';
import { openKeeper } from './keeper.js';
import { buddyBytes } from './buddy.js';
import { Fenced, LockHeld, identitiesBytes, openIdentities } from './identity.js';
import { createReader } from './reader.js';
import { identity, idsWhere, tableOf } from './identity.fixture.js';
import { createMemory } from './memory.js';

/**
 * A shared memory holding its first page (the account) and growing to `count` more.
 *
 * @param {number} count
 */
const memoryOf = count=>new WebAssembly.Memory({ initial: 1, maximum: count + 1, shared: true });

/** A wait's refusal, its time left out, and how things stood, which its end says. @param {unknown} e */
const saidOf = e=>String(e).replace(/waited 1\d\d\d ms/, 'waited N ms').split('; asked ')[0];

test('pages from the bottom, single or in runs; the memory grows a step at a time', ()=>{
    const memory = memoryOf(64);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 64 });
    assert.equal(memory.buffer.byteLength, PAGE_BYTES, 'the account\'s page alone');
    assert.deepEqual(pages.take(), { page: 1, given: false });
    assert.equal(memory.buffer.byteLength, 17 * PAGE_BYTES, 'grown to the page given, by a step');
    assert.deepEqual(pages.takeRun(4), { page: 2, given: [] });
    assert.equal(memory.buffer.byteLength, 17 * PAGE_BYTES);
    pages.give(3);
    assert.equal(pages.takeRun(2)?.page, 6, 'a hole of one is no room for two');
    assert.deepEqual(pages.take(), { page: 3, given: true }, 'the hole, given before');
    assert.equal(memory.buffer.byteLength, 17 * PAGE_BYTES, 'not while there is length');
});

test('the room after the pages: no take reaches it, a reservation takes a run of it charged'
    + ' nothing, each page charged a page of the account once and given it back with it, and'
    + ' those charged zeroed for the next', ()=>{
    // 30 pages and 40 of room: the straddling hint word holds both.
    const memory = memoryOf(70);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 30,
        room: 40 });
    assert.equal(pages.room, 40);
    assert.equal(pages.free(), 30, 'the room is not the account\'s');
    assert.equal(pages.takeRun(31), null, 'no run of the pages runs on into the room');
    assert.equal(pages.takeRun(30)?.page, 1);
    assert.equal(pages.take(), null, 'the pages taken, a take finds none in the room');
    assert.equal(pages.takeAt(31, 1), null, 'nor where it is asked for');
    pages.give(29);
    pages.give(30);
    const at = pages.reserveRun(16);
    assert.equal(at, 31, 'the room\'s first page');
    assert.equal(pages.free(), 2, 'a reservation charges nothing');
    assert.ok(memory.buffer.byteLength >= 47 * PAGE_BYTES, 'the memory reaches all of it');
    assert.throws(()=>pages.charge(at), /no page of a range reserved in the room and placed/,
        'not placed yet');
    pages.placed(at, 16, -5);
    assert.equal(pages.markOf(at + 15), -5);
    assert.equal(pages.markOf(1), 0, 'a page placed with none');
    assert.throws(()=>pages.charge(1), /no page of a range reserved/, 'a page of the account');
    assert.deepEqual([pages.charge(at + 2), pages.charge(at + 2)], [true, false], 'charged once');
    assert.deepEqual([pages.charged(at + 2), pages.charged(at + 3)], [true, false]);
    assert.deepEqual([pages.free(), pages.taken(29), pages.taken(30)], [1, false, false],
        'one page fewer, and none named');
    assert.equal(pages.charge(at + 4), true);
    assert.equal(pages.charge(at + 5), null, 'no page of the account left');
    assert.equal(pages.charged(at + 5), false);
    new Uint8Array(memory.buffer).fill(9, (at + 2) * PAGE_BYTES, (at + 3) * PAGE_BYTES);
    // Written though never charged: what a reservation leaves as it is.
    new Uint8Array(memory.buffer).fill(8, (at + 3) * PAGE_BYTES, (at + 3) * PAGE_BYTES + 4);
    for (let page = at + 15; page >= at; page--)
    {
        assert.equal(pages.uncharge(page), page === at + 2 || page === at + 4 ? 1 : 0);
        assert.equal(pages.retake(page, -5), true);
        pages.give(page);
    }
    assert.equal(pages.free(), 2, 'every charge given back');
    assert.equal(pages.reserveRun(16), at, 'the same run again');
    const bytes = new Uint8Array(memory.buffer);
    assert.equal(bytes.subarray((at + 2) * PAGE_BYTES, (at + 3) * PAGE_BYTES).some(b=>b !== 0),
        false, 'the page charged before zeroed');
    assert.equal(pages.charged(at + 2), false, 'and charged no more');
    assert.equal(bytes[(at + 3) * PAGE_BYTES], 8, 'a page never charged is not written');
    assert.equal(pages.reserveRun(25), null, 'no run that long left in the room');
    assert.equal(pages.reserveRun(24), at + 16);
    assert.throws(()=>openPages({ identity: identity(), memory, at: 0, first: 1, count: 30,
        room: 39 }), /40 pages of room, not 39/, 'opened again with another room');
});

test('a charge refused for want of a page leaves its room page as it was: the next reservation'
    + ' zeroes no page nothing was charged for', ()=>{
    const memory = memoryOf(12);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 4, room: 8 });
    assert.equal(pages.takeRun(4)?.page, 1, 'every page of the account taken');
    const at = /** @type {number} */ (pages.reserveRun(8));
    pages.placed(at, 8, -3);
    const bytes = new Uint8Array(memory.buffer);
    for (let page = at; page < at + 8; page++)
    {
        assert.equal(pages.charge(page), null, 'no page to charge it');
        // A mark where nothing was charged: what a reservation must leave as it is.
        bytes[page * PAGE_BYTES] = 7;
    }
    for (let page = at + 7; page >= at; page--)
    {
        assert.equal(pages.uncharge(page), 0);
        assert.equal(pages.retake(page, -3), true);
        pages.give(page);
    }
    assert.equal(pages.reserveRun(8), at);
    const left = new Uint8Array(memory.buffer);
    for (let page = at; page < at + 8; page++)
    {
        assert.equal(left[page * PAGE_BYTES], 7, `page ${page - at} not zeroed`);
    }
});

for (const [what, count] of /** @type {[string, number][]} */ ([['the last page there', 1],
    ['pages for both', 4]]))
{
    test(`two openings charging one page at once, ${what}: charged once, by the one between the`
        + ' other\'s look and its lock, and the other not refused', ()=>{
        const memory = memoryOf(8);
        const one = openPages({ identity: identity(), memory, at: 0, first: 1, count, room: 4 });
        const two = openPages({ identity: identity(), memory, at: 0, first: 1, count, room: 4 });
        const at = /** @type {number} */ (one.reserveRun(2));
        one.placed(at, 2, -7);
        const { compareExchange } = Atomics;
        let between = 0;
        /** @type {any} */ (Atomics).compareExchange = (/** @type {Int32Array} */ words,
            /** @type {number} */ index, /** @type {number} */ was, /** @type {number} */ next)=>
        {
            // The account's lock, about to be the other's.
            if (index === 0 && was === 0 && next === two.id && between++ === 0)
            {
                assert.equal(one.charge(at), true);
            }
            return compareExchange(words, index, was, next);
        };
        try
        {
            assert.equal(two.charge(at), false, 'charged already');
        }
        finally
        {
            Atomics.compareExchange = compareExchange;
        }
        assert.ok(between > 0);
        assert.equal(one.free(), count - 1, 'one page for it');
        assert.equal(one.uncharge(at), 1);
        assert.equal(one.free(), count, 'and none left behind');
        two.close();
        one.close();
    });
}

test('an opening stopped at any step of a charge, said gone: the room page charged once or not'
    + ' at all, no page of the account held for nothing, and its give leaves none taken', ()=>{
    const names = /** @type {const} */ (['load', 'store', 'or', 'and', 'compareExchange',
        'exchange', 'add', 'sub']);
    /** @type {Record<string, Function>} */
    const real = Object.fromEntries(names.map(name=>[name, /** @type {any} */ (Atomics)[name]]));
    const stop = new Error('stopped');
    let stopped = 0;
    for (let at = 1; ; at++)
    {
        const memory = new WebAssembly.Memory({ initial: 9, maximum: 9, shared: true });
        const table = tableOf(4);
        const pages = openPages({ identity: table.join(), memory, at: 0, first: 1, count: 4,
            room: 4 });
        const ended = openPages({ identity: table.join(), memory, at: 0, first: 1, count: 4,
            room: 4 });
        const room = /** @type {number} */ (pages.reserveRun(4));
        pages.placed(room, 4, -9);
        // Its own page's charge, then the steps of another's, the `at`-th of them its last.
        let step = 0;
        for (const name of names)
        {
            /** @type {any} */ (Atomics)[name] = (/** @type {any[]} */ ...args)=>{
                if (isBufferOf(memory, args[0].buffer) && ++step === at)
                {
                    throw stop;
                }
                return real[name](...args);
            };
        }
        let done = false;
        try
        {
            done = ended.charge(room + 1) === true;
        }
        catch (e){
            assert.equal(e, stop);
        }
        finally
        {
            Object.assign(Atomics, real);
        }
        stopped += done ? 0 : 1;
        table.gone(ended.id);
        const charged = pages.charged(room + 1) ? 1 : 0;
        assert.equal(pages.free(), 4 - charged, `stopped at step ${at}: a page held for each`
            + ' page charged, no more');
        assert.equal(pages.figures().unplaced, 0, `stopped at step ${at}: none left taken`);
        // Charged, by the stopped one or now: written, as its holder may.
        const wasCharged = charged === 1;
        assert.notEqual(pages.charge(room + 1), null);
        new Uint8Array(memory.buffer)[(room + 1) * PAGE_BYTES] = 5;
        assert.equal(pages.free(), 3, `stopped at step ${at}: charged again, one page held`);
        for (let page = room + 3; page >= room; page--)
        {
            pages.uncharge(page);
            assert.equal(pages.retake(page, -9), true);
            pages.give(page);
        }
        assert.equal(pages.free(), 4, `stopped at step ${at}: every page back`);
        assert.equal(pages.reserveRun(4), room);
        assert.equal(new Uint8Array(memory.buffer)[(room + 1) * PAGE_BYTES], 0,
            `stopped at step ${at}${wasCharged ? ', its page charged' : ''}: a page charged`
            + ' is zeroed for the next');
        if (done)
        {
            break;
        }
    }
    assert.ok(stopped > 3, `a charge stopped at each of its ${stopped} steps`);
});

test('a gone said again after its place was joined by another leaves the other\'s pages'
    + ' taken and not placed counted right', ()=>{
    const memory = memoryOf(8);
    const table = tableOf(2);
    const pages = openPages({ identity: table.join(), memory, at: 0, first: 1, count: 8 });
    const gone = openPages({ identity: table.join(), memory, at: 0, first: 1, count: 8 });
    gone.take();
    assert.equal(pages.figures().unplaced, 1);
    table.gone(gone.id);
    assert.equal(pages.figures().unplaced, 0);
    const next = openPages({ identity: table.join(), memory, at: 0, first: 1, count: 8 });
    assert.equal(next.id & 0xfff, gone.id & 0xfff, 'the same place, joined again');
    const taken = next.take();
    assert.equal(pages.figures().unplaced, 1);
    table.gone(gone.id);
    assert.equal(pages.figures().unplaced, 1, 'the other\'s page still counted');
    next.placed(/** @type {{ page: number }} */ (taken).page);
    assert.equal(pages.figures().unplaced, 0);
    next.close();
    pages.close();
});

test('an opening whose thread sees the memory as it was before another grew it grows it only by'
    + ' its own step, and zeroes a page given before where it lies', ()=>{
    const memory = memoryOf(64);
    // As V8 leaves a thread after another grew a shared memory: its old buffer,
    // until it is interrupted or grows it itself (`grow(0)`).
    let seen = memory.buffer;
    const stale = new Proxy(memory, { get(target, key){
        if (key === 'buffer')
        {
            return seen;
        }
        if (key === 'grow')
        {
            return (/** @type {number} */ pages)=>{
                const was = target.grow(pages);
                seen = target.buffer;
                return was;
            };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
    } });
    const here = openPages({ identity: identity(), memory, at: 0, first: 1, count: 64 });
    const there = openPages({ identity: identity(), memory: stale, at: 0, first: 1, count: 64 });
    assert.deepEqual(here.takeRun(4), { page: 1, given: [] });
    here.give(4);
    assert.equal(memory.buffer.byteLength, 17 * PAGE_BYTES);
    assert.equal(seen.byteLength, PAGE_BYTES, 'the other thread sees the memory as it was');
    new Uint8Array(memory.buffer, 4 * PAGE_BYTES, PAGE_BYTES).fill(9);
    const arena = pageArena(stale, there);
    assert.equal(arena.take(PAGE_BYTES), 4 * PAGE_BYTES, 'the page given before');
    assert.ok(new Uint8Array(memory.buffer, 4 * PAGE_BYTES, PAGE_BYTES).every(byte=>byte === 0));
    assert.equal(arena.take(12 * PAGE_BYTES), 5 * PAGE_BYTES);
    assert.equal(memory.buffer.byteLength, 17 * PAGE_BYTES, 'long enough already');
    assert.equal(arena.take(PAGE_BYTES), 17 * PAGE_BYTES);
    assert.equal(memory.buffer.byteLength, 33 * PAGE_BYTES, 'grown by one step');
});

// A run that goes on where another ends: a machine's range grown keeps its pages one run.
test('a run is the lowest free one, across the hint words and past whole words taken', ()=>{
    const count = 200;
    const memory = new WebAssembly.Memory({ initial: count + 1, maximum: count + 1,
        shared: true });
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count });
    let seed = 7;
    const random = ()=>(seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
    while (pages.take() !== null)
    {
        // all taken
    }
    // Pages 0-63 stay taken (two whole words), the rest freed at random.
    for (let page = 1 + 64; page <= count; page++)
    {
        if (random() < 0.6)
        {
            pages.give(page);
        }
    }
    for (let k = 0; k < 400; k++)
    {
        const length = 1 + Math.floor(random() * 6);
        let lowest = -1;
        for (let page = 1; page + length <= count + 1 && lowest < 0; page++)
        {
            let free = 0;
            while (free < length && !pages.taken(page + free))
            {
                free++;
            }
            lowest = free === length ? page : -1;
        }
        const run = pages.takeRun(length);
        assert.equal(run?.page ?? -1, lowest, `a run of ${length}, step ${k}`);
        if (run !== null && random() < 0.5)
        {
            for (let page = run.page; page < run.page + length; page++)
            {
                pages.give(page);
            }
        }
        const given = 65 + Math.floor(random() * (count - 64));
        if (pages.taken(given))
        {
            pages.give(given);
        }
    }
});

test('a run taken where it is asked for, when every page of it is free', ()=>{
    const memory = memoryOf(64);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 64 });
    assert.equal(pages.takeRun(2)?.page, 1);
    assert.deepEqual(pages.takeAt(3, 2), { page: 3, given: [] }, 'right after it');
    assert.equal(memory.buffer.byteLength, 17 * PAGE_BYTES, 'grown to it, by a step');
    assert.equal(pages.takeAt(4, 2), null, 'one of them taken: none');
    assert.equal(pages.taken(5), false, 'and nothing claimed for it');
    assert.equal(pages.takeAt(64, 2), null, 'past the account: none');
    assert.equal(pages.takeAt(0, 1), null, 'below it: none');
    pages.give(3);
    assert.deepEqual(pages.takeAt(3, 1), { page: 3, given: [3] }, 'given before, said so');
});

test('every page given, none left; a page not taken throws; a page given back taken again',
    ()=>{
        const memory = memoryOf(8);
        const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
        for (let page = 1; page <= 8; page++)
        {
            assert.equal(pages.take()?.page, page);
        }
        assert.equal(pages.take(), null);
        assert.equal(pages.takeRun(1), null);
        assert.equal(pages.free(), 0);
        pages.give(5);
        pages.give(6);
        assert.deepEqual(pages.takeRun(2), { page: 5, given: [5, 6] });
        assert.throws(()=>pages.give(70), /not taken/);
        pages.give(1);
        assert.throws(()=>pages.give(1), /not taken/);
    });

test('a memory that will not grow to a page gives none, and takes back what it claimed', ()=>{
    // An account of more pages than the memory may hold.
    const memory = memoryOf(4);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 16 });
    assert.equal(pages.takeRun(5), null, 'past the memory\'s maximum');
    assert.equal(pages.free(), 16, 'nothing claimed is kept');
    assert.equal(pages.takeRun(4)?.page, 1, 'what the maximum holds');
    assert.equal(pages.take(), null);
});

test('the account lies in what the memory holds and never in the pages it hands out', ()=>{
    const memory = memoryOf(16);
    assert.throws(()=>openPages({ identity: identity(), memory, at: 0, first: 0, count: 16 }), /lies in/);
    assert.throws(()=>openPages({ identity: identity(), memory, at: PAGE_BYTES, first: 2, count: 4 }), /hold/);
    assert.equal(pagesAccountBytes({ count: 12 }), (660 + 4 * 64 + 2 + 12) * 4,
        'head and binding journal, four words a space, two bit sets, a taker a page');
    openPages({ identity: identity(), memory, at: 0, first: 1, count: 12 });
    assert.throws(()=>openPages({ identity: identity(), memory, at: 0, first: 1, count: 13 }), /of 12 pages/,
        'opened again with another count');
});

test('an account over a memory that is not shared is refused at open', ()=>{
    // Its views would come loose at the first grow (a buffer not shared is
    // detached by it), and the account is for threads.
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 8 });
    assert.throws(()=>openPages({ identity: identity(), memory, at: 0, first: 1, count: 4 }), /not shared/);
});

test('two threads taking and giving one page and many race to no page lost: every page free after',
    { timeout: 40_000 }, async()=>{
        // A taker that loses a page's word to another must not leave its hint
        // saying taken: once the winner gives it, nothing else would clear it.
        const source = `
            const { workerData, parentPort } = require('node:worker_threads');
            import(workerData.url).then(({ openPages, openIdentities })=>{
                const identity = openIdentities(workerData.ids).join();
                const pages = openPages({ identity, memory: workerData.memory, at: 0, first: 1,
                    count: workerData.count });
                for (let k = 0; k < workerData.rounds; k++)
                {
                    const run = workerData.count > 1 && k % 3 === 0;
                    const one = run ? pages.takeRun(3) : pages.take();
                    if (one === null) continue;
                    for (let p = 0; p < (run ? 3 : 1); p++) pages.give(one.page + p);
                }
                parentPort.postMessage(0);
            });`;
        const url = new URL('./index.js', import.meta.url).href;
        for (const count of [1, 64])
        {
            for (let round = 0; round < 4; round++)
            {
                const memory = new WebAssembly.Memory({ initial: count + 1, maximum: count + 1,
                    shared: true });
                await Promise.all([0, 1].map(()=>new Promise((resolve, reject)=>{
                    const worker = new Worker(source, { eval: true,
                        workerData: { url, memory, count, rounds: 100_000, ids: idsWhere } });
                    worker.once('message', resolve);
                    worker.once('error', reject);
                })));
                const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count });
                assert.equal(pages.free(), count, `count ${count}, round ${round}: all free`);
                for (let k = 0; k < count; k++)
                {
                    assert.notEqual(pages.take(), null,
                        `count ${count}, round ${round}: page ${k}`);
                }
                assert.equal(pages.take(), null);
            }
        }
    });

test('two threads over one account never take one page, and grow the memory once for both',
    async()=>{
        const count = 2048;
        const memory = memoryOf(count);
        const source = `
            const { workerData, parentPort } = require('node:worker_threads');
            import(workerData.url).then(({ openPages, openIdentities })=>{
                const identity = openIdentities(workerData.ids).join();
                const pages = openPages({ identity, memory: workerData.memory, at: 0, first: 1,
                    count: workerData.count });
                const got = [];
                for (let k = 0; ; k++)
                {
                    const run = k % 7 === 0;
                    const one = run ? pages.takeRun(3) : pages.take();
                    if (one === null) break;
                    for (let p = 0; p < (run ? 3 : 1); p++) got.push(one.page + p);
                }
                parentPort.postMessage(got);
            });`;
        const url = new URL('./index.js', import.meta.url).href;
        const runs = await Promise.all([0, 1].map(()=>new Promise((resolve, reject)=>{
            const worker = new Worker(source, { eval: true, workerData: { url, memory, count,
                ids: idsWhere } });
            worker.once('message', resolve);
            worker.once('error', reject);
        })));
        const all = /** @type {number[][]} */ (runs).flat();
        assert.equal(new Set(all).size, all.length, 'no page twice');
        assert.ok(all.length >= count - 4, `nearly every page given: ${all.length}`);
        assert.equal(memory.buffer.byteLength, (Math.max(...all) + 1) * PAGE_BYTES,
            'grown to the highest page given, once');
    });

test('a keeper on the pages: its cache lies in the memory\'s pages beside a machine\'s, the'
    + ' memory as long as both', async()=>{
    const count = 256;
    const memory = memoryOf(count);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count });
    // What a machine takes first, as its RAM's frames.
    const program = Array.from({ length: 32 }, ()=>/** @type {any} */ (pages.take()).page);
    const keeper = await openKeeper({ budget: 4 << 20, segmentBytes: 1 << 20, disk: null,
        memory: pageArena(memory, pages) });
    assert.equal(keeper.shared.memory, memory, 'one memory, no buffer of the keeper\'s own');
    const reader = createReader({ shared: keeper.shared, keeper: { ownThread: true,
        reserve: keeper.reserve, raise: name=>keeper.raise(name),
        raiseLater: name=>{
            keeper.raise(name);
        },
        drop: name=>{
            keeper.drop(name);
        } } });
    const body = Uint8Array.from({ length: 200_000 }, (_, i)=>(i * 7) & 255);
    assert.equal(reader.put('blocks/1', body), true);
    assert.deepEqual(reader.with('blocks/1', view=>view.slice()), body, 'read where it lies');
    const taken = Array.from({ length: count }, (_, k)=>k + 1).filter(page=>pages.taken(page));
    assert.ok(taken.length > program.length, 'the keeper\'s pages in the same account');
    const past = memory.buffer.byteLength / PAGE_BYTES - (Math.max(...taken) + 1);
    assert.ok(past >= 0 && past < 16, `${past} pages past the highest either took`);
    // The machine takes more, below the keeper's segment, which lies high to grow
    // into the pages above it: the body still reads.
    const later = /** @type {any} */ (pages.takeRun(8)).page;
    assert.ok(later < Math.max(...taken) && !taken.includes(later));
    assert.deepEqual(reader.with('blocks/1', view=>view.slice()), body);
    keeper.close();
});

/**
 * A reader over `keeper` in this thread, its calls the keeper's own.
 *
 * @param {import('./keeper.js').Keeper} keeper
 */
const readerOf = keeper=>createReader({ shared: keeper.shared, keeper: { ownThread: true,
    reserve: keeper.reserve, raise: name=>keeper.raise(name),
    raiseLater: name=>{
        keeper.raise(name);
    },
    drop: name=>{
        keeper.drop(name);
    } } });

// Measured before: a 70 000-byte body's own segment held 128 KiB of pages and was
// counted 72 KiB, a 16 KiB shared segment held a page and was counted 16 KiB, each
// control range held a page and was counted 4 KiB.
test('a keeper on the pages counts every range it takes as the pages it holds', async()=>{
    const count = 512;
    const memory = memoryOf(count);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count });
    const keeper = await openKeeper({ budget: 16 << 20, segmentBytes: 16 << 10, disk: null,
        memory: pageArena(memory, pages) });
    const reader = readerOf(keeper);
    const held = ()=>(count - pages.free()) * PAGE_BYTES;
    const counted = ()=>{
        const figures = keeper.figures();
        assert.equal(figures.account.kinds.cache.bytes, figures.segmentBytes,
            'the account holds what the segments count');
        return figures.segmentBytes + figures.indexBytes;
    };
    assert.equal(counted(), held(), 'the index and the account alone');
    assert.equal(reader.put('own', new Uint8Array(70000)), true);
    assert.equal(counted(), held(), 'an own segment of a body not a page long');
    for (let k = 0; k < 6; k++)
    {
        assert.equal(reader.put(`small/${k}`, new Uint8Array(3000)), true);
    }
    assert.equal(counted(), held(), 'shared segments smaller than a page');
    // Records past the first chunk, the names and the table grown.
    for (let k = 0; k < 5000; k++)
    {
        assert.equal(reader.put(`name/${'x'.repeat(40)}/${k}`, new Uint8Array(1)), true);
    }
    assert.ok(keeper.figures().indexBytes > 4 * PAGE_BYTES, 'the index took ranges more');
    assert.equal(counted(), held(), 'the record chunks and the names');
    assert.equal(reader.put('own', new Uint8Array(5000)), true, 'the own body rewritten smaller');
    assert.equal(counted(), held(), 'an own segment made smaller');
    keeper.drop('own');
    for (let k = 0; k < 6; k++)
    {
        keeper.drop(`small/${k}`);
    }
    keeper.sweep();
    assert.equal(counted(), held(), 'segments let go of');
    keeper.close();
});

test('a thread that ends holding pages it took and had not placed: gone gives them back', async()=>{
    const count = 16;
    const memory = memoryOf(count);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count });
    const source = `
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.url).then(({ openPages, openIdentities })=>{
                const identity = openIdentities(workerData.ids).join();
            const pages = openPages({ identity, memory: workerData.memory, at: 0, first: 1,
                count: 16 });
            const one = pages.take();
            const run = pages.takeRun(3);
            pages.placed(run.page, 1);
            parentPort.postMessage({ id: pages.id, one: one.page, run: run.page });
            // Between the take and its placing, for good: a thread terminated there.
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        });`;
    const worker = new Worker(source, { eval: true, workerData: { memory, ids: idsWhere,
        url: new URL('./index.js', import.meta.url).href } });
    const said = /** @type {{ id: number, one: number, run: number }} */ (
        await new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        }));
    await worker.terminate();
    assert.equal(pages.free(), count - 4);
    assert.equal(pages.figures().unplaced, 3, 'the one, and two of the run not placed');
    assert.equal(pages.gone(said.id), 3);
    assert.equal(pages.free(), count - 1, 'the page it placed stays its owner\'s');
    assert.equal(pages.taken(said.run), true);
    assert.equal(pages.taken(said.one), false);
    assert.deepEqual(pages.figures(), { refused: null, touched: 4, touchedFree: 3, roomTouched: 0,
        lockedBy: 0, locksBroken: 0, reclaimed: 3,
        unplaced: 0, demand: 0, spaces: 0, held: 0, committed: 0, limit: 0,
        floor: 0, cached: 0, floorLacks: 0, floorStops: 0,
        runsGaveWay: 0, runsOverdue: 0,
        longWaits: { times: 0, ms: 0, longest: null } });
    assert.throws(()=>pages.gone(pages.id), /not another's/);
    assert.throws(()=>pages.placed(said.run), /not taken by opening/);
});

test('pages given at every step of a gone leave no page hidden', ()=>{
    // gone makes the hints again from the words while others take and give: a
    // page given between its word read and its bit written must not stay marked.
    const count = 8;
    const names = /** @type {const} */ (['load', 'store', 'or', 'and', 'compareExchange',
        'exchange', 'add', 'sub']);
    /** @type {Record<string, Function>} */
    const real = Object.fromEntries(names.map(name=>[name, /** @type {any} */ (Atomics)[name]]));
    for (let living = 0; living < count; living++)
    {
        // Grown in full first: the views opened over it keep the buffer it had.
        const memory = new WebAssembly.Memory({ initial: count + 1, maximum: count + 1,
            shared: true });
        const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count });
        const other = openPages({ identity: identity(), memory, at: 0, first: 1, count });
        const ended = openPages({ identity: identity(), memory, at: 0, first: 1, count });
        for (let k = 0; k < count; k++)
        {
            (k % 2 === 0 ? other : ended).take();
        }
        let inside = false;
        let step = 0;
        for (const name of names)
        {
            /** @type {any} */ (Atomics)[name] = (/** @type {any[]} */ ...args)=>{
                const answer = real[name](...args);
                if (!inside && isBufferOf(memory, args[0].buffer))
                {
                    inside = true;
                    // The living opening's turn: the page whose word gone just read
                    // as the living one's, given back - each look at a word in turn,
                    // the `living`-th on. (A take after would take it again and hide
                    // a hint left wrong.)
                    const page = 1 + args[1];
                    if (name === 'load' && answer === other.id && args[0].length === count
                        && other.takerOf(page) === other.id && step++ % 2 === living % 2
                        && step > living)
                    {
                        other.give(page);
                    }
                    inside = false;
                }
                return answer;
            };
        }
        try
        {
            pages.gone(ended.id);
        }
        finally
        {
            Object.assign(Atomics, real);
        }
        let taken = 0;
        for (let page = 1; page <= count; page++)
        {
            taken += pages.taken(page) ? 1 : 0;
        }
        assert.equal(pages.free(), count - taken, `from ${living}: the hints say the words`);
        while (pages.take() !== null)
        {
            taken++;
        }
        assert.equal(taken, count, `from ${living}: every free page takeable`);
    }
});

test('a thread that ends holding the grow lock: gone breaks it, its holder named meanwhile',
    ()=>{
        const memory = memoryOf(8);
        const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
        const dead = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
        // What a thread terminated inside `memory.grow` leaves: the lock its id.
        Atomics.store(new Int32Array(memory.buffer, 0, 1), 0, dead.id);
        assert.equal(pages.figures().lockedBy, dead.id);
        assert.equal(pages.gone(dead.id), 0);
        assert.equal(pages.figures().locksBroken, 1);
        assert.equal(pages.take()?.page, 1, 'a take that grows the memory goes on');
    });

test('an account has as many spaces of frames as it was made for: chosen at its making, every'
    + ' opening saying the same, one more refused loudly', ()=>{
    const memory = memoryOf(8);
    assert.equal(pagesAccountBytes({ count: 8, spaces: 2 }), (660 + 4 * 2 + 2 * 1 + 8) * 4);
    assert.equal(pagesAccountBytes({ count: 8, spaces: 2, room: 40 }),
        (660 + 4 * 2 + 2 * 2 + 8 + 2 * 40) * 4,
        'a taker and a charge a page of room');
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8,
        spaces: 2 });
    assert.equal(pages.spaces, 2);
    pages.joinSpace();
    pages.joinSpace();
    assert.throws(()=>pages.joinSpace(), /all 2 spaces of frames/);
    assert.throws(()=>openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 }),
        /words for 2 spaces, not 64/);
    assert.throws(()=>openPages({ identity: identity(), memory, at: 0, first: 1, count: 8,
        spaces: 0 }), RangeError);
});

test('a space past the account\'s, or no whole number, is refused by every call that names one,'
    + ' and nothing past the spaces\' words is written', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 64, shared: true });
    const pages = openPages({ memory, at: 0, first: 1, count: 8, identity: identity(), spaces: 2 });
    const before = new Int32Array(memory.buffer).slice();
    // A whole number up to the spaces' places with every epoch: one of an epoch the word
    // has not (2, the first word's epoch 1) names no space and writes nothing either.
    for (const space of [2 ** 31 - 2, -1, 1.5, NaN])
    {
        assert.throws(()=>pages.commit(space, 1), /pages: a space/);
        assert.throws(()=>pages.hold(space, 1), /pages: a space/);
        assert.throws(()=>pages.endSpace(space), /pages: a space/);
        assert.throws(()=>pages.heldBy(space), /pages: a space/);
    }
    assert.equal(pages.commit(2, 1), false);
    pages.hold(2, 1);
    pages.endSpace(2);
    assert.equal(pages.heldBy(2), 0);
    assert.deepEqual(new Int32Array(memory.buffer), before, 'nothing written');
});

test('a space ending and a commit to it, whatever the order and wherever the ender stops: a'
    + ' space ended holds no charge, and none is added to it', ()=>{
    const real = Atomics.exchange;
    const realStore = Atomics.store;
    const stopped = new Error('stopped');
    try
    {
        for (let stop = 0; stop < 8; stop++)
        {
            const memory = memoryOf(8);
            const ids = tableOf(4, 5);
            const ender = openPages({ identity: ids.join(), memory, at: 0, first: 1, count: 8 });
            const other = openPages({ identity: ids.join(), memory, at: 0, first: 1, count: 8 });
            const space = ender.joinSpace();
            ender.joined(space);
            assert.equal(ender.commit(space, 3), true);
            // The ender stops after `stop` stores and exchanges to the account, as a
            // thread terminated there: what it holds stays held.
            let left = stop;
            const words = new Int32Array(memory.buffer);
            /** @param {Function} op */
            const stopping = op=>(/** @type {any} */ view, /** @type {any[]} */ ...rest)=>{
                if (isBufferOf(memory, view.buffer) && left-- === 0)
                {
                    throw stopped;
                }
                return op(view, ...rest);
            };
            Atomics.exchange = stopping(real);
            Atomics.store = stopping(realStore);
            try
            {
                ender.endSpace(space);
            }
            catch (e){
                assert.equal(e, stopped);
            }
            finally
            {
                Atomics.exchange = real;
                Atomics.store = realStore;
            }
            ids.fence(ender.id);
            const charged = other.commit(space, 1);
            // The space's word, at its place among the spaces' words.
            const ended = Atomics.load(words, bindingJournal(0) + space % 64) === 0;
            if (ended)
            {
                assert.deepEqual([charged, other.figures().committed], [false, 0],
                    `stopped at ${stop}: an ended space charged nothing`);
            }
        }
    }
    finally
    {
        Atomics.exchange = real;
        Atomics.store = realStore;
    }
});

test('an ended space is charged or held by no call: commit, commitNow, hold and holdNow leave it'
    + ' ended with nothing', ()=>{
    const memory = memoryOf(8);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
    const space = pages.joinSpace();
    pages.joined(space);
    pages.hold(space, 2);
    assert.equal(pages.commit(space, 3), true);
    pages.endSpace(space);
    const words = new Int32Array(memory.buffer);
    /** The space's word and the account's charge. */
    const state = ()=>[Atomics.load(words, 21 + space % 64), pages.figures().committed];
    assert.deepEqual(state(), [0, 0], 'ended');
    assert.equal(pages.commit(space, 1), false);
    pages.commitNow(space, 4);
    pages.hold(space, 1);
    pages.holdNow(space, 5);
    assert.deepEqual(state(), [0, 0], 'still ended, nothing charged or held');
    const next = pages.joinSpace();
    assert.deepEqual([next % 64, next === space], [space % 64, false],
        'the word free for the next space, which another names');
    assert.deepEqual([pages.heldBy(next), pages.figures().committed], [0, 0], 'with nothing');
});

test('a mark is an int32 from -2 to -(2^31 - 2^16) in placed and retake: one past it is refused,'
    + ' nothing changed; below it a frame\'s page, naming its space, no owner\'s mark', ()=>{
    const memory = memoryOf(8);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
    const { page } = /** @type {{ page: number }} */ (pages.take());
    const before = pages.figures().unplaced;
    for (const mark of [-3e9, -(2 ** 31) - 1, -(2 ** 31 - 2 ** 16) - 1, 0, 1, -1.5, NaN])
    {
        assert.throws(()=>pages.placed(page, 1, mark), /pages: a mark's size/);
        assert.throws(()=>pages.retake(page, mark), /pages: a mark's size/);
    }
    assert.throws(()=>pages.retake(page, FRAMED), /pages: a mark's size/, 'FRAMED is no mark');
    assert.throws(()=>pages.retake(page, -1), /pages: a mark's size/, 'PLACED is no mark');
    assert.equal(pages.figures().unplaced, before, 'nothing changed');
    assert.throws(()=>pages.placed(page, 1, framedBy(64)), /pages: a mark's size/,
        'a frame of a space past the account\'s is no page word');
    pages.placed(page, 1, -(2 ** 31 - 2 ** 16));
    assert.equal(pages.retake(page, -(2 ** 31 - 2 ** 16)), true, 'the least mark taken back');
    pages.give(page);
    const framed = /** @type {{ page: number }} */ (pages.take()).page;
    pages.placed(framed, 1, framedBy(5));
    assert.deepEqual([pages.framed(framed), pages.framer(framed), pages.markOf(framed)],
        [true, 5, 0]);
    pages.give(framed);
    assert.equal(pages.framer(framed), -1, 'a page free names no space');
});

test('only endSpace ends a space: a hold or holdNow below nothing is a RangeError, the space'
    + ' left as it was', ()=>{
    const memory = memoryOf(8);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
    const space = pages.joinSpace();
    pages.joined(space);
    pages.hold(space, 2);
    assert.throws(()=>pages.hold(space, -3), new RegExp(`space ${space} holds 2 pages, not -1`));
    assert.throws(()=>pages.holdNow(space, -1), new RegExp(`space ${space} holds 2 pages`));
    assert.equal(pages.heldBy(space), 2, 'as it was');
    pages.hold(space, -2);
    assert.equal(pages.heldBy(space), 0);
    assert.throws(()=>pages.hold(space, -1), /more let go of than it held/);
    assert.notEqual(pages.joinSpace(), space, 'still open: not handed to another');
    assert.equal(pages.commit(space, 1), true, 'and charged as one open');
});

test('a count held or charged is an int32: a fraction, Infinity or one past it is refused, and'
    + ' an arena\'s mark is checked as it is made, before any take', ()=>{
    const memory = memoryOf(8);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
    const space = pages.joinSpace();
    pages.joined(space);
    pages.hold(space, 2);
    for (const value of [1.5, Infinity, -Infinity, NaN, 2 ** 31])
    {
        assert.throws(()=>pages.hold(space, value), /a count of pages held/);
        assert.throws(()=>pages.holdNow(space, value), /a count of pages held|past an int32/);
        assert.throws(()=>pages.commit(space, value), /a count of frames/);
        assert.throws(()=>pages.uncommit(space, value), /a count of frames/);
        assert.throws(()=>pages.commitNow(space, value), /a count of frames/);
    }
    assert.throws(()=>pages.hold(space, 2 ** 31 - 2), /past an int32/);
    assert.equal(pages.heldBy(space), 2, 'as it was');
    assert.equal(pages.commit(space, 1), true, 'still open and charged');
    const free = pages.free();
    for (const mark of [0, 1, -1.5, -(2 ** 31) - 1])
    {
        assert.throws(()=>pageArena(memory, pages, mark), /an arena's mark's size/);
    }
    assert.equal(pages.free(), free, 'no page taken');
});

test('a keeper on the pages holds the pages its bodies reach, not a whole segment: a small'
    + ' body a page, and a segment whose next page a machine took grows into another', async()=>{
    const count = 512;
    const memory = memoryOf(count);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count });
    const keeper = await openKeeper({ budget: 64 << 20, disk: null,
        memory: pageArena(memory, pages) });
    const reader = readerOf(keeper);
    const free = pages.free();
    assert.equal(reader.put('small', new Uint8Array(512)), true);
    assert.equal(keeper.figures().segmentBytes, PAGE_BYTES,
        'one page of a segment for a body of 512 bytes, not 16 MiB');
    // Beside it, what the keeper keeps of the segment (its room lists): a few pages.
    assert.ok(free - pages.free() <= 6, `pages held: ${free - pages.free()}`);
    // A machine takes the page right after it: the segment cannot grow in place. Its
    // segment lies high, above the lowest pages a machine takes first.
    const top = Array.from({ length: count }, (_, k)=>k + 1).filter(page=>pages.taken(page)).pop();
    const machine = /** @type {any} */ (pages.takeAt(/** @type {number} */ (top) + 1, 1)).page;
    const before = pages.free();
    assert.equal(reader.put('large', new Uint8Array(3 << 20)), true, 'placed all the same');
    // 48 pages of the body, and the new segment's room lists beside it: those of its
    // first 4 MiB, its block.
    const lists = Math.ceil(buddyBytes(4 << 20) / PAGE_BYTES);
    assert.ok(before - pages.free() <= 48 + lists,
        `pages it reaches only: ${before - pages.free()}`);
    for (let k = 0; k < 40; k++)
    {
        assert.equal(reader.put(`more/${k}`, new Uint8Array(60_000)), true);
    }
    const figures = keeper.figures();
    assert.equal(figures.account.kinds.cache.bytes, figures.segmentBytes);
    assert.equal(figures.segmentBytes + figures.indexBytes, (count - pages.free() - 1)
        * PAGE_BYTES, 'the budget counts every page the keeper holds, and no more');
    assert.deepEqual(reader.with('small', view=>view.length), 512);
    pages.give(machine);
    keeper.close();
});

test('an arena\'s extend that cannot place what it took gives it back; a keeper whose segment is'
    + ' no longer than a page holds that page from its take', async()=>{
    const memory = memoryOf(64);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 64 });
    const arena = pageArena(memory, pages);
    const at = arena.take(PAGE_BYTES);
    const free = pages.free();
    const placed = pages.placed;
    pages.placed = ()=>{
        throw new Error('the account refused');
    };
    assert.throws(()=>arena.extend(at, PAGE_BYTES, 3 * PAGE_BYTES), /the account refused/);
    pages.placed = placed;
    assert.equal(pages.free(), free, 'the pages it took given back');
    assert.equal(arena.extend(at, PAGE_BYTES, 3 * PAGE_BYTES), true);
    arena.give(at, 3 * PAGE_BYTES);
    const keeper = await openKeeper({ budget: 4 << 20, segmentBytes: 16 << 10, disk: null,
        memory: pageArena(memory, pages) });
    const reader = readerOf(keeper);
    assert.equal(reader.put('small', new Uint8Array(3000)), true);
    const figures = keeper.figures();
    assert.equal(figures.segmentBytes, PAGE_BYTES, 'a segment of 16 KiB holds its page');
    keeper.close();
});

test('a run aligned coarser than a page starts on a page that is aligned already: one free page'
    + ' so aligned is enough, no slack around it asked for', ()=>{
    const memory = memoryOf(8);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 6 });
    for (let k = 0; k < 6; k++)
    {
        assert.notEqual(pages.take(), null);
    }
    pages.give(4);
    const arena = pageArena(memory, pages);
    assert.equal(arena.take(PAGE_BYTES, 2 * PAGE_BYTES), 4 * PAGE_BYTES, 'page 4, two-aligned');
    pages.give(3);
    assert.equal(arena.take(PAGE_BYTES, 2 * PAGE_BYTES), -1, 'page 3 is not two-aligned');
    assert.equal(pages.takeRun(1, 4), null);
    assert.deepEqual(pages.takeRun(1, 3)?.page, 3);
});

test('the gone of one opening leaves the pages another took and places meanwhile counted right:'
    + ' a repair moves only the count of the opening it repairs', ()=>{
    const memory = memoryOf(8);
    const table = tableOf(4);
    const a = table.join();
    const b = table.join();
    const pagesA = openPages({ identity: a, memory, at: 0, first: 1, count: 6 });
    // B's opening the one that repairs A: a second would count again after.
    const pagesB = openPages({ identity: b, memory, at: 0, first: 1, count: 6 });
    assert.notEqual(pagesA.take(), null);
    const taken = /** @type {{ page: number }} */ (pagesB.take());
    assert.equal(pagesB.figures().unplaced, 2);
    const load = Atomics.load;
    // B places its page the moment the repair of A has looked at it, and
    // looked again: its word read in the takers, a word a page (their view on the
    // grown memory's buffer), as far as a repair reads it.
    let seen = 0;
    /** @type {any} */ (Atomics).load = (/** @type {any[]} */ ...args)=>{
        const word = /** @type {any} */ (load)(...args);
        if (word === b.id && args[0].length === 6 && ++seen === 2)
        {
            Atomics.load = load;
            pagesB.placed(taken.page);
        }
        return word;
    };
    try
    {
        table.gone(a.id);
    }
    finally
    {
        Atomics.load = load;
    }
    assert.equal(pagesB.figures().unplaced, 0, 'A\'s given back, B\'s placed: none unplaced');
});

test('a taker that is no space asks the demand once, its own part of it off after; the'
    + ' takers\' part never more than the demand, so one gone with its want in it is met', ()=>{
    const memory = memoryOf(8);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
    const refused = ()=>'no page';
    assert.equal(pages.withRoom(1, ()=>pages.take(), refused)?.page, 1, 'a page free: taken');
    while (pages.take() !== null)
    {
        // Every page taken.
    }
    assert.throws(()=>pages.withRoom(1, ()=>pages.take(), refused),
        (/** @type {any} */ e)=>e.why === 'none' && e instanceof RangeError
            && String(e) === 'RoomRefused: no page; no space of frames holds a page to give');
    assert.equal(pages.demand(), 0, 'nothing asked where no space could give');
    // A space holding pages, wanting 5 of others itself: the taker's wait runs out.
    const space = pages.joinSpace();
    pages.joined(space);
    pages.hold(space, 4);
    pages.want(5);
    const started = performance.now();
    assert.throws(()=>pages.withRoom(1, ()=>pages.take(), refused),
        (/** @type {any} */ e)=>e.why === 'timed-out' && e instanceof RangeError
            && saidOf(e) === 'RoomRefused: no page;'
                + ' 1 page asked of the spaces of frames, none given in 1000 ms (waited N ms,'
                + ' no step of a giver; 6 wanted, 0 on the way, 0 the keeper may give)');
    assert.ok(performance.now() - started >= 990, 'waited its second');
    assert.deepEqual([pages.demand(), pages.takersDemand()], [5, 0], 'the space\'s want stays');
    // A taker's part left behind, as its thread ended in the wait leaves it: the demand
    // and the takers' word (the account's sixth) moved as `withRoom` moves them.
    pages.want(3);
    Atomics.add(new Int32Array(memory.buffer, 0, 8), 5, 3);
    assert.equal(pages.takersDemand(), 3);
    assert.equal(pages.met(7), 7);
    assert.deepEqual([pages.demand(), pages.takersDemand()], [1, 1]);
    assert.equal(pages.met(4), 1);
    assert.deepEqual([pages.demand(), pages.takersDemand()], [0, 0]);
});

test('a take that rings the room bell at every refusal (a range given back as it fails) still'
    + ' ends at its deadline: the ring is no room, never a loop with no end', ()=>{
    const memory = memoryOf(8);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
    while (pages.take() !== null)
    {
        // Every page taken.
    }
    const space = pages.joinSpace();
    pages.joined(space);
    pages.hold(space, 4);
    const started = performance.now();
    assert.throws(()=>pages.withRoom(1, ()=>{
        // Past its deadline and still asking: the loop with no end.
        assert.ok(performance.now() - started < 3000, 'looped');
        pages.ringRoom();
        return null;
    }, ()=>'no page'), (/** @type {any} */ e)=>e.why === 'timed-out');
    assert.deepEqual([pages.demand(), pages.takersDemand()], [0, 0]);
});

test('a run not found among the pages free is asked of the spaces as a run, not as pages, and let'
    + ' go of after; one longer than the pages free and the frames\' together is refused at once',
()=>{
    const memory = memoryOf(8);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
    while (pages.take() !== null)
    {
        // Every page taken.
    }
    const space = pages.joinSpace();
    pages.joined(space);
    pages.hold(space, 4);
    // Pages 1, 3 and 5 free: three pages, no run of two.
    for (const page of [1, 3, 5])
    {
        pages.give(page);
    }
    /** @type {number[][]} */
    const seen = [];
    assert.throws(()=>pages.withRoom(3, ()=>{
        seen.push([pages.demand(), pages.run()?.length ?? 0]);
        return pages.takeRun(3);
    }, ()=>'no run'), (/** @type {any} */ e)=>e.why === 'timed-out' && saidOf(e) === 'RoomRefused: no run; a run of 3 pages'
            + ' asked of the spaces of frames, not made in 1000 ms (waited N ms, no step of a'
            + ' giver; 0 wanted, 0 on the way, 0 the keeper may give)');
    assert.deepEqual(seen[0], [0, 0], 'nothing asked before the first take');
    assert.ok(seen.length > 1 && seen.slice(1).every(([demand, run])=>demand === 0 && run === 3),
        'the run asked, no page of the demand');
    assert.equal(pages.run(), null, 'let go of after');
    const started = performance.now();
    assert.throws(()=>pages.withRoom(8, ()=>pages.takeRun(8), ()=>'no run'),
        (/** @type {any} */ e)=>e.why === 'short' && String(e) === 'RoomRefused: no run; 3'
            + ' pages free, 4 in the spaces\' frames and 0 the keeper may give, fewer than the'
            + ' run of 8');
    assert.ok(performance.now() - started < 100, 'at once');
    assert.deepEqual([pages.demand(), pages.run()], [0, null]);
});

test('a run asked and chosen is kept for it: its pages given back are free, taken by no take but a'
    + ' run of exactly them, which lets the ask go; its asker gone lets it go too', ()=>{
    const memory = memoryOf(8);
    const ids = openIdentities({ memory: new SharedArrayBuffer(identitiesBytes({ count: 2 })),
        at: 0,
        count: 2 });
    const asker = openPages({ identity: ids.join(), memory, at: 0, first: 1, count: 8 });
    const other = openPages({ identity: ids.join(), memory, at: 0, first: 1, count: 8 });
    while (other.take() !== null)
    {
        // Every page taken, by the other.
    }
    const generation = asker.askRun(2);
    assert.ok(generation !== 0);
    assert.equal(other.askRun(3), 0, 'one run asked at a time');
    assert.deepEqual(other.run(), { length: 2, page: -1, generation, floor: 1,
        toKeeper: false });
    assert.equal(other.chooseRun(generation, 4), 4);
    assert.equal(other.chooseRun(generation, 6), 4, 'chosen once: the first choice stands');
    for (const page of [2, 4, 5])
    {
        other.give(page);
    }
    assert.equal(other.free(), 1, 'the run kept is no page free to others');
    assert.equal(other.take()?.page, 2, 'a page past it taken, not one of it');
    assert.equal(other.take(), null);
    assert.equal(other.takeAt(5, 1), null, 'an adjacent take refused in it');
    assert.equal(other.takeRun(1), null, 'a run of another length refused in it');
    assert.ok(asker.runAsks(generation));
    assert.equal(asker.takeRun(2)?.page, 4, 'the run taken whole');
    assert.equal(asker.runAsks(generation), false, 'its take let the ask go');
    assert.equal(asker.run(), null);
    // Asked again, chosen, and its asker said gone: let go of, its pages free to all.
    asker.give(4);
    asker.give(5);
    const again = asker.askRun(2);
    other.chooseRun(again, 4);
    assert.equal(other.take(), null);
    other.gone(asker.id);
    assert.equal(other.run(), null);
    assert.equal(other.take()?.page, 4);
});

test('a page placed with no mark is taken back by retake with none: one marked, taken or free is'
    + ' not, nothing changed', ()=>{
    const memory = memoryOf(8);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
    const plain = /** @type {{ page: number }} */ (pages.take()).page;
    const marked = /** @type {{ page: number }} */ (pages.take()).page;
    const taken = /** @type {{ page: number }} */ (pages.take()).page;
    pages.placed(plain);
    pages.placed(marked, 1, -5);
    assert.equal(pages.retake(marked), false, 'placed with a mark: another owner\'s');
    assert.equal(pages.retake(taken), false, 'taken, not placed');
    assert.equal(pages.retake(7), false, 'free');
    assert.equal(pages.markOf(marked), -5);
    assert.equal(pages.retake(plain), true);
    assert.equal(pages.takerOf(plain), pages.id, 'this opening\'s again: its gone gives it back');
    for (const page of [plain, marked, taken])
    {
        pages.give(page);
    }
});

for (const [call, take] of /** @type {const} */ ([
    ['take', (/** @type {any} */ pages)=>pages.take()],
    ['takeRun', (/** @type {any} */ pages)=>pages.takeRun(3)],
    ['takeAt', (/** @type {any} */ pages)=>pages.takeAt(3, 2)],
    ['reserveRun', (/** @type {any} */ pages)=>pages.reserveRun(2)],
]))
{
    test(`a ${call} whose memory must grow while a live thread holds the grow lock throws`
        + ' LockHeld and holds no page', ()=>{
        const memory = memoryOf(8);
        const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 6,
            room: 2 });
        const holder = openPages({ identity: identity(), memory, at: 0, first: 1, count: 6,
            room: 2 });
        const lock = new Int32Array(memory.buffer, 0, 1);
        Atomics.store(lock, 0, holder.id);
        assert.throws(()=>take(pages), LockHeld);
        assert.deepEqual([pages.free(), pages.figures().unplaced], [6, 0], 'every page free');
        Atomics.store(lock, 0, 0);
        assert.notEqual(take(pages), null, 'once let go of, the same call takes');
    });
}

for (const race of ['an end of its space', 'a commit of another space'])
{
    test(`a charge given back with ${race} at every step of it: no word below 0, the limit never`
        + ' passed, the charge the frames each space still backs', ()=>{
        const names = /** @type {const} */ (['load', 'store', 'compareExchange', 'add', 'sub',
            'exchange', 'or', 'and']);
        /** @type {Record<string, Function>} */
        const real = Object.fromEntries(names.map(name=>[name, /** @type {any} */ (Atomics)[name]]));
        for (let step = 1; ; step++)
        {
            const memory = memoryOf(8);
            const giving = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
            const other = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
            // Nine frames, and those no frame is promised past the RAM's eight.
            giving.setLimit(9 + SWAPPED);
            const mine = giving.joinSpace();
            giving.joined(mine);
            const theirs = other.joinSpace();
            other.joined(theirs);
            assert.equal(giving.commit(mine, 5), true);
            assert.equal(other.commit(theirs, 3), true);
            let calls = 0;
            let raced = false;
            let accepted = false;
            let peak = 0;
            for (const name of names)
            {
                /** @type {any} */ (Atomics)[name] = (/** @type {any[]} */ ...args)=>{
                    if (!raced && isBufferOf(memory, args[0].buffer) && ++calls === step)
                    {
                        raced = true;
                        Object.assign(Atomics, real);
                        if (race === 'an end of its space')
                        {
                            other.endSpace(mine);
                        }
                        else
                        {
                            // 9 at most: room for 3 once the 2 are given back, not before.
                            accepted = other.commit(theirs, 3);
                            peak = other.figures().committed;
                        }
                        for (const again of names)
                        {
                            /** @type {any} */ (Atomics)[again] = real[again];
                        }
                    }
                    return real[name](...args);
                };
            }
            try
            {
                giving.uncommit(mine, 2);
            }
            finally
            {
                Object.assign(Atomics, real);
            }
            if (!raced)
            {
                assert.ok(step > 1, 'the give back made no step to race');
                break;
            }
            const said = `${race} at step ${step}`;
            const words = new Int32Array(memory.buffer, 0, bindingJournal(0) + 2 * 64);
            const charge = (/** @type {number} */ space)=>words[bindingJournal(0) + 64
                + space % 64];
            assert.ok(charge(mine) >= 0 && charge(theirs) >= 0, `${said}: no word below 0`);
            const figures = giving.figures();
            assert.ok(figures.committed <= 9 && peak <= 9, `${said}: the limit kept`);
            if (race === 'an end of its space')
            {
                assert.deepEqual([charge(mine), charge(theirs), figures.committed], [0, 3, 3],
                    `${said}: the ended space charged nothing`);
            }
            else
            {
                assert.deepEqual([charge(mine), charge(theirs)], [3, accepted ? 6 : 3], said);
            }
        }
    });
}

test('a charge given back takes no lock; one too large, or by a thread said gone, gives back'
    + ' nothing', ()=>{
    const memory = memoryOf(8);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
    const holder = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
    const space = pages.joinSpace();
    pages.joined(space);
    assert.equal(pages.commit(space, 4), true);
    Atomics.store(new Int32Array(memory.buffer, 0, 1), 0, holder.id);
    pages.uncommit(space, 3);
    assert.equal(pages.figures().committed, 1);
    assert.throws(()=>pages.uncommit(space, 2),
        new RegExp(`space ${space} is charged 1 frames, not 2 to give back`));
    assert.equal(pages.figures().committed, 1, 'refused, nothing given back');
    pages.identity.identities.fence(pages.id);
    assert.throws(()=>pages.uncommit(space, 1), /said gone/, 'a thread said gone gives back nothing');
    assert.equal(holder.figures().committed, 1);
});

test('a space ended is named by no call again: an end again, a commit, a give back, a hold or a'
    + ' repair of it leaves the space that joined its word since as it was', ()=>{
    const memory = memoryOf(8);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8,
        spaces: 1 });
    const old = pages.joinSpace();
    pages.joined(old);
    assert.equal(pages.commit(old, 2), true);
    pages.endSpace(old);
    // An end again with the word free, then being made, then another's: nothing each time.
    pages.endSpace(old);
    const next = pages.joinSpace();
    assert.notEqual(next, old, 'the same word, another space');
    pages.endSpace(old);
    pages.joined(old);
    pages.joined(next);
    pages.hold(next, 3);
    assert.equal(pages.commit(next, 4), true);
    const before = new Int32Array(memory.buffer).slice();
    pages.endSpace(old);
    assert.equal(pages.commit(old, 1), false, 'an ended space is charged nothing');
    pages.uncommit(old, 1);
    pages.commitNow(old, 7);
    pages.hold(old, 1);
    pages.holdNow(old, 9);
    pages.joined(old);
    assert.equal(pages.heldBy(old), 0);
    assert.deepEqual(new Int32Array(memory.buffer), before, 'nothing written for the old space');
    assert.deepEqual([pages.heldBy(next), pages.figures().committed], [3, 4]);
    assert.equal(pages.commit(next, 1), true, 'the next space charged as one open');
    pages.endSpace(next);
    assert.deepEqual([pages.figures().spaces, pages.figures().committed], [0, 0]);
});

test('a gone of a live opening fences it first: refused from its next call on, its lock broken'
    + ' and counted', ()=>{
    const memory = memoryOf(8);
    // A thread stopped for good: its repair waits 5 ms for it, not the bound.
    const table = tableOf(4, 5);
    const pages = openPages({ identity: table.join(), memory, at: 0, first: 1, count: 6 });
    const other = openPages({ identity: table.join(), memory, at: 0, first: 1, count: 6 });
    // Its grow lock held as a thread inside a grow holds it.
    Atomics.store(new Int32Array(memory.buffer), 0, other.id);
    assert.equal(pages.gone(other.id), 0);
    assert.throws(()=>other.take(), Fenced);
    assert.deepEqual([pages.figures().lockedBy, pages.figures().locksBroken], [0, 1]);
});

test('a thread fenced inside a grow, broken free of the account\'s lock and the lock taken by'
    + ' another, lets go of nobody\'s lock', ()=>{
    const memory = memoryOf(8);
    const table = tableOf(4, 5);
    const pages = openPages({ identity: table.join(), memory, at: 0, first: 1, count: 6,
        room: 2 });
    const other = openPages({ identity: table.join(), memory, at: 0, first: 1, count: 6,
        room: 2 });
    const lock = new Int32Array(memory.buffer, 0, 1);
    const grow = memory.grow.bind(memory);
    // A grow of 0 asks the length; the grow of a page is made under the account's lock.
    memory.grow = (/** @type {number} */ delta)=>{
        if (delta > 0)
        {
            assert.equal(Atomics.load(lock, 0), pages.id, 'inside the account\'s lock');
            table.fence(pages.id);
            Atomics.store(lock, 0, other.id);
        }
        return grow(delta);
    };
    try
    {
        pages.take();
    }
    catch (e){
        assert.ok(e instanceof Fenced, String(e));
    }
    assert.equal(Atomics.load(lock, 0), other.id, 'the other\'s lock still its own');
});

test('an urgent put whose room the pages refuse, every page another taker\'s, waits for that'
    + ' taker to give, and where it does not, says NoRoom held, the pages\' holders named',
async()=>{
    const count = 16;
    const memory = memoryOf(count);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count });
    const keeper = await openKeeper({ budget: 4 << 20, segmentBytes: 64 << 10, disk: null,
        memory: pageArena(memory, pages) });
    const reader = createReader({ shared: keeper.shared, keeper: keeper.calls });
    // A body first: the index has its chunk of records, so a name has a record later.
    assert.equal(reader.put('first', Uint8Array.of(1)), true);
    // Another taker holds every page left: its run placed under its mark, given back by it.
    const other = openPages({ identity: identity(), memory, at: 0, first: 1, count });
    const left = other.free();
    const run = /** @type {{ page: number }} */ (other.takeRun(left));
    other.placed(run.page, left, -5);
    const body = Uint8Array.from({ length: 100_000 }, (_, i)=>i & 255);
    const before = performance.now();
    assert.throws(()=>reader.put('wanted', body, 0, { urgent: true }), e=>{
        assert.equal(/** @type {any} */ (e).reason, 'held');
        assert.match(String(e), /held by others/);
        return true;
    });
    assert.ok(performance.now() - before >= 900, 'waited for a give, a second');
    assert.equal(reader.put('wanted', body), false, 'not urgent: refused at once');
    const holders = pages.holders();
    assert.equal(holders.marks.get(-5), left, 'the taker\'s run named by its mark');
    assert.equal(holders.free, 0);
    // Given back while an urgent put waits, from another thread: the put is granted.
    const source = `
        const { workerData } = require('node:worker_threads');
        import(workerData.url).then(({ openPages, openIdentities })=>{
            const identity = openIdentities(workerData.ids).join();
            const pages = openPages({ identity, memory: workerData.memory, at: 0, first: 1,
                count: workerData.count });
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
            for (let page = workerData.page; page < workerData.page + workerData.left; page++)
            {
                pages.retake(page, -5);
                pages.give(page);
            }
        });`;
    const worker = new Worker(source, { eval: true, workerData: { memory, ids: idsWhere, count,
        page: run.page, left, url: new URL('./index.js', import.meta.url).href } });
    await new Promise(resolve=>setTimeout(resolve, 50));
    assert.equal(reader.put('wanted', body, 0, { urgent: true }), true);
    assert.deepEqual(reader.with('wanted', view=>view.slice()), body);
    await worker.terminate();
    keeper.close();
});

test('a frame page changes owner once without giving up its place', ()=>{
    const memory = memoryOf(8);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 8 });
    const { page } = /** @type {{ page: number }} */ (pages.take());
    pages.placed(page, 1, framedBy(5));
    const free = pages.free();
    for (const other of [4, -1, 5.5, 5 + 2 ** 32])
    {
        assert.equal(pages.unframe(page, other), false);
    }
    assert.equal(pages.framer(page), 5);
    assert.equal(pages.unframe(page, 5), true);
    assert.equal(pages.unframe(page, 5), false);
    assert.equal(pages.framer(page), -1);
    assert.equal(pages.free(), free);
    assert.equal(pages.retake(page), true);
    pages.give(page);
    assert.equal(pages.free(), free + 1);
});

test('an account without the shared bindings protocol cannot be opened', ()=>{
    const memory = memoryOf(8);
    const where = { memory, at: 0, first: 1, count: 8, spaces: 4, identity: identity() };
    const head = new Int32Array(memory.buffer, 0, 12);
    head[1] = 8;
    head[2] = 4;
    head[11] = 1;
    assert.throws(()=>openPages(where), WrongLayout);
    assert.equal(head[2], 4);
    head.fill(0);
    openPages(where);
    assert.ok(head[2] < 0, 'old readers reject the tagged space count');
    assert.throws(()=>openPages({ ...where, spaces: 3 }), /words for 4 spaces/);
});

test('the highest free run is found and not taken; an arena\'s range that will grow is placed at'
    + ' its bottom, the lowest run where none is longer than the range', ()=>{
    const memory = memoryOf(16);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 16 });
    pages.takeAt(6, 1);
    pages.takeAt(15, 1);
    // Free: 1 to 5, 7 to 14, 16.
    assert.equal(pages.highestRun(1), 16);
    assert.equal(pages.highestRun(3), 12);
    assert.equal(pages.highestRun(8), 7);
    assert.equal(pages.highestRun(9), null);
    assert.equal(pages.highestRun(3, 4), 12);
    assert.equal(pages.highestRun(2, 8), 8);
    assert.equal(pages.taken(12), false, 'a run found is not taken');
    const arena = pageArena(memory, pages);
    assert.equal(arena.take(PAGE_BYTES, PAGE_BYTES, 4 * PAGE_BYTES), 11 * PAGE_BYTES);
    assert.equal(arena.take(PAGE_BYTES), PAGE_BYTES, 'a range that will not grow: the lowest');
    pages.takeAt(8, 1);
    pages.takeAt(10, 1);
    pages.takeAt(13, 1);
    // Free: 2 to 5, 7, 9, 12, 14, 16 - no run of two but the first.
    assert.equal(arena.take(PAGE_BYTES, PAGE_BYTES, 2 * PAGE_BYTES), 4 * PAGE_BYTES);
    assert.equal(arena.take(2 * PAGE_BYTES, PAGE_BYTES, 8 * PAGE_BYTES), 2 * PAGE_BYTES,
        'none longer than it: the lowest');
});

test('a cache reuses shorter runs before growing memory for optional room', ()=>{
    const memory = memoryOf(256);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 256,
        floored: true });
    pages.setFloor(1);
    const arena = pageArena(memory, pages, undefined, true);
    pages.takeAt(1, 64);
    const held = memory.buffer.byteLength;
    const bytes = new Uint8Array(memory.buffer);
    bytes.fill(77, 8 * PAGE_BYTES, 14 * PAGE_BYTES);
    for (let page = 8; page < 14; page++)
    {
        pages.give(page);
    }
    const at = arena.take(2 * PAGE_BYTES, 4 * PAGE_BYTES, 64 * PAGE_BYTES);
    assert.equal(at, 8 * PAGE_BYTES, 'aligned in the six pages given back');
    assert.equal(bytes[at], 0);
    assert.equal(bytes[at + 2 * PAGE_BYTES], 77, 'the room was not taken');
    assert.ok(arena.extend?.(at, 2 * PAGE_BYTES, 4 * PAGE_BYTES));
    assert.equal(bytes[at + 2 * PAGE_BYTES], 0);
    assert.equal(arena.take(2 * PAGE_BYTES, PAGE_BYTES, 64 * PAGE_BYTES), 12 * PAGE_BYTES);
    assert.equal(memory.buffer.byteLength, held, 'even an exact fit is reused');
    assert.ok(arena.take(2 * PAGE_BYTES, PAGE_BYTES, 64 * PAGE_BYTES) >= held);
    assert.ok(memory.buffer.byteLength > held, 'the actual demand grows memory');
});

test('a cache tries another segment before growing across the end of memory', async()=>{
    for (const free of [0, 16, 17, 64])
    {
        const memory = new WebAssembly.Memory({ initial: 2048, maximum: 4097, shared: true });
        const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 4096,
            floored: true });
        pages.setFloor(1);
        const arena = pageArena(memory, pages, undefined, true);
        const keeper = await openKeeper({ budget: 8 << 20, segmentBytes: 16 << 20, disk: null,
            memory: arena });
        const reader = readerOf(keeper);
        const take = arena.take;
        // Leave the last 32 pages for the first segment after the keeper's control ranges.
        arena.take = (...args)=>{
            if (args[0] === 17 * PAGE_BYTES)
            {
                arena.take = take;
                for (let page = 1; page < 2016; page++)
                {
                    if (!pages.taken(page))
                    {
                        pages.takeAt(page, 1);
                    }
                }
            }
            return take(...args);
        };
        const first = new Uint8Array(16 * PAGE_BYTES).fill(17);
        const next = new Uint8Array(16 * PAGE_BYTES).fill(39);
        assert.ok(reader.put('part1', first));
        assert.equal(arena.take, take);
        // 15 pages left at the end. A new segment needs 16 for data, one for lists.
        for (let page = 128; page < 128 + free; page++)
        {
            pages.give(page);
        }
        assert.ok(reader.put('part2', next));
        const growth = memory.buffer.byteLength / PAGE_BYTES - 2048;
        assert.equal(growth, free === 0 ? 16 : 0, `growth with ${free} free below`);
        assert.deepEqual(reader.with('part1', view=>view.slice()), first);
        assert.deepEqual(reader.with('part2', view=>view.slice()), next);
        keeper.close();
    }
});

test('a body and its lists can use separate holes and keep the accounting exact', async()=>{
    for (const longest of [9, 16, 17])
    {
        const memory = new WebAssembly.Memory({ initial: 2048, maximum: 4097, shared: true });
        const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 4096,
            floored: true });
        pages.setFloor(1);
        const arena = pageArena(memory, pages, undefined, true);
        const keeper = await openKeeper({ budget: 8 << 20, segmentBytes: 16 << 20, disk: null,
            memory: arena });
        const reader = readerOf(keeper);
        // Warm the index, then put a taker's pages between the holes.
        assert.ok(reader.put('index', Uint8Array.of(7)));
        const held = [];
        for (let page = 1; page < 2048; page++)
        {
            if (!pages.taken(page))
            {
                assert.ok(pages.takeAt(page, 1));
                held.push(page);
            }
        }
        for (let left = 1115, page = 128; left > 0; page += longest + 1)
        {
            const size = Math.min(left, longest);
            for (let i = 0; i < size; i++)
            {
                assert.ok(held.includes(page + i));
                pages.give(page + i);
            }
            left -= size;
        }
        assert.equal(pages.figures().touchedFree, 1115);
        const body = new Uint8Array(16 * PAGE_BYTES).fill(42);
        assert.ok(reader.put('body', body));
        assert.deepEqual(reader.with('body', view=>view.slice()), body);
        assert.equal(memory.buffer.byteLength / PAGE_BYTES - 2048, longest < 16 ? 17 : 0);
        const taken = ()=>4096 - pages.free() - (held.length - 1115);
        const counted = ()=>{
            const f = keeper.figures();
            return (f.indexBytes + f.segmentBytes) / PAGE_BYTES;
        };
        assert.equal(taken(), counted());
        keeper.drop('body');
        keeper.sweep();
        assert.equal(taken(), counted());
        assert.deepEqual(reader.with('index', view=>view.slice()), Uint8Array.of(7));
        keeper.close();
    }
});

test('a free segment end joins nine adjacent pages for a larger body', async()=>{
    const memory = new WebAssembly.Memory({ initial: 2048, maximum: 4097, shared: true });
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 4096,
        floored: true });
    pages.setFloor(1);
    const arena = pageArena(memory, pages, undefined, true);
    const keeper = await openKeeper({ budget: 8 << 20, segmentBytes: 16 << 20, disk: null,
        memory: arena });
    const reader = readerOf(keeper);
    const first = new Uint8Array(8 * PAGE_BYTES).fill(13);
    const take = arena.take;
    let base = -1;
    arena.take = (...args)=>{
        const offset = take(...args);
        if (args[0] === 9 * PAGE_BYTES)
        {
            base = offset / PAGE_BYTES + 1;
        }
        return offset;
    };
    assert.ok(reader.put('first', first));
    assert.ok(reader.put('tail', first));
    assert.ok(base >= 0);
    for (let page = 1; page < 2048; page++)
    {
        if (!pages.taken(page))
        {
            pages.takeAt(page, 1);
        }
    }
    for (let page = base + 16; page < base + 25; page++)
    {
        pages.give(page);
    }
    pages.give(128);
    keeper.drop('tail');
    assert.equal(pages.highestRun(10, 1, 2047), null);
    const body = new Uint8Array(16 * PAGE_BYTES).fill(37);
    assert.ok(reader.put('body', body));
    assert.equal(memory.buffer.byteLength, 2048 * PAGE_BYTES);
    assert.deepEqual(reader.with('first', view=>view.slice()), first);
    assert.deepEqual(reader.with('body', view=>view.slice()), body);
    keeper.close();
});

test('room for a growing segment does not grow a sparse memory to its limit', ()=>{
    const memory = memoryOf(1024);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 1024 });
    const arena = pageArena(memory, pages);
    const at = arena.take(PAGE_BYTES, PAGE_BYTES, 64 * PAGE_BYTES);
    assert.ok(at >= PAGE_BYTES);
    assert.ok(memory.buffer.byteLength < 128 * PAGE_BYTES);
    assert.ok(arena.extend?.(at, PAGE_BYTES, 64 * PAGE_BYTES));
});

test('a range that grows lies inside the length a memory has, whatever that is, before it lies past'
    + ' its end; past it only a few pages are left below', ()=>{
    for (const spare of [100, 400, 700, 1024, 2048])
    {
        const memory = memoryOf(4096);
        const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 4096 });
        const arena = pageArena(memory, pages);
        arena.take(80 * PAGE_BYTES);
        const { byteLength } = memory.buffer;
        spare * PAGE_BYTES > byteLength && memory.grow(spare - byteLength / PAGE_BYTES);
        const length = memory.buffer.byteLength / PAGE_BYTES;
        const at = arena.take(4 * PAGE_BYTES, PAGE_BYTES, 256 * PAGE_BYTES) / PAGE_BYTES;
        const now = memory.buffer.byteLength / PAGE_BYTES;
        if (spare >= 400)
        {
            assert.equal(now, length, `${spare}: not grown`);
            assert.ok(at + 256 <= length, `${spare}: nor to be, as the range grows`);
            continue;
        }
        assert.ok(now <= 85 + 16 + 16, `${now} pages, of them 84 in use`);
        // A few pages taken one by one come below it; it grows meanwhile.
        for (let k = 0; k < 16; k++)
        {
            assert.ok((pages.take()?.page ?? Infinity) < at);
        }
        assert.ok(arena.extend?.(at * PAGE_BYTES, 4 * PAGE_BYTES, 256 * PAGE_BYTES));
    }
});

test('a memory grows by a step, not a page at a time, and to its very end where less is left', ()=>{
    const memory = memoryOf(101);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 100 });
    const lengths = new Set();
    for (let k = 0; k < 100; k++)
    {
        assert.notEqual(pages.take(), null, `page ${k}`);
        lengths.add(memory.buffer.byteLength);
    }
    assert.ok(lengths.size <= 8, `${lengths.size} lengths`);
    assert.equal(memory.buffer.byteLength, 101 * PAGE_BYTES);
});

test('a memory that will not grow by a step grows by what is needed', ()=>{
    const memory = memoryOf(101);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 100 });
    const { grow } = memory;
    // As an engine with no room for more than a page.
    memory.grow = function(by){
        if (by > 1)
        {
            throw new RangeError('no room');
        }
        return grow.call(this, by);
    };
    assert.notEqual(pages.take(), null);
    assert.notEqual(pages.take(), null);
});

test('the pages given ever are counted, those free again and those charged of the room too: the'
    + ' most the memory has held, which never falls', ()=>{
    const memory = memoryOf(41);
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 33, room: 8 });
    const said = ()=>{
        const { touched, touchedFree, roomTouched } = pages.figures();
        return [touched, touchedFree, roomTouched];
    };
    assert.deepEqual(said(), [0, 0, 0]);
    // The last page lies in a word of its own.
    const run = /** @type {{ page: number }} */ (pages.takeRun(33));
    assert.deepEqual(said(), [33, 0, 0]);
    pages.give(run.page + 32);
    pages.give(run.page);
    assert.deepEqual(said(), [33, 2, 0]);
    assert.equal(pages.take()?.page, run.page);
    assert.deepEqual(said(), [33, 1, 0], 'given again: touched once');
    for (let round = 0; round < 2; round++)
    {
        const at = /** @type {number} */ (pages.reserveRun(4));
        pages.placed(at, 4, -5);
        assert.equal(pages.charge(at + 1), true);
        for (let page = at; page < at + 4; page++)
        {
            pages.uncharge(page);
            pages.retake(page, -5);
            pages.give(page);
        }
        assert.deepEqual(said(), [33, 1, 1], 'charged no more, and touched for good');
        assert.equal(pages.charged(at + 1), false);
    }
});

test('the highest run is the one a walk page by page finds, whatever is taken and kept, and its'
    + ' walk says the longest there is', ()=>{
    let seed = 5;
    const random = (/** @type {number} */ most)=>{
        seed = Math.imul(seed, 1103515245) + 12345 | 0;
        return (seed >>> 8) % most;
    };
    for (let round = 0; round < 60; round++)
    {
        const count = 40 + random(120);
        const memory = memoryOf(count + 1);
        const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count });
        const taken = new Array(count).fill(false);
        for (let index = 0; index < count; index += 1 + random(round % 3 === 0 ? 40 : 6))
        {
            for (let end = Math.min(count, index + 1 + random(4)); index < end; index++)
            {
                taken[index] = pages.takeAt(index + 1, 1) !== null;
            }
        }
        // A run of free pages kept for one that asked: as taken.
        const free = taken.findIndex((_, index)=>!taken[index] && taken[index + 1] === false);
        if (round % 2 === 0 && free >= 0)
        {
            pages.chooseRun(pages.askRun(2), free + 1);
            taken.fill(true, free, free + 2);
        }
        for (const unit of [1, 4])
        {
            for (const length of [1, 2, 3, 5, 9, 33])
            {
                const limit = 1 + random(count);
                let found = null;
                let longest = 0;
                for (let end = limit, start = limit; end > 0; end = --start)
                {
                    for (; start > 0 && !taken[start - 1]; start--)
                    {
                        // Free down to there.
                    }
                    longest = Math.max(longest, end - start);
                    const page = Math.floor((1 + end - length) / unit) * unit;
                    if (page > start && end > start)
                    {
                        found = page;
                        break;
                    }
                }
                assert.equal(pages.highestRun(length, unit, limit), found);
                assert.equal(pages.longestSeen(), longest);
            }
        }
    }
});

test('homes for one space\'s frames: others take below them, then from the far end down, last of'
    + ' all its program\'s; any page there is counted as any', ()=>{
    const memory = memoryOf(201);
    const where = { memory, at: 0, first: 1, count: 200, homes: { at: 21, count: 180 },
        identity: identity() };
    const pages = openPages(where);
    assert.deepEqual([pages.homesAt, pages.homes, pages.free()], [21, 180, 200]);
    assert.throws(()=>openPages({ ...where, homes: { at: 0, count: 0 } }), /180 homes from page 21/);
    assert.throws(()=>openPages({ ...where, homes: { at: 30, count: 172 } }), RangeError);
    const space = pages.joinSpace();
    pages.joined(space);
    const other = pages.joinSpace();
    pages.joined(other);
    assert.equal(pages.homesHeld(space), false);
    assert.equal(pages.holdHomes(space), true);
    assert.equal(pages.holdHomes(other), false, 'one space\'s');
    assert.equal(pages.holdHomes(space), true, 'its own still');
    assert.equal(pages.holdHome(space), false, 'an account with homes');
    assert.equal(pages.homesAhead(), null);
    pages.homesFor(70);
    assert.deepEqual([pages.homesAhead(), pages.homesAhead()], [{ page: 21, length: 64 },
        { page: 85, length: 64 }], 'by 64 at a time');
    assert.equal(pages.homesAhead(), null, 'said once');
    pages.homesFor(10);
    assert.equal(pages.homesAhead(), null, 'never less');
    assert.deepEqual(pages.takeHome(21), { page: 21, given: [] });
    assert.equal(pages.takeHome(21), null);
    assert.throws(()=>pages.takeHome(20), RangeError);
    /** @type {(number | undefined)[]} */
    const order = [];
    for (let k = 0; k < 75; k++)
    {
        order.push(pages.takeRun(1)?.page);
    }
    assert.deepEqual(order.slice(0, 20), Array.from({ length: 20 }, (_, k)=>1 + k));
    assert.deepEqual(order.slice(20), Array.from({ length: 55 }, (_, k)=>200 - k));
    assert.equal(pages.takeRun(4)?.page, 142);
    assert.equal(pages.free(), 200 - 80);
    pages.give(150);
    pages.give(151);
    assert.equal(pages.roomToGrow(2), 150);
    assert.deepEqual([pages.roomToGrow(3), pages.roomToGrow(3, 1, true)], [null, 139]);
    assert.equal(pages.takeRun(2)?.page, 150);
    // A run chosen for its asker is had where it lies, among the program's homes too.
    const asked = pages.askRun(6);
    for (let page = 142; page < 149; page++)
    {
        pages.taken(page) && pages.give(page);
    }
    assert.ok(asked !== 0 && pages.chooseRun(asked, 142) >= 0);
    assert.equal(pages.takeRun(6)?.page, 142);
    // The space ended, the next one may have them, and how far that program reached is forgotten.
    pages.endSpace(space);
    assert.equal(pages.holdHomes(other), true);
    assert.equal(pages.homesEnd(), 21 + 22);
    assert.equal(pages.holdHomes(space), false, 'an ended space has none');
});

test('homes wanted that the cache has a page of: asked of the keeper, a word for each asker,'
    + ' answered on its thread at once, and not waited for past the time given', ()=>{
    const memory = memoryOf(101);
    const pages = openPages({ memory, at: 0, first: 1, count: 100, homes: { at: 21, count: 80 },
        identity: identity() });
    const started = performance.now();
    pages.clearHomes(30, 4, 5);
    const waited = performance.now() - started;
    assert.ok(waited >= 4 && waited < 200, `${waited} ms with no keeper`);
    assert.equal(pages.placeWanted(), null, 'taken back');
    /** @type {any[]} */
    const asked = [];
    pages.onWanted(()=>{}, ()=>{
        const place = pages.placeWanted();
        asked.push(place);
        place !== null && pages.placeCleared(place);
    });
    pages.clearHomes(40, 7, 1000);
    assert.deepEqual(asked.filter(one=>one !== null), [{ page: 40, length: 7 }]);
    assert.equal(pages.placeWanted(), null);
    // Not waited for, and nobody answers yet: each stands in a word of its own, one asked twice in
    // one, and one more than there are words is not asked.
    pages.onWanted(()=>{}, ()=>{})();
    for (const page of [30, 31, 30, 32, 33, 34, 35, 36, 37, 38])
    {
        pages.clearHomes(page, 1, 0);
    }
    const stood = [];
    for (let place = pages.placeWanted(); place !== null; place = pages.placeWanted())
    {
        stood.push(place.page);
        pages.placeCleared(place);
    }
    assert.deepEqual(stood, [30, 31, 32, 33, 34, 35, 36, 37]);
});

test('a range that grows is laid over pages given before, those the fewest of which are new; with'
    + ' homes held, beside the program', ()=>{
    for (const homes of [undefined, { at: 21, count: 580 }])
    {
        const memory = memoryOf(601);
        const pages = openPages({ memory, at: 0, first: 1, count: 600, homes,
            identity: identity() });
        if (homes !== undefined)
        {
            const space = pages.joinSpace();
            pages.joined(space);
            pages.holdHomes(space);
            pages.homesFor(64);
        }
        const arena = pageArena(memory, pages);
        /** @type {number[]} */
        const taken = [];
        for (let k = 0; k < 4; k++)
        {
            const at = arena.take(100 * PAGE_BYTES, PAGE_BYTES, 101 * PAGE_BYTES);
            taken.push(at / PAGE_BYTES);
        }
        const { touched } = pages.figures();
        arena.give(taken[1] * PAGE_BYTES, 100 * PAGE_BYTES);
        arena.give(taken[2] * PAGE_BYTES, 60 * PAGE_BYTES);
        const again = arena.take(10 * PAGE_BYTES, PAGE_BYTES, 101 * PAGE_BYTES) / PAGE_BYTES;
        assert.ok([[taken[1], 100], [taken[2], 60]].some(([at, length])=>again >= at - 1
            && again + 10 <= at + length + 1), `${again} of ${taken}`);
        const more = pages.figures().touched - touched;
        assert.ok(more <= 1, `${more} new pages`);
    }
});

test('the cache takes of its floor with no moment in which a program could have the page: neither a'
    + ' range nor one grown onto', async()=>{
    const run = await createMemory({ threads: 4, diskRoom: 0,
        memory: { hot: 256 * PAGE_BYTES, cacheFloor: 32 * PAGE_BYTES } });
    const { pages } = run;
    const arena = pageArena(run.memory, pages, undefined, true);
    const program = openPages({ memory: run.memory, at: pages.at, first: pages.first,
        count: pages.count, identity: run.identity, floored: true });
    let had = 0;
    while (program.take() !== null)
    {
        had++;
    }
    assert.ok(had > 0);
    // The program asks at the very moment the cache is about to claim, each time.
    let asked = 0;
    for (const name of /** @type {const} */ (['takeAt', 'takeRun']))
    {
        const real = /** @type {(...of: any[]) => any} */ (pages[name]);
        Object.assign(pages, { [name]: (/** @type {any[]} */ ...of)=>{
            asked++;
            assert.equal(program.take(), null, `a page of the floor, at ${name}`);
            return real(...of);
        } });
    }
    const at = arena.take(4 * PAGE_BYTES, PAGE_BYTES, 32 * PAGE_BYTES);
    assert.ok(at >= 0);
    for (let grown = 4; grown < 32; grown++)
    {
        const from = grown * PAGE_BYTES;
        assert.ok(arena.extend(at, from, from + PAGE_BYTES), `grown from ${grown}`);
        assert.equal(program.take(), null);
    }
    assert.ok(asked >= 29);
    const { cached, floorLacks } = pages.figures();
    assert.deepEqual([cached, floorLacks], [32, 0]);
    // Its floor whole, it takes no more than a program could: none is left.
    assert.equal(arena.take(PAGE_BYTES), -1);
    assert.equal(pages.figures().cached, 32);
    arena.give(at, 32 * PAGE_BYTES);
    assert.deepEqual([pages.figures().cached, program.take()], [0, null]);
    run.close();
});
