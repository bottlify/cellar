/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program's every frame calls again and again makes nothing: pages, places, spans, lends,
 * tables, stamps, charges. An object a call, at some thousands a frame, is a collection in the
 * middle of a game. What must make something, as it hands out a view, is held to that view.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { NOISE_BYTES, allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { KIND_EVICTING, KIND_WRITING, SPACE_GIVING, SPACE_KINDS, lookAtHomes }
    from './frame-words.js';
import { zeroPages } from './bytes.js';
import { createAccountMemory, openAccount, openCharge } from './account.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';
import { createMemory } from './memory.js';
import { framedBy, namedMark } from './pages.js';
import { createSeqlockMemory, openSeqlock } from './seqlock.js';
import { createStamps } from './stamps.js';
import { createTableMemory, openTable } from './table.js';

const PAGE = 65536;
const MIB = 1 << 20;

/** Each of `calls` makes at most `most` bytes. @param {Record<string, () => unknown>} calls @param {number} [most] */
const makeNothing = async(calls, most = NOISE_BYTES)=>{
    const wrong = [];
    for (const [name, call] of Object.entries(calls))
    {
        for (let warm = 0; warm < 10_000; warm++)
        {
            call();
        }
        const bytes = await bytesPerCall(call, { calls: 1000, empty: ()=>{} });
        bytes > most && wrong.push(`${name}: ${bytes.toFixed(1)} B, ${allocatedWhere(3)}`);
    }
    assert.deepEqual(wrong, []);
};
const runOf = ()=>createMemory({ memory: { hot: 64 * MIB, reserve: 16 * MIB }, threads: 6 });

test('a page and a run of pages taken into a record of the caller\'s own, and given', async()=>{
    const run = await runOf();
    const { pages } = run;
    const one = { page: 0, given: false };
    /** @type {import('./pages.js').TakenRun} */
    const many = { page: 0, given: [], count: 0 };
    /** @param {number} length */
    const back = length=>{
        for (let k = 0; k < length; k++)
        {
            pages.give(many.page + k);
        }
    };
    const take = ()=>pages.take(one);
    const none = ()=>'none';
    await makeNothing({
        'take': ()=>pages.take(one) && pages.give(one.page),
        'withRoom of a take': ()=>pages.withRoom(1, take, none) && pages.give(one.page),
        'takeAt': ()=>pages.takeAt(900, 3, many) && back(3),
        'takeRun': ()=>pages.takeRun(16, 1, 'stays', many) && back(16),
        'free, share, committedNow': ()=>pages.free() + pages.share() + pages.committedNow(),
    });
    run.close();
});

test('a take into a record answers what one without it does, and past `count` nothing is meant',
    async()=>{
        const run = await runOf();
        const { pages } = run;
        const all = pages.takeAt(900, 4);
        assert.deepEqual(all, { page: 900, given: [] });
        [901, 903].forEach(page=>pages.give(page));
        /** @type {import('./pages.js').TakenRun} */
        const into = { page: 0, given: [], count: 0 };
        assert.equal(pages.takeAt(903, 3, into), into);
        assert.deepEqual([into.page, into.count, into.given], [903, 1, [903]]);
        assert.equal(pages.takeAt(901, 1, into), into);
        assert.deepEqual([into.page, into.count, into.given[0]], [901, 1, 901]);
        assert.equal(pages.takeAt(910, 2, into), into);
        assert.deepEqual([into.page, into.count], [910, 0]);
        assert.equal(pages.takeAt(910, 2, into), null);
        // The one after with no record is its own object.
        const own = pages.takeAt(920, 1);
        assert.ok(own !== into && own?.page === 920);
        run.close();
    });

test('a place of any size and its give, named or not, a grow and a reach', async()=>{
    const run = await runOf();
    const named = { name: 'x' };
    const held = run.place(1000);
    const far = run.place(MIB, { reaching: true });
    run.reach(far, 0, 1);
    await makeNothing({
        ...Object.fromEntries([20, 256, 32 << 10, PAGE, MIB].map(bytes=>[`place ${bytes}`,
            ()=>run.give(run.place(bytes))])),
        'place, named': ()=>run.give(run.place(PAGE, named)),
        'growIfRoom': ()=>run.growIfRoom(held, 1000),
        'reach': ()=>run.reach(far, 0, 1),
    });
    run.close();
});

test('spans of one step and of many: placed, asked about, lent and given', async()=>{
    const run = await runOf();
    const to = run.identities.join().id;
    for (const spans of [run.spans(MIB), run.spans(MIB, { most: 4 * MIB })])
    {
        const held = spans.place(600);
        await makeNothing({
            'packed': ()=>spans.give(spans.place(20)),
            'whole': ()=>spans.give(spans.place(1024)),
            'spare, empty, reaches': ()=>{
                spans.spare();
                spans.empty();
                spans.reaches(held);
            },
            'lent': ()=>{
                spans.lend(held, to);
                spans.takeBack(held);
            },
        });
    }
    run.close();
});

test('a lend claimed, read, copied to a thread\'s own bytes: nothing once the same places come'
    + ' again; a room taken makes the view it hands out', async()=>{
    const run = await runOf();
    const slots = 256;
    const at = run.place(lendingBytes({ slots, stash: MIB }));
    const lending = createLendingMemory({ memory: run.memory, at, slots, stash: MIB });
    const lender = openLender(lending, {}, { identity: run.identities.join() });
    const borrower = openBorrower(lending, {}, { identity: run.identities.join() });
    const data = run.place(MIB);
    const into = new Uint8Array(PAGE);
    const pieces = { pieces: true };
    let turn = 0;
    const next = ()=>data + (turn++ & 15) * PAGE;
    await makeNothing({
        'begun and done': ()=>{
            const lend = lender.lend(next(), PAGE);
            borrower.begin(lend);
            borrower.done(lend);
        },
        'copied': ()=>borrower.copyInto(lender.lend(next(), 4096), into),
        'claimed and copied': ()=>{
            const from = next();
            const lend = lender.lend(from, PAGE, pieces);
            lender.claim(from, PAGE);
            borrower.copyInto(lend, into);
        },
        'read in part': ()=>{
            const lend = lender.lend(next(), 4096);
            borrower.begin(lend);
            borrower.readBegun(lend, 16, 4000, into, 0);
            borrower.done(lend);
        },
        'expected and read by address': ()=>{
            const from = next();
            borrower.expect(lender.lend(from, 4096));
            borrower.readInto(from, 4096, into);
            borrower.finish();
        },
    });
    const held = [lender.lend(data, 4096), lender.lend(data + PAGE, 4096)];
    assert.equal(lender.outstanding(), 2);
    assert.equal(lender.outstanding(), lender.figures().outstanding);
    await makeNothing({ 'how many are out': ()=>lender.outstanding() });
    held.forEach(lend=>borrower.borrow(lend, ()=>{}));
    assert.equal(lender.outstanding(), 0);
    await makeNothing({ 'a room': ()=>lender.dropRoom(
        /** @type {Uint8Array} */ (lender.takeRoom(4096))) }, 112);
    run.close();
});

test('a copy out of a lend is the bytes there now, whichever view it is made through', async()=>{
    const run = await runOf();
    const at = run.place(lendingBytes({ slots: 64, stash: MIB }));
    const lending = createLendingMemory({ memory: run.memory, at, slots: 64, stash: MIB });
    const lender = openLender(lending, {}, { identity: run.identities.join() });
    const borrower = openBorrower(lending, {}, { identity: run.identities.join() });
    const data = run.place(MIB);
    const into = new Uint8Array(1000);
    for (let n = 1; n < 400; n++)
    {
        // Places and lengths that share a slot of the views kept, with others between.
        const from = data + (n * 7 % 5) * 2 * PAGE + (n % 3) * 512;
        const length = 100 + n % 4 * 300;
        new Uint8Array(run.memory.buffer, from, length).fill(n);
        into.fill(0);
        borrower.copyInto(lender.lend(from, length), into);
        assert.ok(into.subarray(0, length).every(byte=>byte === (n & 255))
            && into.subarray(length).every(byte=>byte === 0), `${n}`);
    }
    run.close();
});

test('a table\'s add and set, a seqlock\'s read, a charge, and stamps marked and taken', async()=>{
    const table = openTable(createTableMemory({ rows: 4, columns: ['bytes', 'level'],
        counting: ['bytes'] }));
    const lock = openSeqlock(createSeqlockMemory({ words: 16 }));
    const charge = openCharge(openAccount(createAccountMemory({ limit: 1 << 30,
        kinds: { guest: 1 << 30 } })), 'guest');
    const run = await runOf();
    const stamps = createStamps(run);
    const watcher = stamps.watch(0, 16 * MIB);
    /** @type {number[]} */
    const changed = [];
    stamps.mark(0, 16 * MIB);
    const words = new Int32Array(16);
    let turn = 0;
    await makeNothing({
        'table': ()=>{
            table.add(turn & 3, 0, 4);
            table.add(turn & 3, 1, 3);
            table.set(turn++ & 3, 1, 5);
        },
        'seqlock': ()=>{
            lock.write(words);
            lock.read(words);
        },
        'charge': ()=>{
            charge.take(5000);
            charge.give(5000);
        },
        'stamps': ()=>{
            stamps.mark((turn++ * 40_503 & 0xfff) << 12, 4096);
            watcher.take(0, 16 * MIB, changed);
        },
    });
    run.close();
});

test('what is on its way to a taker that waits is counted with nothing made, over every space open',
    async()=>{
        const run = await runOf();
        const heads = [0, 1].map(()=>{
            const at = run.place(4096);
            run.pages.joined(run.pages.joinSpace(at));
            return at;
        });
        const words = new Int32Array(run.memory.buffer);
        heads.forEach((at, n)=>{
            words[at / 4 + SPACE_GIVING] = 3 + n;
            words[at / 4 + SPACE_KINDS + KIND_EVICTING] = 10;
            words[at / 4 + SPACE_KINDS + KIND_WRITING] = 100;
        });
        const { pages } = run;
        assert.equal(pages.coming(), 2 * 110 + 3 + 4);
        assert.deepEqual([0, 1, 2, 3].map(place=>pages.coming(place)).filter(Boolean), [113, 114]);
        await makeNothing({ 'coming': ()=>pages.coming(), 'movesAside': ()=>pages.movesAside() });
        run.close();
    });

test('every word a page can have fits 31 bits: past them Chrome makes a number at each look', ()=>{
    const words = [framedBy(0), framedBy(2 ** 16 - 1), namedMark('a'), namedMark('zzzzzz')];
    assert.deepEqual(words.filter(word=>word < -(2 ** 30) || word >= -1), []);
    assert.ok(namedMark('zzzzzz') > framedBy(2 ** 16 - 1), 'a name is no frame\'s word');
});

test('pages zeroed by their numbers are zeros, and those beside them as they were', async()=>{
    const run = await runOf();
    const at = run.place(4 * PAGE);
    const bytes = new Uint8Array(run.memory.buffer, at, 4 * PAGE).fill(7);
    zeroPages(run.memory, at / PAGE + 1, 2);
    assert.deepEqual([bytes[PAGE - 1], bytes[3 * PAGE]], [7, 7]);
    assert.ok(bytes.subarray(PAGE, 3 * PAGE).every(byte=>byte === 0));
    // Past what this thread saw of the memory when it zeroed first.
    const { page } = /** @type {{ page: number }} */ (run.pages.takeAt(1000, 1));
    new Uint8Array(run.memory.buffer, page * PAGE, PAGE).fill(7);
    zeroPages(run.memory, page, 1);
    assert.ok(new Uint8Array(run.memory.buffer, page * PAGE, PAGE).every(byte=>byte === 0));
    run.pages.give(page);
    run.close();
});

test('the run asked, answered in a record of the caller\'s own or as its length, and the look at'
    + ' the homes a run lies on, make nothing', async()=>{
    const run = await createMemory({ memory: { hot: 64 * MIB, window: 16 * MIB }, threads: 4 });
    const { pages } = run;
    const into = { length: 0, page: 0, generation: 0, toKeeper: false, floor: 0 };
    assert.deepEqual([pages.runLength(), pages.run(into), pages.run()], [0, null, null]);
    const ask = pages.askRun(16);
    pages.chooseRun(ask, pages.homesAt);
    assert.equal(pages.run(into), into);
    assert.deepEqual(into, pages.run());
    assert.deepEqual([pages.runLength(), into.length, into.page], [16, 16, pages.homesAt]);
    await makeNothing({ 'run': ()=>pages.run(into), 'runLength': ()=>pages.runLength(),
        'movesAside': ()=>pages.movesAside(), 'lookAtHomes': ()=>lookAtHomes(pages) });
    pages.dropRun();
    run.close();
});
