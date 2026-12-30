/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A range lent from one thread to another and read later in place, one state
 * edge at a time: a claim before the read stashes, during it waits, after it
 * does nothing; a slot and a room of the stash taken at the lend and given back
 * once it is done, whatever lends before it are out; a lend withdrawn counted
 * as dropped; a lend refused said so; nothing made on a lend, claim, begin or
 * done.
 */

import { isBufferOf } from './bytes.js';
import { asOnAPage, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createArena } from './arena.js';
import { IN_PIECES, IN_PLACE, LEND, LendTimedOut, createLendingMemory,
    lendingBytes, openBorrower, openLender } from './lending.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { buddyBytes } from './buddy.js';
import { CannotWait, serveWhileWaiting } from './bell.js';
import { Fenced, identitiesBytes, openIdentities } from './identity.js';
import { spaceOf, whole as spaceWhole } from './frames.fixture.js';
import { tableOf } from './identity.fixture.js';

/**
 * A lending of `slots` and `stash` in an arena's memory, and `data` bytes of
 * plain memory beside it to lend from.
 *
 * @param {number} slots @param {number} stash @param {number} [data]
 */
export const lendingOf = (slots, stash, data = 1 << 16)=>{
    const arena = createArena({ bytes: 1 << 20, most: 1 << 26 });
    const at = arena.take(lendingBytes({ slots, stash }), 64);
    const lending = createLendingMemory({ memory: arena.memory, at, slots, stash });
    const from = arena.take(data, 64);
    const bytes = ()=>new Uint8Array(arena.memory.buffer);
    // Each opening a thread of its own, as the lender and the borrower are.
    const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 16 })), at: 0, count: 16 };
    // A side these tests stop stops for good: a repair waits 5 ms for it, not
    // the second a live thread is given.
    const table = openIdentities({ ...ids, boundMs: 5 });
    /**
     * A lender as a thread of its own.
     *
     * @param {LendSource} [source] @param {number} [waitLimitMs] @param {() => void} [beforeWait]
     */
    const lenderOf = (source = {}, waitLimitMs = 10_000, beforeWait = undefined)=>{
        const identity = table.join();
        return named(openLender(lending, source, { identity, waitLimitMs, beforeWait }),
            identity.id);
    };
    /** A borrower as a thread of its own. @param {LendSource} [source] */
    const borrowerOf = (source = {})=>{
        const identity = table.join();
        return named(openBorrower(lending, source, { identity }), identity.id);
    };
    // A side opened when first asked for: a test that opens its own (a worker's,
    // a lender of another limit) finds the side free, as one opening a side holds it.
    /** @type {ReturnType<typeof lenderOf> | undefined} */
    let lender;
    /** @type {ReturnType<typeof borrowerOf> | undefined} */
    let borrower;
    return { arena, lending, from, bytes, ids, table, lenderOf, borrowerOf,
        get lender(){
            lender ??= lenderOf();
            return lender;
        },
        get borrower(){
            borrower ??= borrowerOf();
            return borrower;
        } };
};

/** @typedef {import('./lending.js').LendSource} LendSource */

/**
 * The lends `ask` answers into a kept array (a lender's `outOver`, a borrower's `over`):
 * its count of triples, the array never cut - an earlier call's numbers past them.
 *
 * @param {(into: number[]) => number} ask
 */
const lendsInto = ask=>{
    const into = Array.from({ length: 12 }, ()=>-1);
    const count = ask(into);
    assert.equal(into.length, Math.max(12, 3 * count), 'never cut: grown where it held less');
    return into.slice(0, 3 * count).filter((_, k)=>k % 3 === 0);
};
/**
 * The lends a lender's `outOver` answers, each once.
 *
 * @param {ReturnType<typeof openLender>} lender @param {number} address @param {number} length
 */
const outOverOf = (lender, address, length)=>lendsInto(into=>lender.outOver(address, length,
    into));

/** Each opening's identity, by the opening. @type {WeakMap<object, number>} */
const openings = new WeakMap();
/** `opening`, its identity kept. @template {object} T @param {T} opening @param {number} id */
const named = (opening, id)=>{
    openings.set(opening, id);
    return opening;
};
/** An opening's identity. @param {object} opening */
const idOf = opening=>/** @type {number} */ (openings.get(opening));

/** @param {Uint8Array} bytes @param {number} at @param {number} length @param {number} seed */
const fill = (bytes, at, length, seed)=>{
    for (let k = 0; k < length; k++)
    {
        bytes[at + k] = (seed + k * 7) & 255;
    }
};

/** What a borrow was handed, joined. @param {ReturnType<typeof openBorrower>} borrower @param {number} slot */
const borrowed = (borrower, slot)=>{
    /** @type {number[]} */
    const got = [];
    const ok = borrower.borrow(slot, (bytes, offset, length)=>{
        got.push(...bytes.subarray(offset, offset + length));
    });
    return ok ? Uint8Array.from(got) : null;
};

/**
 * The lends a borrower's `over` answers, newest first.
 *
 * @param {ReturnType<typeof openBorrower>} borrower @param {number} address @param {number} length
 */
const lendsOver = (borrower, address, length)=>lendsInto(into=>borrower.over(address, length,
    into));

/** @param {number} length @param {number} seed */
const expected = (length, seed)=>Uint8Array.from({ length }, (_, k)=>(seed + k * 7) & 255);

test('a claim before the read stashes: the borrower reads the bytes as lent, the lender writes'
    + ' at once', ()=>{
    const { from, bytes, lender, borrower } = lendingOf(8, 4096);
    fill(bytes(), from, 100, 1);
    const slot = lender.lend(from, 100);
    assert.equal(slot % 8, 0, 'the first slot');
    lender.claim(from + 50, 1);
    fill(bytes(), from, 100, 2);
    assert.deepEqual(borrowed(borrower, slot), expected(100, 1));
    assert.deepEqual(lender.figures(), { outstanding: 0, lent: 1, refused: 0, stashed: 1,
        waited: 0, waitedMs: 0, waitedFor: {
            read: { count: 0, ms: 0, msPeak: 0, msPeakBytes: 0 },
            room: { count: 0, ms: 0, msPeak: 0, msPeakBytes: 0 } }, timedOut: 0, lostBegins: 0,
        withdrawn: 0, dropped: 0, pieced: 0, piecedBytes: 0, roomsGivenUp: 0,
        stashMost: 512, stashLongest: 512,
        roomless: 0, idleWalks: 0, walked: 1, slotsMost: 25,
        stashFree: 4096 });
});

test('a side closed answers its last figures and refuses the rest: its place may be another\'s',
    ()=>{
        const memory = new SharedArrayBuffer(1 << 17);
        const lending = createLendingMemory({ memory, slots: 4, stash: 1 << 14, at: 0 });
        const from = 1 << 16;
        const lender = openLender(lending, { base: 0 }, { identity: undefined });
        const borrower = openBorrower(lending, {}, { identity: undefined });
        const lend = lender.lend(from, 4096);
        assert.ok(lend >= 0);
        lender.claim(from, 4096);
        borrower.close();
        lender.close();
        const [lent, read] = [lender.figures(), borrower.figures()];
        assert.equal(lent.lent, 1);
        // What another writes there: every bit word full, every count of pieces past any.
        new Uint8Array(memory, 0, from).fill(0xff);
        assert.deepEqual(lender.figures(), lent);
        assert.deepEqual(borrower.figures(), read);
        /** @type {(() => unknown)[]} */
        const calls = [()=>lender.claim(from, 1), ()=>lender.outOver(from, 1, []),
            ()=>lender.settled(lend), ()=>lender.readsInPlace(lend), ()=>lender.lend(from, 1),
            ()=>lender.withdraw(lend), ()=>lender.takeRoom(1), ()=>borrower.begin(lend),
            ()=>borrower.over(from, 1, []), ()=>lender.close()];
        for (const call of calls)
        {
            assert.throws(call, /this side is closed/, String(call));
        }
    });

test('figures of a lending whose words another wrote over come to an end', ()=>{
    const memory = new SharedArrayBuffer(1 << 17);
    const lending = createLendingMemory({ memory, slots: 4, stash: 1 << 14, at: 0 });
    const lender = openLender(lending, { base: 0 }, { identity: undefined });
    const lend = lender.lend(1 << 16, 4096);
    lender.claim(1 << 16, 4096);
    // The stashed lend's count of pieces, some four thousand million.
    const words = new Uint32Array(memory);
    words[34 + lend % 4 * 9 + 7] = 0xffffffff;
    const { outstanding } = lender.figures();
    assert.equal(outstanding, 1);
});

test('a lend not claimed is read in place; a claim after the read does nothing', ()=>{
    const { from, bytes, lender, borrower } = lendingOf(8, 4096);
    fill(bytes(), from, 100, 3);
    const slot = lender.lend(from, 100);
    assert.deepEqual(borrowed(borrower, slot), expected(100, 3));
    lender.claim(from, 100);
    assert.equal(lender.figures().stashed, 0);
    assert.equal(borrower.begin(slot), -1, 'done and given back: not lent');
    assert.equal(lender.figures().lostBegins, 1);
    const other = lender.lend(from + 200, 10);
    lender.claim(from + 100, 100);
    assert.equal(lender.figures().stashed, 0, 'a claim that overlaps nothing stashes nothing');
    assert.equal(borrower.begin(other), IN_PLACE);
    borrower.done(other);
});

test('a claim during the read waits for it, serving meanwhile; past its limit it throws and is'
    + ' counted', async()=>{
    const { lending, from, bytes, lenderOf, ids, table } = lendingOf(8, 4096);
    const lender = lenderOf({}, 300);
    fill(bytes(), from, 64, 4);
    const source = `
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.url).then(({ openBorrower, openIdentities })=>{
            const identity = openIdentities(workerData.ids).join();
            const borrower = openBorrower(workerData.lending, {}, { identity });
            borrower.begin(workerData.slot);
            parentPort.postMessage(identity.id);
            const ms = workerData.ms;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
            if (ms < 1000) borrower.done(workerData.slot);
        });`;
    let served = 0;
    const unserve = serveWhileWaiting(()=>{
        served++;
    });
    for (const ms of [100, 5000])
    {
        const slot = lender.lend(from, 64);
        const worker = new Worker(source, { eval: true, workerData: { lending, slot, ms, ids,
            url: new URL('./index.js', import.meta.url).href } });
        const id = /** @type {number} */ (await new Promise(resolve=>worker.once('message',
            resolve)));
        const started = performance.now();
        if (ms < 1000)
        {
            lender.claim(from, 64);
            assert.ok(performance.now() - started >= 50, 'waited for the read');
            assert.equal(lender.figures().waited, 1);
            assert.ok(lender.figures().waitedMs >= 45);
        }
        else
        {
            const before = lender.figures().waitedMs;
            assert.throws(()=>lender.claim(from, 64), LendTimedOut);
            assert.ok(lender.figures().waitedMs - before >= 290);
            assert.equal(lender.figures().timedOut, 1, 'said, and counted');
            const { waitedMs, waitedFor: { read, room } } = lender.figures();
            assert.deepEqual([read.count, read.ms, read.msPeakBytes, room.count],
                [2, waitedMs, 64, 0], 'both for a read');
            assert.ok(read.msPeak >= 290 && read.msPeak < waitedMs, 'the longer of them');
        }
        await worker.terminate();
        // Its thread ended: said gone, so the next worker's borrower takes the side.
        table.gone(id);
    }
    unserve();
    assert.ok(served > 0, 'the claim served while it waited');
});

test('a lend never read holds its own slot only: lends after it, read, go on for good; refused'
    + ' when the slots are full, and counted', ()=>{
    const { from, bytes, lender, borrower } = lendingOf(4, 4096, 8192);
    fill(bytes(), from, 8192, 5);
    const held = lender.lend(from, 100);
    for (let n = 0; n < 1000; n++)
    {
        const lend = lender.lend(from + 512, 512);
        assert.notEqual(lend, -1, `lend ${n} after one never read`);
        assert.equal(borrower.borrow(lend, ()=>{}), true);
    }
    assert.equal(lender.figures().refused, 0);
    assert.equal(lender.figures().outstanding, 1);
    assert.equal(lender.figures().stashFree, 4096, 'no room held by a lend not claimed');
    const more = [0, 1, 2].map(k=>lender.lend(from + 1024 * (k + 1), 4096));
    assert.ok(more.every(lend=>lend !== -1), 'lends of the whole stash each, out at once');
    assert.equal(lender.lend(from, 8), -1, 'out of slots');
    assert.equal(lender.figures().refused, 1);
    // The one never read, claimed: stashed whole; read after the range was written.
    lender.claim(from, 100);
    fill(bytes(), from, 100, 9);
    assert.deepEqual(borrowed(borrower, held), expected(100, 5));
    for (const lend of more)
    {
        assert.equal(borrower.borrow(lend, ()=>{}), true);
    }
    assert.equal(lender.figures().outstanding, 0);
    assert.equal(lender.figures().stashFree, 4096);
});

test('withdraw: a lend not read taken back and counted as dropped, not read; a begin of it after'
    + ' is lost even where its slot was lent again; one being read is not withdrawn', ()=>{
    const { from, lender, borrower } = lendingOf(4, 4096);
    const a = lender.lend(from, 64);
    assert.equal(lender.withdraw(a), true);
    assert.equal(lender.figures().dropped, 1);
    assert.equal(lender.figures().outstanding, 0);
    assert.equal(lender.figures().stashFree, 4096);
    const b = lender.lend(from + 64, 64);
    assert.equal(b % 4, a % 4, 'the slot lent again');
    assert.equal(borrower.begin(a), -1, 'the lend withdrawn is lost, not the next one read');
    assert.equal(lender.settled(a), true);
    assert.equal(lender.settled(b), false);
    assert.equal(borrower.begin(b), IN_PLACE);
    assert.equal(lender.withdraw(b), false, 'being read');
    borrower.done(b);
    assert.equal(lender.withdraw(b), false, 'done');
    const c = lender.lend(from, 64);
    lender.claim(from, 64);
    assert.equal(lender.withdraw(c), true, 'stashed, not read');
    assert.equal(lender.figures().dropped, 2);
    assert.equal(lender.figures().lostBegins, 1);
    assert.equal(lender.figures().stashFree, 4096);
});

test('a borrower gone while reading: the claim does not wait; its lends are given back', ()=>{
    const { from, lender, borrower, table } = lendingOf(8, 4096);
    const reading = lender.lend(from, 64);
    const waiting = lender.lend(from + 64, 64);
    borrower.begin(reading);
    // The host's word, through the table: every repair known here runs.
    assert.equal(table.gone(idOf(borrower)), true);
    lender.claim(from, 128);
    assert.equal(lender.figures().outstanding, 0);
    assert.throws(()=>borrower.begin(waiting), Fenced, 'the borrower said gone begins nothing');
    assert.throws(()=>borrower.done(reading), Fenced);
});

test('a lender gone: what is not being read is given back; what is, when it is done', ()=>{
    const { from, borrower, lenderOf, table } = lendingOf(8, 4096);
    const dying = lenderOf();
    const read = dying.lend(from, 64);
    dying.lend(from + 64, 64);
    dying.claim(from + 64, 1);
    dying.lend(from + 128, 64);
    borrower.begin(read);
    assert.equal(borrower.gone(idOf(dying)), true);
    assert.throws(()=>dying.lend(from, 64), Fenced, 'the lender said gone lends nothing');
    assert.equal(borrower.figures().outstanding, 1, 'the read held, the rest done');
    borrower.done(read);
    assert.equal(borrower.figures().outstanding, 0);
    assert.equal(borrower.figures().stashFree, 4096);
    assert.throws(()=>lenderOf(), /the lender is open already/, 'fenced, not yet freed: refused');
    table.gone(idOf(dying));
    const next = lenderOf();
    assert.notEqual(next.lend(from, 64), -1, 'a new lender lends on');
});

test('one opening holds a side: a second while the first lives, or is fenced and not yet freed,'
    + ' is refused; once the first is said gone, it takes the side', ()=>{
    const { table, lender, borrower, lenderOf, borrowerOf, from } = lendingOf(8, 4096);
    /** @type {any[]} */
    const taken = [];
    for (const [name, first, open] of /** @type {const} */ ([['lender', lender, lenderOf],
        ['borrower', borrower, borrowerOf]]))
    {
        assert.throws(()=>open(),
            new RegExp(`the ${name} is open already, by identity ${idOf(first)}`),
            `a second ${name} while the first lives`);
        assert.equal(table.fence(idOf(first)), true);
        assert.throws(()=>open(), new RegExp(`the ${name} is open already`),
            `a second ${name} while the first is fenced, its repairs to come`);
        table.gone(idOf(first));
        taken.push(open());
    }
    // The sides taken again work as one: a lend read and given back.
    const [next, reader] = taken;
    const slot = next.lend(from, 64);
    assert.notEqual(slot, -1);
    assert.equal(reader.borrow(slot, ()=>{}), true);
    assert.equal(reader.figures().outstanding, 0);
});

test('one identity opens a side once: a second opening of it is refused, so closing one never'
    + ' frees the side under the other; a refused opening leaves no repair', ()=>{
    const { lending, table } = lendingOf(8, 4096);
    const identity = table.join();
    const other = table.join();
    const first = openLender(lending, {}, { identity });
    const repairs = table.figures().repairs;
    for (let k = 0; k < 100; k++)
    {
        assert.throws(()=>openLender(lending, {}, { identity }), /the lender is open already/);
        assert.throws(()=>openLender(lending, {}, { identity: other }),
            /the lender is open already/);
    }
    assert.equal(table.figures().repairs, repairs, 'no repair left by a refusal');
    assert.notEqual(first.lend(0, 4), -1, 'the first goes on');
});

test('a side held by an id of no place of its table is held: refused, not a wrong argument', ()=>{
    const { lending, lenderOf } = lendingOf(8, 4096);
    // Another table's thread at a place past this table's sixteen: one table a
    // lending is the rule, and an id it cannot place is read as held.
    const other = tableOf(64);
    const ids = Array.from({ length: 20 }, ()=>other.join());
    const foreign = ids[19];
    openLender(lending, {}, { identity: foreign });
    assert.throws(()=>lenderOf(),
        new RegExp(`the lender is open already, by identity ${foreign.id}`));
});

test('a thread said gone opens no side: refused at its fence, the side left free for the next',
    ()=>{
        const { lending, table, lenderOf, borrowerOf } = lendingOf(8, 4096);
        for (const [side, open, next] of /** @type {const} */ ([['lender', openLender, lenderOf],
            ['borrower', openBorrower, borrowerOf]]))
        {
            const zombie = table.join();
            table.gone(zombie.id);
            assert.throws(()=>open(lending, {}, { identity: zombie }), Fenced,
                `a ${side} opened by an id said gone`);
            next();
        }
    });

test('settled: whether the borrower is finished with a lend, asked with no claim and no copy', ()=>{
    const { from, lender, borrower } = lendingOf(8, 4096);
    const slot = lender.lend(from, 64);
    assert.equal(lender.settled(slot), false, 'lent, not begun');
    assert.equal(borrower.begin(slot), IN_PLACE);
    assert.equal(lender.settled(slot), false, 'being read');
    borrower.done(slot);
    assert.equal(lender.settled(slot), true, 'read and done');
    assert.equal(lender.figures().stashed, 0, 'nothing copied');
    assert.equal(lender.figures().waited, 0, 'nothing waited for');
    lender.lend(from, 64);
    assert.equal(lender.settled(slot), true, 'given back at the next lend');
    assert.throws(()=>lender.settled(-1), RangeError);
    // Past the last answer of 8 slots: a number of 29 bits times them.
    assert.throws(()=>lender.settled(2 ** 32), RangeError);
});

test('positions and slots are integers in their domain', ()=>{
    const { from, lender, borrower } = lendingOf(8, 4096);
    for (const bad of [0.5, -1, NaN])
    {
        assert.throws(()=>lender.lend(bad, 4), RangeError);
        assert.throws(()=>lender.lend(from, bad), RangeError);
        assert.throws(()=>borrower.begin(bad), RangeError);
    }
    assert.throws(()=>lender.lend(from, 2 ** 31), RangeError, 'longer than 2^31 - 1');
    assert.throws(()=>lender.lend(0, 5000, { bytes: new Uint8Array(5000) }), RangeError,
        'bytes of its own longer than the stash');
    assert.throws(()=>borrower.begin(2 ** 32), RangeError);
    assert.throws(()=>borrower.begin(2 ** 53), RangeError);
    assert.equal(LEND.DONE, 3);
});

test('lend, claim, begin and done make nothing; nor a claim past 64 lends out, nor the lends over'
    + ' a range with their ranges, on either side', async()=>{
    const { from, lender, borrower } = lendingOf(128, 1 << 20, 1 << 20);
    let around = 0;
    const empty = ()=>{
        around++;
        return undefined;
    };
    const use = ()=>{};
    let k = 0;
    const bytes = await bytesPerCall(()=>{
        const slot = lender.lend(from + (k++ & 7) * 256, 256);
        if (k % 2 === 0)
        {
            lender.claim(from, 4096);
        }
        if (!borrower.borrow(slot, use))
        {
            throw new Error('not lent');
        }
        return undefined;
    }, { calls: 4000, empty });
    assert.ok(bytes < 16, `${bytes.toFixed(1)} bytes a lend: ${allocatedWhere()}`);
    /** @type {number[]} */
    const held = [];
    for (let n = 0; n < 64; n++)
    {
        held.push(lender.lend(from + 65536 + n * 64, 64));
    }
    const claims = await bytesPerCall(()=>{
        lender.claim(from, 4096);
        return undefined;
    }, { calls: 4000, empty });
    assert.ok(claims < 16, `${claims.toFixed(1)} bytes a claim past 64: ${allocatedWhere()}`);
    // The lender's lends over a range, into the caller's array, and a range past them in
    // turn: the array is not cut to the fewer, to be made again by the next.
    /** @type {number[]} */
    const out = [];
    let turn = 0;
    const outs = await bytesPerCall(()=>{
        const past = (turn++ & 1) === 1;
        if (lender.outOver(from + 65536 + (past ? 64 * 64 : 0), 64 * 64, out) !== (past ? 0
            : 64))
        {
            throw new Error('not every lend out over the range, or one past it');
        }
        return undefined;
    }, { calls: 4000, empty });
    assert.ok(outs < 16, `${outs.toFixed(1)} bytes an outOver of 64 lends or none:`
        + ` ${allocatedWhere()}`);
    // The lends over a range with their ranges, into the caller's array.
    for (const slot of held)
    {
        assert.equal(borrower.expect(slot), true);
    }
    /** @type {number[]} */
    const into = [];
    const over = await bytesPerCall(()=>{
        const past = (turn++ & 1) === 1;
        if (borrower.over(from + 65536 + (past ? 64 * 64 : 0), 64 * 64, into) !== (past ? 0
            : 64))
        {
            throw new Error('not every lend over the range, or one past it');
        }
        return undefined;
    }, { calls: 4000, empty });
    assert.ok(over < 16, `${over.toFixed(1)} bytes an over of 64 lends or none:`
        + ` ${allocatedWhere()}`);
    for (const slot of held)
    {
        borrower.borrow(slot, use);
    }
    assert.ok(around > 0);
    assert.equal(lender.figures().outstanding, 0);
});

test('a range of a frame space: pinned while lent, never evicted, read in place across its pages;'
    + ' let go of once stashed or done', async()=>{
    const F = 65536;
    const s = await spaceOf(8, 4);
    assert.equal(s.space.map(0, 4 * F), 'ok');
    // The lending in the memory's first page, past the space's own words.
    const lending = createLendingMemory({ memory: s.memory, at: 0x8000, slots: 8, stash: 4096 });
    const table = tableOf(2);
    const lender = openLender(lending, { space: s.space }, { identity: table.join() });
    const borrower = openBorrower(lending, { space: s.space }, { identity: table.join() });
    const from = 2 * F - 40;
    for (let k = 0; k < 100; k++)
    {
        s.write(from + k, (k * 3) & 255);
    }
    const kept = Uint8Array.from({ length: 100 }, (_, k)=>(k * 3) & 255);
    const read = lender.lend(from, 100);
    assert.equal(s.space.figures().pinsNow, 2, 'both frames pinned');
    // Pressure: every frame not pinned put out.
    s.space.evictNow(0, 4 * F);
    for (let k = 0; k < 5 && s.space.settle() > 0; k++)
    {
        // written out once quiet
    }
    assert.equal(s.space.figures().pinsNow, 2);
    /** @type {number[]} */
    const pieces = [];
    /** @type {number[]} */
    const got = [];
    borrower.borrow(read, (bytes, offset, length)=>{
        pieces.push(length);
        got.push(...bytes.subarray(offset, offset + length));
    });
    assert.deepEqual(Uint8Array.from(got), kept, 'read in place, whole');
    assert.equal(pieces.reduce((a, b)=>a + b), 100);
    // The next lend lets the pins of what was done go.
    const stashed = lender.lend(from, 100);
    assert.equal(s.space.figures().pinsNow, 2, 'the done lend\'s pins let go, the new one\'s held');
    lender.claim(from, 1);
    assert.equal(s.space.figures().pinsNow, 0, 'stashed: let go of at once');
    for (let k = 0; k < 100; k++)
    {
        s.write(from + k, 0);
    }
    got.length = 0;
    borrower.borrow(stashed, (bytes, offset, length)=>{
        got.push(...bytes.subarray(offset, offset + length));
    });
    assert.deepEqual(Uint8Array.from(got), kept, 'the stash kept the bytes as lent');
    const dropped = lender.lend(from, 100);
    assert.equal(s.space.figures().pinsNow, 2);
    assert.equal(lender.withdraw(dropped), true);
    assert.equal(s.space.figures().pinsNow, 0, 'withdrawn: let go of at once');
    s.keeper.close();
});

test('a lend done that a walk lets go of from the index lets go of its pins with it: an outOver'
    + ' or a claim that meets it, crossing its range or not; once, whatever comes after', async()=>{
    const F = 65536;
    const s = await spaceOf(8, 4);
    assert.equal(s.space.map(0, 4 * F), 'ok');
    const lending = createLendingMemory({ memory: s.memory, at: 0x8000, slots: 8, stash: 4096 });
    // A side said gone is waited for no longer than 5 ms: a walk left inside is seen.
    const table = tableOf(3, 5);
    const lenderId = table.join();
    const lender = openLender(lending, { space: s.space }, { identity: lenderId });
    const borrower = openBorrower(lending, { space: s.space }, { identity: table.join() });
    const pins = ()=>s.space.figures().pinsNow;
    // Over the edge of frames 1 and 2, and inside frame 3, read and done after both were
    // lent: no lend since gave their slots back. Their buckets on chains of their own of
    // the 8: a walk meets a lend done on its chain, and lets it go too.
    // And one out, in frame 1: the class's lends more than a page's buckets, so a page's
    // question walks its buckets, not the class.
    const out = lender.lend(F + 8, 100);
    const done = [lender.lend(2 * F - 40, 100), lender.lend(3 * F + 8200, 100)];
    done.forEach(lend=>borrower.borrow(lend, ()=>{}));
    assert.equal(pins(), 4, 'done, not yet given back: pinned');
    // A claim that meets the one in frame 3 in its bucket without crossing it lets it go
    // from the index and its pin with it.
    assert.equal(lender.claim(3 * F + 8400, 8), 0);
    assert.equal(pins(), 3);
    // A question over the first: the same, its two pins.
    assert.deepEqual(outOverOf(lender, 2 * F - 40, 1), []);
    assert.equal(pins(), 1, 'the lend out its own pin, no other');
    assert.equal(lender.withdraw(out), true);
    assert.equal(pins(), 0, 'every pin let go of');
    // The frames evictable at once; the slots lent again let go of nothing twice.
    s.space.evictNow(0, 4 * F);
    for (let k = 0; k < 5 && s.space.settle() > 0; k++)
    {
        // written out once quiet
    }
    assert.equal(s.space.figures().pinned, 0);
    const lends = Array.from({ length: 8 }, (_, k)=>lender.lend(k * 1000, 100));
    assert.equal(pins(), 8);
    lends.forEach(lend=>borrower.borrow(lend, ()=>{}));
    // Every walk that let a pin go left its call: the lender said gone is not waited for.
    const reached = table.figures().boundsReached;
    table.gone(lenderId.id);
    assert.equal(table.figures().boundsReached, reached, 'no call left inside');
    // The lender that takes the side gives back what is done, each pin once.
    openLender(lending, { space: s.space }, { identity: table.join() }).close();
    assert.equal(pins(), 0, 'closed: none left, none let go of twice');
    s.keeper.close();
});

/**
 * Runs `work` with the changes to `memory` counted, stopped - thrown out of,
 * as a thread terminated - at the `stop`-th: whether it was stopped.
 *
 * @param {WebAssembly.Memory} memory @param {number} stop @param {() => void} work
 */
function stoppedAt(memory, stop, work){
    const names = /** @type {const} */ (['store', 'add', 'sub', 'and', 'or', 'exchange',
        'compareExchange']);
    const real = Object.fromEntries(names.map(name=>[name, /** @type {any} */ (Atomics)[name]]));
    const STOP = new Error('stopped');
    let changes = 0;
    for (const name of names)
    {
        /** @type {any} */ (Atomics)[name] = (/** @type {any[]} */ ...args)=>{
            if (isBufferOf(memory, args[0].buffer) && ++changes >= stop)
            {
                // From the stop on nothing goes through, a `finally` included.
                throw STOP;
            }
            return real[name](...args);
        };
    }
    try
    {
        work();
        return false;
    }
    catch (e){
        if (e !== STOP)
        {
            throw e;
        }
        return true;
    }
    finally
    {
        Object.assign(Atomics, real);
    }
}

/**
 * A lend with its room made first, its room held from the lend: what the lender said
 * gone leaves for the next to take back.
 *
 * @param {ReturnType<typeof lendingOf>} l @param {number[]} slots
 */
const heldRoom = (l, slots)=>{
    slots.push(l.lender.lend(l.from + 3500, 512, { room: true }));
    assert.equal(l.lender.figures().stashFree, 4096 - 512, 'its room held');
};

/**
 * Each case: what is made first, the work of the side that dies, and the side.
 * @type {Record<string, { side: 'lender' | 'borrower',
 *     before?: (l: ReturnType<typeof lendingOf>, slots: number[]) => void,
 *     work: (l: ReturnType<typeof lendingOf>, slots: number[]) => void }>}
 */
const stopCases = {
    lend: { side: 'lender', work: (l, slots)=>{
        slots.push(l.lender.lend(l.from, 100));
    } },
    // Both read first: the lend gives their slots and rooms back.
    lendAfterReads: { side: 'lender', before: (l, slots)=>{
        l.borrower.borrow(slots[0], ()=>{});
        l.borrower.borrow(slots[1], ()=>{});
    }, work: (l, slots)=>{
        slots.push(l.lender.lend(l.from, 120));
    } },
    claim: { side: 'lender', work: l=>{
        l.lender.claim(l.from, 4096);
    } },
    // The lender dies holding a lend with its room, inside another.
    lendRoom: { side: 'lender', before: heldRoom, work: (l, slots)=>{
        slots.push(l.lender.lend(l.from + 700, 700, { room: true }));
    } },
    // Lends with their room claimed: the two lent first, past them, left lent.
    claimRoom: { side: 'lender', before: heldRoom, work: (l, slots)=>{
        slots.push(l.lender.lend(l.from + 700, 700, { room: true }));
        l.lender.claim(l.from + 700, 700);
        slots.push(l.lender.lend(l.from + 1400, 1800, { room: true, pieces: true }));
        l.lender.claim(l.from + 700, 2500);
    } },
    lendBytes: { side: 'lender', work: (l, slots)=>{
        slots.push(l.lender.lend(0, 700, { bytes: new Uint8Array(700).fill(9) }));
    } },
    begin: { side: 'borrower', work: (l, slots)=>{
        l.borrower.begin(slots[0]);
    } },
    borrow: { side: 'borrower', work: (l, slots)=>{
        l.borrower.borrow(slots[0], ()=>{});
    } },
    readOutOfOrder: { side: 'borrower', work: (l, slots)=>{
        l.borrower.borrow(slots[1], ()=>{});
        l.borrower.borrow(slots[0], ()=>{});
    } },
};
// One test a case, each stopping its side after every change it makes: one
// test of them all took 20 s.
for (const [name, { side, before, work }] of Object.entries(stopCases))
{
    test(`a ${side} stopped after every change of ${name}, then said gone: the slots and the stash`
        + ' are whole and lend on', ()=>{
        for (let stop = 1; ; stop++)
        {
            const l = lendingOf(4, 4096, 4096);
            // Two lends out: a claim takes them a grain and two of the stash's eight.
            const slots = [l.lender.lend(l.from, 60), l.lender.lend(l.from + 60, 600)];
            before?.(l, slots);
            const dying = side === 'lender' ? l.lender : l.borrower;
            if (!stoppedAt(l.arena.memory, stop, ()=>work(l, slots)))
            {
                assert.ok(stop > 1, `${name} made no change to stop after`);
                break;
            }
            const said = `${name}, stopped at change ${stop}`;
            assert.equal(l.table.gone(idOf(dying)), true, `${said}: said gone`);
            // Whole: the side gone opened again, what is left read and given
            // back, then two laps lend on.
            const lender = side === 'lender' ? l.lenderOf() : l.lender;
            const borrower = side === 'borrower' ? l.borrowerOf() : l.borrower;
            for (const slot of slots)
            {
                borrower.borrow(slot, ()=>{});
            }
            assert.equal(borrower.figures().outstanding, 0, `${said}: every lend given back`);
            assert.equal(borrower.figures().stashFree, 4096, `${said}: the whole stash free`);
            // Eight laps of every slot and the whole stash: what the side gone left is
            // given back by the lends, none of it lost.
            for (let n = 0; n < 32; n++)
            {
                const slot = lender.lend(l.from + n, n % 4 === 0 ? 4096 : 120);
                assert.notEqual(slot, -1, `${said}: lend ${n} refused`);
                assert.equal(lender.claim(l.from, 4096, { wait: false }), 0,
                    `${said}: lend ${n} stashed, its room found`);
                assert.equal(borrower.borrow(slot, ()=>{}), true, `${said}: lend ${n} read`);
            }
            assert.equal(borrower.figures().stashFree, 4096, `${said}: the stash whole after`);
        }
    });
}

/**
 * Runs `work`, the side `dying` said gone at its first change to the lending's
 * memory past saying itself inside: whether the gone waited the call out (its
 * bound reached, as this one thread cannot leave the call meanwhile).
 *
 * @param {ReturnType<typeof lendingOf>} l @param {object} dying @param {() => void} work
 */
function goneInside(l, dying, work){
    const id = idOf(dying);
    const reached = l.table.figures().boundsReached;
    const names = /** @type {const} */ (['store', 'add', 'compareExchange', 'and', 'or']);
    const real = Object.fromEntries(names.map(name=>[name, /** @type {any} */ (Atomics)[name]]));
    let said = false;
    for (const name of names)
    {
        /** @type {any} */ (Atomics)[name] = (/** @type {any[]} */ ...args)=>{
            // Its mark inside (a compareExchange from 0 to its id), and its
            // clearing, pass: the gone comes after the first.
            const mark = name === 'compareExchange' && (args[3] === id || args[2] === id);
            if (!said && isBufferOf(l.arena.memory, args[0].buffer) && !mark)
            {
                said = true;
                Object.assign(Atomics, real);
                l.table.gone(id);
            }
            return real[name](...args);
        };
    }
    try
    {
        work();
    }
    catch {
        // A zombie past the bound may be refused after: the wait is what is looked at.
    }
    finally
    {
        Object.assign(Atomics, real);
    }
    assert.ok(said, 'the side changed the memory');
    return l.table.figures().boundsReached === reached + 1;
}

test('a lender said gone inside a call that writes - a lend, a claim, a withdraw - is waited out'
    + ' before the repair goes on', ()=>{
    /** @type {Record<string, (l: ReturnType<typeof lendingOf>) => [object, () => void]>} */
    const calls = {
        lend: l=>[l.lender, ()=>l.lender.lend(l.from, 64)],
        claim: l=>{
            l.lender.lend(l.from, 64);
            return [l.lender, ()=>l.lender.claim(l.from, 64)];
        },
        withdraw: l=>{
            const lend = l.lender.lend(l.from, 64);
            return [l.lender, ()=>l.lender.withdraw(lend)];
        },
    };
    for (const [name, make] of Object.entries(calls))
    {
        const l = lendingOf(8, 4096);
        // Both sides open: the repair of one is the other's opening's.
        assert.ok(l.lender && l.borrower);
        const [dying, work] = make(l);
        assert.ok(goneInside(l, dying, work), `${name}: the gone waited for the call`);
    }
});

test('a borrower said gone just after its done read the state changes nothing of the lend its'
    + ' slot holds next: the done is from the word it read, not over whatever is there', ()=>{
    const l = lendingOf(1, 4096);
    const read = l.lender.lend(l.from, 64);
    assert.equal(l.borrower.begin(read), IN_PLACE);
    const compareExchange = Atomics.compareExchange;
    /** @type {number} */
    let next = -1;
    // Past the zombie's look at its lend, just before its exchange from it: the
    // repair ends it, and the lender lends again in its one slot.
    /** @type {any} */ (Atomics).compareExchange = (/** @type {any[]} */ ...args)=>{
        // One slot: the lend is its number, above the state in its word.
        if (next === -1 && isBufferOf(l.arena.memory, args[0].buffer)
            && args[2] === (read << 3 | LEND.READING))
        {
            Atomics.compareExchange = compareExchange;
            l.table.gone(idOf(l.borrower));
            next = l.lender.lend(l.from + 64, 64);
        }
        return /** @type {any} */ (compareExchange)(...args);
    };
    try
    {
        l.borrower.done(read);
    }
    finally
    {
        Atomics.compareExchange = compareExchange;
    }
    assert.notEqual(next, -1, 'lent again in the slot');
    assert.equal(l.lender.settled(next), false, 'the next lend still out');
    assert.equal(l.borrowerOf().begin(next), IN_PLACE, 'and read');
});

test('a borrower that begins the moment the claim moves the state finds the stash whole', ()=>{
    const { from, bytes, lender, borrower, arena } = lendingOf(8, 4096);
    fill(bytes(), from, 300, 9);
    const slot = lender.lend(from, 300);
    const compareExchange = Atomics.compareExchange;
    /** @type {Uint8Array | null} */
    let got = null;
    /** @type {any} */ (Atomics).compareExchange = (/** @type {any[]} */ ...args)=>{
        const was = /** @type {any} */ (compareExchange)(...args);
        // Just after the claim's: the borrower reads before the claim goes on.
        if (got === null && isBufferOf(arena.memory, args[0].buffer) && (args[2] & 7) === LEND.LENT
            && (args[3] & 7) === LEND.STASHED)
        {
            Atomics.compareExchange = compareExchange;
            got = borrowed(borrower, slot);
        }
        return was;
    };
    try
    {
        lender.claim(from, 300);
    }
    finally
    {
        Atomics.compareExchange = compareExchange;
    }
    assert.deepEqual(got, expected(300, 9));
});

test('a borrower whose thread sees the memory as it was before the lender\'s grew it is handed the'
    + ' whole lend, never bytes cut at the old end', ()=>{
    const arena = createArena({ bytes: 1 << 20, most: 1 << 26 });
    const at = arena.take(lendingBytes({ slots: 8, stash: 4096 }), 64);
    const lending = createLendingMemory({ memory: arena.memory, at, slots: 8, stash: 4096 });
    const table = tableOf(4);
    // The borrower's thread as V8 leaves it after another grew a shared memory:
    // its old buffer, until it is interrupted or grows it itself (`grow(0)`).
    const memory = arena.memory;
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
    const borrower = openBorrower({ ...lending, memory: stale }, {},
        { identity: table.join() });
    const lender = openLender(lending, {}, { identity: table.join() });
    // A range past where the borrower saw the memory end.
    const from = arena.take(4 << 20, 64) + (4 << 20) - 64;
    assert.ok(from > seen.byteLength, `${from} lies past ${seen.byteLength}`);
    fill(new Uint8Array(memory.buffer), from, 64, 3);
    const slot = lender.lend(from, 64);
    /** @type {number[]} */
    const got = [];
    assert.equal(borrower.borrow(slot, (bytes, offset, length)=>{
        got.push(...bytes.subarray(offset, offset + length));
    }), true);
    assert.deepEqual(got, [...new Uint8Array(memory.buffer, from, 64)]);
});

test('10 000 lendings opened and closed on one identity hold no repair, and gone after their range'
    + ' was used again touches nothing of it', ()=>{
    const arena = createArena({ bytes: 1 << 20, most: 1 << 26 });
    const table = tableOf(4);
    const me = table.join();
    const other = table.join();
    const bytes = lendingBytes({ slots: 8, stash: 4096 });
    const from = arena.take(4096, 64);
    let at = -1;
    for (let n = 0; n < 10_000; n++)
    {
        at = arena.take(bytes, 64);
        const lending = createLendingMemory({ memory: arena.memory, at, slots: 8, stash: 4096 });
        const lender = openLender(lending, {}, { identity: me });
        const borrower = openBorrower(lending, {}, { identity: me });
        const slot = lender.lend(from, 64);
        assert.equal(borrower.borrow(slot, ()=>{}), true);
        borrower.close();
        lender.close();
        arena.give(at, bytes);
    }
    assert.equal(table.figures().repairs, 0, 'every opening\'s repair taken off at its close');
    // The range used again for something else, every word another thread's id:
    // a repair left behind would take it for a lending of that thread's.
    const canary = arena.take(bytes, 64);
    assert.equal(canary, at);
    const words = new Int32Array(arena.memory.buffer, canary, bytes / 4).fill(other.id);
    table.gone(other.id);
    assert.ok(words.every(word=>word === other.id), 'gone touched nothing of the range');
});

test('a lender closes, never refusing: a lend not begun withdrawn, one being read waited out,'
    + ' serving meanwhile, or taken back at once where the borrower is said gone; a borrower'
    + ' closed ends its reads', async()=>{
    const { lending, from, bytes, table, ids } = lendingOf(8, 4096);
    const lender = openLender(lending, {}, { identity: table.join() });
    const borrower = openBorrower(lending, {}, { identity: table.join() });
    fill(bytes(), from, 128, 5);
    const waiting = lender.lend(from, 64);
    const reading = lender.lend(from + 64, 64);
    assert.equal(borrower.begin(reading), IN_PLACE);
    // The read ends while the close waits on it: done from the wait's own hook.
    let served = 0;
    const unserve = serveWhileWaiting(()=>{
        if (++served === 3)
        {
            borrower.done(reading);
        }
    });
    try
    {
        lender.close();
    }
    finally
    {
        unserve();
    }
    assert.ok(served >= 3, 'served while it waited');
    assert.throws(()=>lender.lend(from, 4), /closed/);
    assert.equal(borrower.begin(waiting), -1, 'withdrawn: nobody reads it');
    assert.equal(lender.figures().withdrawn, 1);
    assert.equal(lender.figures().outstanding, 0);
    // A borrower closed in a read: the read done, the next borrower takes the side.
    const next = openLender(lending, {}, { identity: table.join() });
    const slot = next.lend(from, 64);
    borrower.begin(slot);
    borrower.close();
    assert.throws(()=>borrower.begin(slot), /closed/);
    next.claim(from, 64);
    assert.equal(next.figures().outstanding, 0, 'the read the borrower closed in, done');
    // A borrower's thread said gone (a terminated worker) mid-read: the close
    // takes the lend back at once, no wait.
    const worker = openIdentities(ids).join();
    const dying = openBorrower(lending, {}, { identity: worker });
    const held = next.lend(from, 64);
    assert.equal(dying.begin(held), IN_PLACE);
    table.fence(worker.id);
    const started = performance.now();
    next.close();
    assert.ok(performance.now() - started < 1000, 'no wait on a borrower said gone');
    assert.equal(next.figures().outstanding, 0);
});

test('a lend at an address past 4 GiB is read where it lies and stashed whole, its address'
    + ' kept in two words', ()=>{
    const { from, bytes, lenderOf, borrowerOf } = lendingOf(4, 1 << 16);
    // The lender's addresses are a space's past 4 GiB: its memory begins 5 GiB in.
    const base = 5 * 2 ** 30 - from;
    const lender = lenderOf({ base });
    const borrower = borrowerOf({ base });
    bytes().fill(7, from, from + 4096);
    const address = 5 * 2 ** 30;
    const read = (/** @type {number} */ slot)=>{
        let first = -1;
        assert.ok(borrower.borrow(slot, (memory, offset)=>{
            first = memory[offset];
        }));
        return first;
    };
    assert.equal(read(lender.lend(address, 4096)), 7, 'read in place');
    lender.claim(address, 4096);
    const slot = lender.lend(address, 4096);
    // A claim before the read stashes it: the claim finds the lend by its whole address.
    lender.claim(address, 4096);
    bytes().fill(9, from, from + 4096);
    assert.equal(read(slot), 7, 'read from the stash, as it was lent');
    assert.throws(()=>lender.lend(2 ** 53, 1), /an address/);
    // Its end past 2^53: the sums a claim compares would round.
    assert.throws(()=>lender.lend(2 ** 53 - 1, 4), /an address/);
    assert.throws(()=>lender.claim(2 ** 53 - 1, 4), /an address/);
});

test('a claim stashes exactly the lends it overlaps, however many are out and wherever they lie:'
    + ' seeded lends and claims checked against every lend out', ()=>{
    // A stash of 512 KiB: copies find no room in tens of claims, whatever order a claim
    // meets its lends in.
    const { from, lenderOf, borrowerOf } = lendingOf(64, 1 << 19, 4 << 20);
    // Past 4 GiB, as a space's addresses; the buckets of every class on 64 chains.
    const base = 5 * 2 ** 30 - from;
    const lender = lenderOf({ base });
    const borrower = borrowerOf({ base });
    let seed = 0x9e3779b9;
    const random = (/** @type {number} */ most)=>{
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) % most;
    };
    let stashed = 0;
    let inPlace = 0;
    let roomless = 0;
    // Lends kept out across rounds, half read each round: the index is entered and
    // left in every order, and each lend kept says whether a claim met it since.
    /** @type {{ lend: number, address: number, length: number, met: boolean }[]} */
    let out = [];
    for (let round = 0; round < 600; round++)
    {
        /** @type {[number, number][]} */
        const claims = [];
        if (round % 2 === 0)
        {
            // Lends of every size over the 4 MiB, now and then one as long as a texture,
            // and one claim anywhere: a claim walks a class's lends, fewer than its buckets.
            for (let k = random(14); k >= 0; k--)
            {
                const length = random(8) === 0 ? 1 + random(1 << 18) : 1 + random(4096);
                const address = base + from + random((4 << 20) - length);
                const lend = lender.lend(address, length);
                if (lend >= 0)
                {
                    out.push({ lend, address, length, met: false });
                }
            }
            const length = random(4) === 0 ? 0 : 1 + random(1 << 20);
            claims.push([base + from + random(4 << 20), length]);
        }
        else
        {
            // Many lends of one class close together, and short claims among them:
            // a claim walks its buckets, fewer than the class's lends.
            const sized = random(13);
            // Four buckets of the class: tens of lends a chain.
            const window = 8 << sized;
            const at = base + from + random((4 << 20) - 3 * window);
            for (let k = 20 + random(40); k > 0; k--)
            {
                const length = (1 << sized) + random(1 << sized);
                const address = at + random(window);
                const lend = lender.lend(address, length);
                if (lend >= 0)
                {
                    out.push({ lend, address, length, met: false });
                }
            }
            for (let k = 0; k < 3; k++)
            {
                claims.push([at + random(window + (2 << sized)), 1 + random(2 << sized)]);
            }
        }
        // Claims that do not wait: a copy that finds no room leaves its lend read in
        // place, answered and said by `outOver`.
        for (const [address, length] of claims)
        {
            const left = lender.claim(address, length, { wait: false });
            const reading = outOverOf(lender, address, length);
            assert.equal(left, reading.length, `round ${round}: the lends left in place`);
            roomless += left;
            for (const lent of out)
            {
                lent.met ||= length > 0 && lent.address < address + length
                    && lent.address + lent.length > address && !reading.includes(lent.lend);
            }
        }
        /** @type {typeof out} */
        const kept = [];
        for (const lent of out)
        {
            if (random(2) === 0)
            {
                kept.push(lent);
                continue;
            }
            const where = borrower.begin(lent.lend);
            assert.equal(where >= 0, lent.met, `round ${round}: a lend of ${lent.length} at`
                + ` ${lent.address}, the claims ${JSON.stringify(claims)}`);
            stashed += where >= 0 ? 1 : 0;
            inPlace += where === IN_PLACE ? 1 : 0;
            borrower.done(lent.lend);
        }
        out = kept;
    }
    assert.ok(stashed > 1000 && inPlace > 1000 && roomless > 0,
        `every way met: ${stashed} stashed, ${inPlace} not, ${roomless} left with no room`);
    assert.equal(lender.figures().roomless, roomless);
});

test('a lend\'s answer stays its own: a lend read and done is not the one lent next in its slot,'
    + ' however many slots the lending has, past where an answer of 31 bits would come round', ()=>{
    for (const slots of [1 << 20, 4096])
    {
        const { from, lender, borrower } = lendingOf(slots, 4096);
        const first = lender.lend(from, 64);
        assert.equal(borrower.borrow(first, ()=>{}), true);
        // Each lend in the slot the one before it was given back from.
        const round = 2 ** (31 - Math.log2(slots));
        for (let n = 1; n < round; n++)
        {
            assert.equal(borrower.borrow(lender.lend(from, 64), ()=>{}), true);
        }
        const out = lender.lend(from, 64);
        assert.equal(out % slots, first % slots, 'the same slot');
        assert.equal(lender.settled(first), true, `${slots} slots: the first is not the one out`);
        assert.equal(borrower.begin(first), -1, `${slots} slots: the first is lost, not begun`);
        assert.equal(lender.settled(out), false);
        assert.equal(borrower.begin(out), IN_PLACE, 'the one out is read');
        borrower.done(out);
    }
});

test('a lend longer than the stash: its claim still lent finds no room, sends the batch first'
    + ' (beforeWait), then waits for the borrower\'s done on its thread', async()=>{
    const { lending, from, bytes, lenderOf, ids, table } = lendingOf(8, 4096, 1 << 16);
    fill(bytes(), from, 10_000, 5);
    const source = `
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.url).then(({ openBorrower, openIdentities })=>{
            const identity = openIdentities(workerData.ids).join();
            const borrower = openBorrower(workerData.lending, {}, { identity });
            parentPort.on('message', lend=>{
                let sum = 0;
                borrower.borrow(lend, (bytes, offset, length)=>{
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
                    for (let k = 0; k < length; k++) sum = (sum * 31 + bytes[offset + k]) >>> 0;
                });
                parentPort.postMessage({ id: identity.id, sum });
            });
            parentPort.postMessage({ ready: true });
        });`;
    const worker = new Worker(source, { eval: true, workerData: { lending, ids,
        url: new URL('./index.js', import.meta.url).href } });
    await new Promise(resolve=>worker.once('message', resolve));
    const answer = new Promise(resolve=>worker.once('message', resolve));
    /** @type {number[]} */
    const unsent = [];
    let sent = 0;
    const lender = lenderOf({}, 10_000, ()=>{
        // The batch the claim's wait would otherwise wait on, sent now.
        for (const lend of unsent.splice(0))
        {
            worker.postMessage(lend);
            sent++;
        }
    });
    const lend = lender.lend(from, 10_000);
    assert.ok(lend >= 0);
    assert.equal(lender.figures().stashFree, 4096, 'no room taken');
    unsent.push(lend);
    const started = performance.now();
    lender.claim(from + 9_000, 1);
    assert.equal(sent, 1, 'sent before the wait');
    assert.ok(performance.now() - started >= 90, 'waited for the read');
    assert.equal(lender.settled(lend), true);
    fill(bytes(), from, 10_000, 6);
    const read = /** @type {{ id: number, sum: number }} */ (await answer);
    let sum = 0;
    for (const byte of expected(10_000, 5))
    {
        sum = (sum * 31 + byte) >>> 0;
    }
    assert.equal(read.sum, sum, 'read as lent');
    assert.deepEqual([lender.figures().waited, lender.figures().stashed,
        lender.figures().roomless], [1, 0, 1]);
    const { waitedMs, waitedFor } = lender.figures();
    assert.deepEqual(waitedFor, { read: { count: 0, ms: 0, msPeak: 0, msPeakBytes: 0 },
        room: { count: 1, ms: waitedMs, msPeak: waitedMs, msPeakBytes: 10_000 } });
    await worker.terminate();
    table.gone(read.id);
});

test('a claim whose copy finds no room takes the first given back: the borrower never comes to its'
    + ' lend, and the claim ends as it reads the oldest', async()=>{
    const { lending, from, bytes, lenderOf, borrowerOf, ids, table } = lendingOf(16, 4096,
        1 << 16);
    const lender = lenderOf({}, 5000);
    // Copies that fill the stash, and a lend after them.
    const copies = Array.from({ length: 4 }, (_, k)=>{
        const lend = lender.lend(from + k * 1024, 1024);
        lender.claim(from + k * 1024, 1024);
        return lend;
    });
    assert.equal(lender.figures().stashFree, 0);
    fill(bytes(), from + 8192, 700, 9);
    const last = lender.lend(from + 8192, 700);
    const source = `
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.url).then(({ openBorrower, openIdentities })=>{
            const identity = openIdentities(workerData.ids).join();
            const borrower = openBorrower(workerData.lending, {}, { identity });
            parentPort.postMessage(identity.id);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
            borrower.begin(workerData.first);
            borrower.done(workerData.first);
            setInterval(()=>{}, 1000);
        });`;
    const worker = new Worker(source, { eval: true, workerData: { lending, ids, first: copies[0],
        url: new URL('./index.js', import.meta.url).href } });
    const id = /** @type {number} */ (await new Promise(resolve=>worker.once('message',
        resolve)));
    const started = performance.now();
    lender.claim(from + 8192, 700);
    assert.ok(performance.now() - started < 2000, 'not till its own lend is read');
    fill(bytes(), from + 8192, 700, 200);
    const { waitedFor, stashed, timedOut } = lender.figures();
    assert.deepEqual([waitedFor.room.count, waitedFor.read.count, stashed, timedOut],
        [1, 0, 5, 0]);
    await worker.terminate();
    table.gone(id);
    // The borrower gone, its lends are done; one more goes the whole way as before.
    assert.equal(lender.settled(last), true);
    const next = lender.lend(from + 8192, 700);
    lender.claim(from + 8192, 700);
    assert.deepEqual(borrowed(borrowerOf(), next), expected(700, 200));
});

test('a stream of claims over a stash that is mostly full, its borrower on its own thread: every'
    + ' lend read as lent, no wait for room missed', async()=>{
    const { lending, from, bytes, lenderOf, ids, table } = lendingOf(256, 4096, 1 << 18);
    const lender = lenderOf({}, 4000);
    const count = 30_000;
    // What the borrower reads next: the lend, its length and its seed, by turn; how many are told.
    const queue = new Int32Array(new SharedArrayBuffer(4 * (1 + 128 * 3)));
    const readTo = new Int32Array(new SharedArrayBuffer(4));
    const source = `
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.url).then(({ openBorrower, openIdentities })=>{
            const identity = openIdentities(workerData.ids).join();
            const borrower = openBorrower(workerData.lending, {}, { identity });
            const { queue, readTo, count } = workerData;
            parentPort.postMessage(identity.id);
            let wrong = 0;
            for (let n = 0; n < count; n++)
            {
                while (Atomics.load(queue, 0) <= n)
                {
                    Atomics.wait(queue, 0, n);
                }
                const at = 1 + (n & 127) * 3;
                const length = queue[at + 1], seed = queue[at + 2];
                // A reader behind its lender, by a little more or less each time.
                for (const until = performance.now() + (n % 5) * 0.01; performance.now() < until;);
                const ok = borrower.borrow(queue[at], (bytes, offset, part, from)=>{
                    for (let k = 0; k < part; k++)
                    {
                        wrong += bytes[offset + k] !== (seed + (from + k) * 7 & 255) ? 1 : 0;
                    }
                });
                wrong += ok ? 0 : 1;
                Atomics.store(readTo, 0, n + 1);
                Atomics.notify(readTo, 0);
            }
            parentPort.postMessage(wrong);
        });`;
    const worker = new Worker(source, { eval: true, workerData: { lending, ids, queue, readTo,
        count, url: new URL('./index.js', import.meta.url).href } });
    const id = /** @type {number} */ (await new Promise(resolve=>worker.once('message',
        resolve)));
    const answer = new Promise(resolve=>worker.once('message', resolve));
    let state = 7;
    const next = (/** @type {number} */ most)=>{
        state = Math.imul(state, 1103515245) + 12345 | 0;
        return (state >>> 8) % most;
    };
    for (let n = 0; n < count; n++)
    {
        // 100 lends out at most, over places used again and again: a claim before each write.
        for (let read = Atomics.load(readTo, 0); n - read >= 100; read = Atomics.load(readTo, 0))
        {
            Atomics.wait(readTo, 0, read, 1000);
        }
        const at = from + next(60) * 1024;
        const length = 1 + next(1024);
        lender.claim(at, 1024);
        fill(bytes(), at, length, n);
        const lend = lender.lend(at, length);
        assert.ok(lend >= 0);
        const place = 1 + (n & 127) * 3;
        queue[place] = lend;
        queue[place + 1] = length;
        queue[place + 2] = n & 255;
        Atomics.store(queue, 0, n + 1);
        Atomics.notify(queue, 0);
    }
    assert.equal(await answer, 0, 'bytes read other than lent');
    const { waitedFor, timedOut } = lender.figures();
    assert.equal(timedOut, 0);
    assert.ok(waitedFor.room.count > 100, JSON.stringify(waitedFor));
    await worker.terminate();
    table.gone(id);
});

test('a claim whose copy finds no room: a wait past the limit is LendTimedOut, counted; withdraw'
    + ' and a borrower said gone let the waiting lender go', ()=>{
    const { from, lenderOf, borrowerOf, table } = lendingOf(8, 4096, 1 << 16);
    let asked = 0;
    /** @type {() => void} */
    let hook = ()=>{};
    const lender = lenderOf({}, 100, ()=>{
        asked++;
        hook();
    });
    // Longer than the stash: no room holds its copy.
    const lost = lender.lend(from, 8192);
    assert.throws(()=>lender.claim(from, 64), LendTimedOut);
    assert.deepEqual([asked, lender.figures().timedOut, lender.figures().roomless], [1, 1, 1]);
    // Taken back before the wait: withdrawn in the hook, so nothing is waited for.
    hook = ()=>assert.equal(lender.withdraw(lost), true);
    lender.claim(from, 64);
    assert.deepEqual([asked, lender.figures().dropped, lender.figures().timedOut], [2, 1, 1]);
    // A borrower reading it said gone in the wait: its lends done, the lender let go.
    const borrower = borrowerOf();
    const reading = lender.lend(from, 8192);
    assert.equal(borrower.begin(reading), IN_PLACE);
    const unserve = serveWhileWaiting(()=>table.gone(idOf(borrower)));
    try
    {
        lender.claim(from, 64);
    }
    finally
    {
        unserve();
    }
    assert.equal(asked, 2, 'being read: sent already, nothing asked');
    assert.equal(lender.settled(reading), true);
    // Not begun, its borrower said gone: let go of the same.
    const next = borrowerOf();
    const waiting = lender.lend(from, 8192);
    hook = ()=>table.gone(idOf(next));
    lender.claim(from, 64);
    assert.equal(lender.settled(waiting), true);
    assert.equal(lender.figures().outstanding, 0);
    // The stash full of a copy not read: a lend is lent all the same, not refused.
    const full = lender.lend(from, 4096);
    lender.claim(from, 4096);
    assert.equal(lender.figures().stashFree, 0);
    const after = lender.lend(from + 4096, 64);
    assert.ok(after >= 0, 'lent with the stash full');
    assert.equal(lender.figures().refused, 0);
    assert.equal(lender.withdraw(full), true);
    assert.equal(lender.withdraw(after), true);
});

/** A refusal of Cellar's for a thread that may not block, not the engine's. @param {any} e */
const cannotWait = e=>e instanceof CannotWait && /this thread may not block/.test(e.message);

test('where the thread may not block, a claim that would wait throws CannotWait and sends nothing;'
    + ' the lends are as they were', ()=>{
    const { from, lenderOf, borrower } = lendingOf(8, 4096);
    let asked = 0;
    const lender = lenderOf({}, 10_000, ()=>{
        asked++;
    });
    const reading = lender.lend(from, 64);
    assert.equal(borrower.begin(reading), IN_PLACE);
    const unsent = lender.lend(from + 64, 8192);
    assert.throws(()=>asOnAPage(()=>lender.claim(from, 64)), (/** @type {any} */ e)=>
        cannotWait(e) && /a claim of 64 bytes at \d+, its lend being read/.test(e.message));
    assert.throws(()=>asOnAPage(()=>lender.claim(from + 64, 64)), (/** @type {any} */ e)=>
        cannotWait(e) && /its lend with no room for its copy/.test(e.message));
    assert.equal(asked, 0, 'beforeWait not called: no wait follows');
    assert.deepEqual([lender.settled(reading), lender.settled(unsent)], [false, false]);
    assert.deepEqual([lender.figures().waited, lender.figures().outstanding], [0, 2]);
    // A claim with nothing to wait for goes on there: a lend not begun is stashed.
    const stashed = lender.lend(from + 9000, 64);
    asOnAPage(()=>lender.claim(from + 9000, 64));
    assert.equal(lender.figures().stashed, 1);
    borrower.done(reading);
    assert.equal(lender.withdraw(unsent), true);
    assert.equal(lender.withdraw(stashed), true);
});

test('where the thread may not block, a lender\'s close with a lend being read throws CannotWait'
    + ' and changes nothing; one with nothing being read closes there; a close from a thread that'
    + ' may block waits the read out on its worker', async()=>{
    const { lending, from, lenderOf, ids, table } = lendingOf(8, 4096);
    const idle = lenderOf();
    idle.lend(from, 64);
    asOnAPage(()=>idle.close());
    assert.equal(idle.figures().withdrawn, 1, 'nothing being read: withdrawn, closed');
    const lender = lenderOf();
    const reading = lender.lend(from, 64);
    const waiting = lender.lend(from + 64, 64);
    const source = `
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.url).then(({ openBorrower, openIdentities })=>{
            const identity = openIdentities(workerData.ids).join();
            const borrower = openBorrower(workerData.lending, {}, { identity });
            borrower.begin(workerData.lend);
            parentPort.once('message', ()=>{
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
                borrower.done(workerData.lend);
            });
            parentPort.postMessage(identity.id);
        });`;
    const worker = new Worker(source, { eval: true, workerData: { lending, lend: reading, ids,
        url: new URL('./index.js', import.meta.url).href } });
    const id = /** @type {number} */ (await new Promise(resolve=>worker.once('message',
        resolve)));
    try
    {
        const before = lender.figures();
        assert.throws(()=>asOnAPage(()=>lender.close()), (/** @type {any} */ e)=>cannotWait(e)
            && /a lender's close with lends being read/.test(e.message));
        assert.deepEqual(lender.figures(), before, 'nothing changed');
        assert.equal(lender.settled(waiting), false, 'the lend not begun not withdrawn');
        // Still open: it lends and claims as before.
        assert.ok(lender.lend(from + 128, 64) >= 0);
        worker.postMessage('read');
        const started = performance.now();
        lender.close();
        assert.ok(performance.now() - started >= 50, 'waited the read out');
        assert.equal(lender.figures().withdrawn, 3, 'the two not begun withdrawn, the idle\'s too');
        assert.equal(lender.figures().outstanding, 0);
    }
    finally
    {
        await worker.terminate();
        table.gone(id);
    }
});

test('bytes of a thread\'s own lent: copied into the room at the lend, read stashed, nothing of a'
    + ' range claimed or pinned; a lender of them closed with leave leaves them for the borrower',
()=>{
    const l = lendingOf(4, 8192);
    const own = expected(3000, 5);
    const lend = l.lender.lend(0, 3000, { bytes: own });
    own.fill(0);
    l.lender.claim(0, 1 << 16);
    assert.equal(l.lender.figures().stashed, 0, 'no claim stashes it: it is stashed');
    assert.deepEqual(borrowed(l.borrower, lend), expected(3000, 5), 'the bytes at the lend');
    for (const [address, length, bytes] of [[1, 3, new Uint8Array(3)], [0, 4, new Uint8Array(3)],
        [0, 3, [1, 2, 3]]])
    {
        assert.throws(()=>l.lender.lend(/** @type {number} */ (address), /** @type {number} */ (
            length), { bytes: /** @type {any} */ (bytes) }), /a lend of bytes/);
    }
    const left = l.lender.lend(0, 100, { bytes: expected(100, 1) });
    assert.equal(l.lender.lend(0, 8192, { bytes: new Uint8Array(8192) }), -1,
        'no room for bytes of its own: refused');
    assert.equal(l.lender.figures().refused, 1);
    l.lender.close({ leave: true });
    assert.deepEqual(borrowed(l.borrower, left), expected(100, 1), 'left to be read');
    const next = l.lenderOf();
    assert.notEqual(next.lend(0, 8192, { bytes: new Uint8Array(8192) }), -1,
        'what was done given back by the next lender: the whole stash');
});

test('a room taken is written where it lies and lent with no copy, once: read there, given back'
    + ' as its lend is; taken and not lent, dropped, by a close, or by its lender said gone', ()=>{
    const l = lendingOf(8, 8192);
    const room = /** @type {Uint8Array} */ (l.lender.takeRoom(3000));
    assert.equal(room.length, 3000);
    assert.equal(l.lender.figures().stashFree, 8192 - 3072, 'its room taken at once');
    assert.equal(l.lender.holdsRoom(room), true);
    room.set(expected(3000, 9));
    const lend = l.lender.lend(0, 3000, { bytes: room });
    assert.throws(()=>l.lender.holdsRoom(room), /a room lent again/, 'lent: the borrower\'s');
    assert.equal(l.lender.holdsRoom(new Uint8Array(8)), false, 'bytes of its own');
    assert.throws(()=>l.lender.lend(0, 3000, { bytes: room }), /a room lent again/);
    assert.equal(l.borrower.begin(lend), room.byteOffset, 'read where it was written');
    assert.deepEqual(l.bytes().subarray(room.byteOffset, room.byteOffset + 3000),
        expected(3000, 9));
    l.borrower.done(lend);
    assert.equal(l.lender.dropRoom(room), false, 'a room lent is no longer the lender\'s');
    // Its first bytes alone, as a part of it from its start; a view of any other start
    // is bytes of its own, copied.
    const part = /** @type {Uint8Array} */ (l.lender.takeRoom(4096));
    part.set(expected(4096, 3));
    assert.throws(()=>l.lender.lend(0, 4097, { bytes: new Uint8Array(part.buffer, part.byteOffset,
        4097) }), /4097 bytes lent of a room of 4096/, 'no longer than the room');
    const inside = l.lender.lend(0, 100, { bytes: part.subarray(100, 200) });
    const first = l.lender.lend(0, 1000, { bytes: part.subarray(0, 1000) });
    assert.notEqual(l.borrower.begin(inside), part.byteOffset + 100,
        'copied into a room of its own');
    l.borrower.done(inside);
    assert.deepEqual(borrowed(l.borrower, first), expected(1000, 3), 'its first 1000 bytes');
    assert.equal(l.lender.figures().outstanding, 0);
    // No room now: null, counted as a lend refused.
    const whole = /** @type {Uint8Array} */ (l.lender.takeRoom(8192));
    const refused = l.lender.figures().refused;
    assert.equal(l.lender.takeRoom(1), null);
    assert.equal(l.lender.figures().refused, refused + 1);
    assert.throws(()=>l.lender.takeRoom(8193), RangeError, 'past the stash');
    assert.equal(l.lender.dropRoom(new Uint8Array(8)), false, 'bytes of its own: no room');
    assert.equal(l.lender.dropRoom(whole), true, 'taken and not lent: dropped');
    assert.equal(l.lender.dropRoom(whole), false);
    assert.equal(l.lender.figures().stashFree, 8192);
    assert.equal(l.lender.figures().outstanding, 0);
    // A lend of a room taken back: the room the lender's again, the lend taken back lost.
    const again = /** @type {Uint8Array} */ (l.lender.takeRoom(2048));
    again.set(expected(2048, 1));
    const taken = l.lender.lend(0, 2048, { bytes: again });
    assert.equal(l.lender.withdraw(taken), true);
    assert.equal(l.lender.holdsRoom(again), true);
    assert.equal(l.borrower.begin(taken), -1, 'the lend taken back is lost');
    const relent = l.lender.lend(0, 2048, { bytes: again });
    assert.notEqual(relent, taken);
    assert.deepEqual(borrowed(l.borrower, relent), expected(2048, 1));
});

test('a room taken and not lent is dropped by a close with leave, which leaves one lent for its'
    + ' borrower; by a close; and by its lender said gone', ()=>{
    const l = lendingOf(8, 8192);
    assert.notEqual(l.lender.takeRoom(1024), null);
    const sent = /** @type {Uint8Array} */ (l.lender.takeRoom(1024));
    sent.set(expected(1024, 4));
    const left = l.lender.lend(0, 1024, { bytes: sent });
    l.lender.close({ leave: true });
    assert.deepEqual(borrowed(l.borrower, left), expected(1024, 4), 'left to be read');
    const next = l.lenderOf();
    assert.equal(next.figures().outstanding, 0, 'the room not lent dropped, the one read done');
    const withdrawn = /** @type {Uint8Array} */ (next.takeRoom(8192));
    next.close();
    assert.equal(next.dropRoom(withdrawn), false, 'a close holds no room after it');
    const dying = l.lenderOf();
    assert.equal(dying.figures().outstanding, 0, 'what a close held withdrawn');
    dying.takeRoom(8192);
    assert.equal(l.table.gone(idOf(dying)), true);
    assert.notEqual(l.lenderOf().takeRoom(8192), null, 'the whole stash again');
});

test('a short lend does not sit in a long idle room: a slot keeps its room for a lend of up to'
    + ' twice its grains, and else gives it back to the stash and places one that fits', ()=>{
    const l = lendingOf(2, 8192);
    const first = l.lender.lend(0, 8192, { bytes: new Uint8Array(8192) });
    const at = l.borrower.begin(first);
    l.borrower.done(first);
    // Within twice: the slot's idle room taken again, nothing placed.
    const near = l.lender.lend(0, 4097, { bytes: new Uint8Array(4097) });
    assert.equal(l.borrower.begin(near), at, 'the idle room, reused');
    l.borrower.done(near);
    // Short, and held: a room of its own, the long one back in the stash for the next.
    const room = /** @type {Uint8Array} */ (l.lender.takeRoom(1024));
    assert.equal(l.lender.figures().stashFree, 8192 - 1024, 'it holds 1 KiB, not 8');
    assert.notEqual(l.lender.takeRoom(4096), null, 'the rest of the stash free beside it');
    assert.equal(l.lender.dropRoom(room), true);
});

test('rooms taken and lent go as bytes of a thread\'s own lent do: over seeded random programs'
    + ' the borrower reads the same bytes, the figures are the same at every step, and every room'
    + ' comes back', ()=>{
    for (let seed = 1; seed <= 40; seed++)
    {
        let state = seed * 2654435761 >>> 0;
        /** @param {number} below */
        const random = below=>{
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            return state % below;
        };
        const own = lendingOf(64, 1 << 16);
        const rooms = lendingOf(64, 1 << 16);
        /** @type {{ own: number, room: number, bytes: Uint8Array, view: Uint8Array | null }[]} */
        const out = [];
        let refused = 0;
        /** What each borrower reads of lend pair `k`, or null where it is lost. @param {number} k */
        const read = k=>{
            const [one] = out.splice(k, 1);
            const a = borrowed(own.borrower, one.own);
            const b = borrowed(rooms.borrower, one.room);
            assert.deepEqual(b, a, `seed ${seed}: what is read`);
            assert.deepEqual(a, one.bytes, `seed ${seed}: the bytes lent`);
        };
        for (let step = 0; step < 300; step++)
        {
            const act = random(9);
            if (act < 5)
            {
                // One length in four up to the whole stash.
                const length = 1 + random(random(4) === 0 ? 1 << 16 : 9000);
                const bytes = Uint8Array.from({ length }, (_, k)=>(seed + step + k * 13) & 255);
                const view = rooms.lender.takeRoom(length);
                const a = own.lender.lend(0, length, { bytes });
                let b;
                if (view === null)
                {
                    // Refused as a lend of the bytes is, then lent as they are.
                    refused++;
                    b = rooms.lender.lend(0, length, { bytes });
                }
                else
                {
                    view.set(bytes);
                    b = rooms.lender.lend(0, length, { bytes: view.subarray(0, length) });
                    // Bytes changed in their own memory after the lend: not in the lend.
                    bytes.fill(0);
                    bytes.set(view.subarray(0, length));
                }
                assert.equal(b < 0, a < 0, `seed ${seed}: refused alike`);
                if (a >= 0)
                {
                    out.push({ own: a, room: b, bytes: bytes.slice(), view });
                }
                else if (view !== null)
                {
                    rooms.lender.dropRoom(view);
                }
            }
            else if (act < 8 && out.length > 0)
            {
                read(random(out.length));
            }
            else if (act === 8 && out.length > 0)
            {
                // Taken back unread: the room the lender's again, dropped.
                const [one] = out.splice(random(out.length), 1);
                assert.equal(own.lender.withdraw(one.own), true);
                assert.equal(rooms.lender.withdraw(one.room), true);
                if (one.view !== null)
                {
                    assert.equal(rooms.lender.dropRoom(one.view), true);
                }
            }
            // A room refused is a lend refused, and its bytes then refused or lent as they
            // are: walking for idle rooms again where they are refused.
            const mine = own.lender.figures();
            assert.deepEqual({ ...rooms.lender.figures(), idleWalks: 0 }, { ...mine,
                idleWalks: 0, refused: mine.refused + refused }, `seed ${seed}, step ${step}:`
                + ' the figures');
        }
        while (out.length > 0)
        {
            read(0);
        }
        for (const l of [own, rooms])
        {
            assert.equal(l.lender.figures().outstanding, 0, `seed ${seed}: nothing out`);
            assert.notEqual(l.lender.takeRoom(1 << 16), null, `seed ${seed}: every room back`);
        }
    }
});

test('a lending placed in a SharedArrayBuffer, its sides of no identity: each held for the'
    + ' lending\'s life, never repaired', ()=>{
    const memory = new SharedArrayBuffer(lendingBytes({ slots: 4, stash: 4096 }));
    const lending = createLendingMemory({ memory, at: 0, slots: 4, stash: 4096 });
    const lender = openLender(lending, {}, { identity: undefined });
    const borrower = openBorrower(lending, {}, { identity: undefined });
    assert.throws(()=>openLender(lending, {}, { identity: undefined }), /open already/);
    const lend = lender.lend(0, 10, { bytes: expected(10, 2) });
    assert.deepEqual(borrowed(borrower, lend), expected(10, 2));
    assert.equal(lender.gone(1), false, 'no table to say a side gone');
    lender.close();
    borrower.close();
    openLender(lending, {}, { identity: undefined }).close();
});

/**
 * Whether the whole stash, 8 KiB, is one room: a lend as long as it, claimed, is stashed with no
 * wait. The lend read after.
 *
 * @param {ReturnType<typeof openLender>} lender @param {number} at
 */
const wholeStash = (lender, at)=>{
    const lend = lender.lend(at, 8192);
    const whole = lend >= 0 && lender.claim(at, 1, { wait: false }) === 0;
    lender.withdraw(lend);
    return whole;
};

/**
 * A stash of 8 KiB with every other room of 1 KiB out: four rooms of 1 KiB free, no
 * two together. The lends out, the even ones.
 *
 * @param {ReturnType<typeof lendingOf>} l
 */
const fragmented = l=>{
    const lends = Array.from({ length: 8 }, (_, k)=>l.lender.lend(l.from + k * 1024, 1024));
    l.lender.claim(l.from, 8192);
    for (let k = 1; k < 8; k += 2)
    {
        l.borrower.borrow(lends[k], ()=>{});
    }
    return lends.filter((_, k)=>k % 2 === 0);
};

test('a lend no one room of the stash holds is made of pieces, one lend: claimed, its bytes read'
    + ' back whole and in order, by borrow and by copyInto; without pieces it is refused', ()=>{
    const l = lendingOf(16, 8192);
    fragmented(l);
    fill(l.bytes(), l.from + 9000, 3000, 11);
    const plain = l.lender.lend(l.from + 9000, 3000);
    assert.equal(l.lender.claim(l.from + 9000, 3000, { wait: false }), 1,
        'no one room holds its copy');
    assert.equal(l.lender.withdraw(plain), true);
    const lend = l.lender.lend(l.from + 9000, 3000, { pieces: true });
    assert.notEqual(lend, -1);
    l.lender.claim(l.from + 9000, 3000);
    assert.equal(l.lender.figures().pieced, 1);
    l.bytes().fill(0, l.from + 9000, l.from + 12000);
    assert.equal(l.borrower.begin(lend), IN_PIECES, 'stashed in pieces');
    l.borrower.done(lend);
    const other = l.lender.lend(l.from + 9000, 3000, { pieces: true });
    fill(l.bytes(), l.from + 9000, 3000, 11);
    l.lender.claim(l.from + 9000, 3000);
    /** @type {number[]} */
    const ats = [];
    const joined = new Uint8Array(3000);
    assert.equal(l.borrower.borrow(other, (bytes, offset, length, at)=>{
        ats.push(at, length);
        joined.set(bytes.subarray(offset, offset + length), at);
    }), true);
    assert.deepEqual(joined, expected(3000, 11), 'the pieces in order, byte for byte');
    assert.ok(ats.length / 2 > 1, `${ats.length / 2} pieces`);
    assert.equal(ats[0], 0);
    const third = l.lender.lend(l.from + 9000, 3000, { pieces: true });
    l.lender.claim(l.from + 9000, 3000);
    const into = new Uint8Array(3010);
    assert.equal(l.borrower.copyInto(third, into, 10), true);
    assert.deepEqual(into.subarray(10), expected(3000, 11), 'copied out whole');
    // The slot of a lend of pieces done, lent again small: a room of its own, its list's not.
    const small = l.lender.lend(l.from + 9000, 100);
    l.lender.claim(l.from + 9000, 100);
    l.bytes().fill(0, l.from + 9000, l.from + 9100);
    assert.deepEqual(borrowed(l.borrower, small), expected(100, 11), 'a small lend after');
    // Read in place, a lend of pieces is the range where it was lent.
    fill(l.bytes(), l.from + 9000, 3000, 11);
    const fourth = l.lender.lend(l.from + 9000, 3000, { pieces: true });
    const inPlace = new Uint8Array(3000);
    assert.equal(l.borrower.copyInto(fourth, inPlace), true);
    assert.deepEqual(inPlace, expected(3000, 11));
});

test('a lend of pieces gives back every room of its list: once done the whole stash is one room'
    + ' again; a copy that needs more than the stash has finds no room, nothing kept', ()=>{
    const l = lendingOf(16, 8192);
    const out = fragmented(l);
    const lend = l.lender.lend(l.from + 9000, 3000, { pieces: true });
    l.lender.claim(l.from + 9000, 3000);
    const more = l.lender.lend(l.from + 12_000, 2000, { pieces: true });
    assert.equal(l.lender.claim(l.from + 12_000, 2000, { wait: false }), 1,
        'no room left for its copy');
    assert.equal(l.lender.withdraw(more), true);
    assert.equal(l.borrower.figures().stashFree, 8192 - 4096 - 3072 - 512);
    l.borrower.borrow(lend, ()=>{});
    for (const each of out)
    {
        l.borrower.borrow(each, ()=>{});
    }
    assert.equal(wholeStash(l.lender, l.from), true, 'the whole stash one room');
});

test('a lender stopped after every change of a lend of pieces and its claim, then said gone: the'
    + ' stash is whole and lends on', ()=>{
    for (const claimed of [false, true])
    {
        for (let stop = 1; ; stop++)
        {
            const l = lendingOf(16, 8192);
            const out = fragmented(l);
            const lend = claimed ? l.lender.lend(l.from, 3000, { pieces: true }) : -1;
            const dying = l.lender;
            if (!stoppedAt(l.arena.memory, stop, ()=>(claimed
                ? l.lender.claim(l.from, 3000) : out.push(l.lender.lend(l.from, 3000,
                    { pieces: true })))))
            {
                break;
            }
            const said = `${claimed ? 'claim' : 'lend'}, stopped at change ${stop}`;
            assert.equal(l.table.gone(idOf(dying)), true, said);
            const lender = l.lenderOf();
            for (const each of [...out, lend].filter(n=>n >= 0))
            {
                l.borrower.borrow(each, ()=>{});
            }
            assert.equal(l.borrower.figures().outstanding, 0, `${said}: every lend given back`);
            assert.equal(wholeStash(lender, l.from), true, `${said}: the whole stash one room`);
        }
    }
});

/** A borrower's index of the lends it was told of: its pages. */
const PAGE = 1 << 16;

/** A generator of numbers from `seed`, the same each run. @param {number} seed */
const randomOf = seed=>{
    let state = seed >>> 0;
    return (/** @type {number} */ below)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state % below;
    };
};

test('lends over a range, read at page edges, partly and wholly covered, several over one page:'
    + ' the newest decides each byte, stashed or in place, and the rest is the memory', ()=>{
    const kinds = { stashed: 0 };
    for (let seed = 1; seed <= 12; seed++)
    {
        const random = randomOf(seed);
        const data = 4 * PAGE;
        // A stash the lends fill, so a lend in pieces finds rooms apart.
        const l = lendingOf(256, 1 << 17, data);
        const { from, lender, borrower } = l;
        const memory = ()=>l.bytes().subarray(from, from + data);
        memory().forEach((_, k, bytes)=>{
            bytes[k] = random(256);
        });
        /** Each lend not withdrawn: its range and its bytes as lent, oldest first. */
        const lends = /** @type {{ lend: number, at: number, bytes: Uint8Array }[]} */ ([]);
        for (let k = 0; k < 80; k++)
        {
            // Ranges about the page edges as often as anywhere.
            const length = 1 + random(random(2) === 0 ? 64 : PAGE / 2);
            const edge = random(2) === 0 ? random(4) * PAGE - random(length) : random(data);
            const at = Math.max(0, Math.min(data - length, edge));
            const lend = lender.lend(from + at, length, random(2) === 0 ? { pieces: true }
                : undefined);
            if (lend < 0)
            {
                continue;
            }
            assert.equal(borrower.expect(lend), true);
            lends.push({ lend, at, bytes: memory().slice(at, at + length) });
            const act = random(4);
            if (act === 0)
            {
                // Claimed, then written: the lend reads as it was, the memory as it is.
                const over = random(length);
                lender.claim(from + at + over, 1);
                memory()[at + over] ^= 0xff;
            }
            else if (act === 1 && lends.length > 1)
            {
                const gone = lends.splice(random(lends.length - 1), 1)[0];
                lender.withdraw(gone.lend);
                // Its range free to write: nobody reads that lend now.
                lender.claim(from + gone.at, gone.bytes.length);
                memory()[gone.at] ^= 0x55;
            }
            else if (act === 2 && lends.length > 0 && random(2) === 0)
            {
                // A call played: the lends its range reached read and done, their rooms
                // back to the stash between the rooms still held.
                const one = lends[random(lends.length)];
                borrower.readInto(from + one.at, one.bytes.length, new Uint8Array(
                    one.bytes.length));
                borrower.finish();
                for (let i = lends.length - 1; i >= 0; i--)
                {
                    if (lends[i].at < one.at + one.bytes.length
                        && lends[i].at + lends[i].bytes.length > one.at)
                    {
                        lends.splice(i, 1);
                    }
                }
            }
        }
        /** The range as the model has it. @param {number} at @param {number} length */
        const model = (at, length)=>{
            const out = memory().slice(at, at + length);
            for (const one of lends)
            {
                const start = Math.max(at, one.at);
                const end = Math.min(at + length, one.at + one.bytes.length);
                if (start < end)
                {
                    out.set(one.bytes.subarray(start - one.at, end - one.at), start - at);
                }
            }
            return out;
        };
        for (let k = 0; k < 60; k++)
        {
            const length = 1 + random(random(2) === 0 ? 300 : 2 * PAGE);
            const at = Math.max(0, Math.min(data - length, random(2) === 0
                ? random(5) * PAGE - random(length) : random(data)));
            const target = new Uint8Array(length + 3);
            borrower.readInto(from + at, length, target, 3);
            const said = `seed ${seed}: [${at}, +${length})`;
            assert.deepEqual(target.subarray(3), model(at, length), said);
            const view = borrower.viewOf(from + at, length);
            if (view !== null)
            {
                assert.deepEqual(view, model(at, length), `${said}, a view`);
            }
            const over = lends.some(one=>one.at < at + length && one.at + one.bytes.length > at);
            assert.ok(over || view !== null, `${said}: no lend over it, a view of the memory`);
        }
        // Every lend left was reached or not: the read's are done by finish, the rest
        // still out until read.
        borrower.finish();
        for (const one of lends)
        {
            borrower.readInto(from + one.at, one.bytes.length, new Uint8Array(one.bytes.length));
        }
        borrower.finish();
        assert.equal(lender.figures().outstanding, 0, 'every lend done');
        kinds.stashed += lender.figures().stashed;
    }
    assert.ok(kinds.stashed > 0, 'stashed lends met');
});

/**
 * `count` lends of one byte told and read at once, `step` bytes apart, every eighth
 * claimed and its byte written after (a claim's copy takes a room of the stash): the
 * read's bytes are the lends' where they lie, the memory's between. A read meets them
 * in a row, by address and by age alike.
 *
 * @param {number} count @param {number} step
 */
const readOverMany = (count, step)=>{
    const data = count * step;
    const l = lendingOf(count, 1 << 20, data);
    const { from, lender, borrower } = l;
    const memory = ()=>l.bytes().subarray(from, from + data);
    memory().forEach((_, k, bytes)=>{
        bytes[k] = k * 13 & 255;
    });
    const before = memory().slice();
    for (let k = 0; k < count; k++)
    {
        const lend = lender.lend(from + k * step, 1);
        assert.ok(lend >= 0, `lend ${k}`);
        assert.equal(borrower.expect(lend), true);
        if (k % 8 === 1)
        {
            lender.claim(from + k * step, 1);
            memory()[k * step] ^= 0xff;
        }
    }
    // Between the lends, written: read as it is now.
    const expectedNow = before.slice();
    for (let k = 0; k < data; k++)
    {
        if (k % step !== 0)
        {
            memory()[k] ^= 0x0f;
            expectedNow[k] ^= 0x0f;
        }
    }
    const read = new Uint8Array(data);
    borrower.readInto(from, data, read);
    assert.deepEqual(read, expectedNow);
    borrower.finish();
    assert.equal(lender.figures().outstanding, 0, 'every lend read and done');
};

test('the last slot stays reachable on both sides of the signed 16-bit index limit', ()=>{
    for (const slots of [32768, 65536])
    {
        const { lender, borrower, from } = lendingOf(slots, 4096);
        let last = -1;
        for (let k = 0; k < slots; k++)
        {
            last = lender.lend(from + k, 1);
            assert.ok(last >= 0);
        }
        assert.equal(last & (slots - 1), slots - 1);
        assert.equal(borrower.expect(last), true);
        assert.deepEqual(outOverOf(lender, from + slots - 1, 1), [last]);
        assert.deepEqual(lendsOver(borrower, from + slots - 1, 1), [last]);
        assert.equal(lender.claim(from + slots - 1, 1), 0);
        assert.deepEqual(outOverOf(lender, from + slots - 1, 1), []);
        borrower.finish();
        lender.close();
        borrower.close();
    }
});

test('a read over 16384 lends of one byte in a row: each byte its lend\'s, the read\'s depth'
    + ' not the lends\' count', ()=>{
    readOverMany(16384, 1);
});

test('a read over 8192 lends of one byte, a byte apart: the lends\' bytes and the memory\'s'
    + ' between, in turn', ()=>{
    readOverMany(8192, 2);
});

test('lends laid over each other at random, each claimed and its range written after: a read'
    + ' answers as the bytes written oldest lend to newest', ()=>{
    for (let seed = 1; seed <= 8; seed++)
    {
        const random = randomOf(seed);
        const data = 4096;
        const l = lendingOf(1024, 1 << 21, data);
        const { from, lender, borrower } = l;
        const memory = ()=>l.bytes().subarray(from, from + data);
        memory().forEach((_, k, bytes)=>{
            bytes[k] = random(256);
        });
        /** Each lend told, oldest first: its range and its bytes as lent. */
        const lends = /** @type {{ at: number, bytes: Uint8Array }[]} */ ([]);
        for (let k = 0; k < 600; k++)
        {
            const length = 1 + random(random(4) === 0 ? 512 : 24);
            const at = random(data - length + 1);
            const lend = lender.lend(from + at, length);
            assert.ok(lend >= 0, `seed ${seed}: lend ${k}`);
            assert.equal(borrower.expect(lend), true);
            lends.push({ at, bytes: memory().slice(at, at + length) });
            // Stashed, then written: the next lend over it holds other bytes.
            lender.claim(from + at, length);
            for (let i = at; i < at + length; i++)
            {
                memory()[i] = random(256);
            }
        }
        const model = memory().slice();
        for (const one of lends)
        {
            model.set(one.bytes, one.at);
        }
        for (let k = 0; k < 40; k++)
        {
            const length = 1 + random(data);
            const at = random(data - length + 1);
            const target = new Uint8Array(length + 5);
            borrower.readInto(from + at, length, target, 5);
            assert.deepEqual(target.subarray(5), model.subarray(at, at + length),
                `seed ${seed}: [${at}, +${length})`);
        }
        borrower.finish();
    }
});

test('which lends cross a range, newest first, found on its pages: a lend at a page\'s edge, one'
    + ' over many pages, one withdrawn and its slot lent again', ()=>{
    const l = lendingOf(8, 1 << 20, 4 * PAGE);
    const { from, lender, borrower } = l;
    const edge = lender.lend(from + PAGE - 2, 4);
    const wide = lender.lend(from + 10, 3 * PAGE);
    const inside = lender.lend(from + 2 * PAGE + 5, 10);
    for (const lend of [edge, wide, inside])
    {
        assert.equal(borrower.expect(lend), true);
    }
    assert.deepEqual(lendsOver(borrower, from + PAGE - 1, 1), [wide, edge]);
    /** @type {number[]} */
    const into = [];
    assert.equal(borrower.over(from + 2 * PAGE + 7, 1, into), 2);
    assert.deepEqual(into, [inside, from + 2 * PAGE + 5, 10, wide, from + 10, 3 * PAGE],
        'each lend with its range, newest first');
    assert.throws(()=>borrower.over(from, 1, /** @type {any} */ (new Float64Array(6))), TypeError);
    assert.deepEqual(lendsOver(borrower, from + PAGE + 2, 1), [wide], 'past the edge lend');
    assert.deepEqual(lendsOver(borrower, from + 2 * PAGE, 3 * PAGE), [inside, wide]);
    assert.deepEqual(lendsOver(borrower, from + 3 * PAGE + 10, 100), [], 'past every lend');
    // Withdrawn and its slot lent again: the old lend is no longer the slot's.
    lender.withdraw(inside);
    const again = lender.lend(from + 3 * PAGE + 20, 8);
    assert.equal(again % 8, inside % 8, 'the same slot, a lend of its own');
    assert.equal(borrower.expect(inside), false, 'not lent now');
    const before = l.bytes().slice(from + 2 * PAGE, from + 2 * PAGE + 32);
    const read = new Uint8Array(32);
    borrower.readInto(from + 2 * PAGE, 32, read);
    assert.deepEqual(lendsOver(borrower, from + 2 * PAGE + 5, 1), [wide],
        'the withdrawn lend dropped as the read found it gone');
    assert.deepEqual(read, before, 'read from the wide lend in place: the memory as it was');
    assert.deepEqual(lendsOver(borrower, from + 3 * PAGE + 20, 8), [],
        'the slot\'s new lend, not told, is not the old one');
    borrower.finish();
    assert.deepEqual(lendsOver(borrower, from, 4 * PAGE), [edge],
        'the lends read done, unread kept');
    assert.equal(borrower.begin(again), -2, 'the new lend untouched, in place');
    borrower.done(again);
});

/**
 * Runs `meanwhile` once, as the lender's thread would, the first time `call` looks at
 * a lend's state word lent: right after a load that finds it so, and before the next;
 * or right before an exchange from it, which a move makes without a load first.
 *
 * @param {ReturnType<typeof lendingOf>} l @param {() => void} meanwhile @param {() => T} call
 * @returns {T}
 * @template T
 */
const whenLentSeen = (l, meanwhile, call)=>{
    const { load, compareExchange } = Atomics;
    let ran = false;
    /** @param {Int32Array} array @param {number} word */
    const seen = (array, word)=>{
        if (!ran && isBufferOf(l.arena.memory, array.buffer) && array.byteOffset === l.lending.at
            && (word & 7) === LEND.LENT)
        {
            Atomics.load = load;
            Atomics.compareExchange = compareExchange;
            ran = true;
            meanwhile();
        }
    };
    /** @param {Int32Array} array @param {number} at */
    const looked = (array, at)=>{
        const word = load(array, at);
        seen(array, word);
        return word;
    };
    /** @param {Int32Array} array @param {number} at @param {number} from @param {number} to */
    const moved = (array, at, from, to)=>{
        seen(array, from);
        return compareExchange(array, at, from, to);
    };
    Atomics.load = /** @type {any} */ (looked);
    Atomics.compareExchange = /** @type {any} */ (moved);
    try
    {
        return call();
    }
    finally
    {
        Atomics.load = load;
        Atomics.compareExchange = compareExchange;
        assert.ok(ran, 'the lender acted as the call looked');
    }
};

test('a lend told while the lender acts on it: claimed between expect\'s loads of its state word'
    + ' it is still its lend, told, and read as lent; withdrawn, or its slot lent again, it is'
    + ' not; one this borrower began is told no more', ()=>{
    const l = lendingOf(8, 1 << 16, PAGE);
    const { from, lender, borrower } = l;
    fill(l.bytes(), from, 300, 1);
    const claimed = lender.lend(from, 300);
    assert.equal(whenLentSeen(l, ()=>{
        lender.claim(from, 300);
        l.bytes().fill(0xee, from, from + 300);
    }, ()=>borrower.expect(claimed)), true, 'stashed meanwhile: the same lend, told');
    assert.deepEqual(lendsOver(borrower, from, 1), [claimed]);
    const read = new Uint8Array(300);
    borrower.readInto(from, 300, read);
    assert.deepEqual(read, expected(300, 1), 'read from the stash as lent');
    borrower.finish();
    // Claimed before it is told: told all the same.
    const before = lender.lend(from, 10);
    lender.claim(from, 10);
    assert.equal(borrower.expect(before), true, 'stashed before: told');
    borrower.readInto(from, 10, new Uint8Array(10));
    borrower.finish();
    // Begun as a claim stashes it: begun from the stash.
    fill(l.bytes(), from, 300, 2);
    const begun = lender.lend(from, 300);
    const where = whenLentSeen(l, ()=>{
        lender.claim(from, 300);
        l.bytes().fill(0xee, from, from + 300);
    }, ()=>borrower.begin(begun));
    assert.ok(where >= 0, `begun from the stash, not lost: ${where}`);
    assert.deepEqual(l.bytes().slice(where, where + 300), expected(300, 2));
    borrower.done(begun);
    const withdrawn = lender.lend(from, 10);
    assert.equal(whenLentSeen(l, ()=>lender.withdraw(withdrawn),
        ()=>borrower.expect(withdrawn)), false, 'withdrawn meanwhile: not lent now');
    const relent = lender.lend(from, 10);
    /** @type {number} */
    let again = -1;
    assert.equal(whenLentSeen(l, ()=>{
        lender.withdraw(relent);
        again = lender.lend(from + 100, 10);
    }, ()=>borrower.expect(relent)), false, 'its slot another lend\'s meanwhile');
    assert.equal(again & 7, relent & 7, 'the same slot');
    assert.deepEqual(lendsOver(borrower, from, PAGE), [], 'nothing told');
    // Begun by this borrower: a lend is told before it is read, never after.
    assert.equal(borrower.begin(again), IN_PLACE);
    assert.equal(borrower.expect(again), false, 'being read by this borrower: not told');
    borrower.done(again);
    assert.equal(lender.figures().outstanding, 0);
});

test('a lend told and not to be read is released: done unread from lent, stashed, or begun by a'
    + ' read, off the index, its slot and room given back; a claim stashing it as it is released,'
    + ' or waiting on it for room, goes on; one withdrawn, done or released is not out', ()=>{
    const l = lendingOf(8, 4096, PAGE);
    const { from, lender, borrower } = l;
    const lent = lender.lend(from, 100);
    assert.equal(borrower.expect(lent), true);
    assert.equal(borrower.release(lent), true, 'lent: released');
    assert.deepEqual(lendsOver(borrower, from, PAGE), [], 'off the index');
    assert.equal(lender.settled(lent), true, 'the lender finds it done');
    assert.equal(borrower.release(lent), false, 'released: not out');
    assert.equal(borrower.begin(lent), -1, 'released: not to be begun');
    // Stashed: its copy no longer read, the room the stash's again.
    const stashed = lender.lend(from, 3000);
    borrower.expect(stashed);
    lender.claim(from, 1);
    assert.equal(lender.figures().stashFree, 4096 - 3072);
    assert.equal(borrower.release(stashed), true, 'stashed: released');
    assert.equal(lender.figures().stashFree, 4096, 'its room no copy\'s');
    // Claimed as it is released: the claim finds it done and copies nothing.
    const racing = lender.lend(from, 3000);
    borrower.expect(racing);
    assert.equal(whenLentSeen(l, ()=>lender.claim(from, 3000), ()=>borrower.release(racing)),
        true, 'stashed meanwhile: released all the same');
    assert.equal(lender.settled(racing), true);
    assert.equal(lender.claim(from, 3000), 0);
    assert.deepEqual([lender.figures().outstanding, lender.figures().stashFree], [0, 4096]);
    // Begun by a read and not finished.
    const begun = lender.lend(from, 10);
    borrower.expect(begun);
    borrower.readInto(from, 1, new Uint8Array(1));
    assert.equal(borrower.release(begun), true, 'begun: released');
    borrower.finish();
    assert.equal(lender.settled(begun), true);
    // Withdrawn: not out.
    const withdrawn = lender.lend(from, 10);
    borrower.expect(withdrawn);
    lender.withdraw(withdrawn);
    assert.equal(borrower.release(withdrawn), false, 'withdrawn: not out');
    assert.deepEqual(lendsOver(borrower, from, PAGE), [], 'off the index all the same');
    // A claim waiting for room on a lend longer than the stash: released meanwhile,
    // the claim goes on.
    const long = lender.lend(from, 6000);
    borrower.expect(long);
    let released = false;
    const unserve = serveWhileWaiting(()=>{
        released ||= borrower.release(long);
    });
    try
    {
        assert.equal(lender.claim(from, 6000), 0);
    }
    finally
    {
        unserve();
    }
    assert.ok(released, 'released while the claim waited');
    assert.deepEqual([lender.figures().roomless, lender.figures().waited], [1, 1]);
    assert.deepEqual([lender.figures().outstanding, lender.figures().stashFree], [0, 4096]);
});

test('a view where one source holds the whole range: the memory with no lend over it, the newest'
    + ' lend in place, whole in the stash or within a piece; none across two sources or two pieces',
()=>{
    const l = lendingOf(8, 1 << 14, 2 * PAGE);
    const { from, lender, borrower } = l;
    const bytes = l.bytes();
    bytes.fill(9, from, from + 2 * PAGE);
    assert.equal(borrower.viewOf(from, 100)?.buffer, bytes.buffer, 'the memory itself');
    const placed = lender.lend(from, 100);
    borrower.expect(placed);
    const stashed = lender.lend(from + 200, 100);
    borrower.expect(stashed);
    lender.claim(from + 200, 1);
    bytes[from + 200] = 1;
    const inPlace = borrower.viewOf(from + 10, 20);
    assert.ok(inPlace !== null && inPlace.byteOffset === from + 10, 'in place, where it lies');
    const inStash = borrower.viewOf(from + 210, 20);
    assert.ok(inStash !== null && inStash.byteOffset !== from + 210 && inStash[0] === 9,
        'in the stash');
    assert.equal(borrower.viewOf(from + 150, 100), null, 'the memory and a lend: copied');
    borrower.finish();
    // Pieces: the stash cut so no one room holds the lend.
    const keep = [0, 1, 2, 3].map(k=>lender.lend(from + PAGE + k * 4096, 4096));
    lender.claim(from + PAGE, 4 * 4096);
    lender.withdraw(keep[1]);
    lender.withdraw(keep[3]);
    const lent = Uint8Array.from({ length: 6000 }, (_, k)=>(k * 13) & 255);
    bytes.set(lent, from + 1000);
    const pieced = lender.lend(from + 1000, 6000, { pieces: true });
    assert.ok(pieced >= 0);
    borrower.expect(pieced);
    lender.claim(from + 1000, 1);
    bytes.fill(0, from + 1000, from + 7000);
    assert.equal(borrower.viewOf(from + 1000, 6000), null, 'across pieces: copied');
    assert.deepEqual(borrower.viewOf(from + 1100, 100), lent.subarray(100, 200),
        'within one piece: a view of it');
    // Whole, and parts about where the first piece ends (4096 bytes in).
    for (const [at, length] of [[0, 6000], [4000, 200], [4096, 10], [10, 4086], [5999, 1]])
    {
        const read = new Uint8Array(length);
        borrower.readInto(from + 1000 + at, length, read);
        assert.deepEqual(read, lent.subarray(at, at + length), `[${at}, +${length})`);
    }
    assert.equal(lender.figures().pieced, 1, 'in pieces');
    borrower.finish();
});

test('the lender answers which of its lends read a range in place: a lend at a page\'s edge, one'
    + ' over many; done, withdrawn or stashed by a claim it is out no more, each by itself and in'
    + ' any order, and one never read holds only its own pages', ()=>{
    const l = lendingOf(16, 1 << 20, 8 * PAGE);
    const { from, lender, borrower } = l;
    const page = (/** @type {number} */ n)=>from + n * 4096;
    // Ten lends of two pages each, the first never read.
    const lends = Array.from({ length: 10 }, (_, k)=>lender.lend(page(2 * k) + 100, 8192));
    assert.deepEqual(outOverOf(lender, page(0), 4096), [lends[0]]);
    assert.deepEqual(outOverOf(lender, page(2) + 99, 2).sort(), [lends[0], lends[1]].sort(),
        'two lends at a page\'s edge');
    assert.equal(outOverOf(lender, page(0), 20 * 4096).length, 10);
    // Read and done out of order, all but the first: each out no more as it is done.
    for (const k of [7, 3, 9, 1, 5, 2, 8, 4, 6])
    {
        assert.equal(outOverOf(lender, page(2 * k + 1), 1).includes(lends[k]), true);
        borrower.borrow(lends[k], ()=>{});
        assert.equal(outOverOf(lender, page(2 * k + 1), 1).includes(lends[k]), false, `${k} done`);
    }
    assert.deepEqual(outOverOf(lender, page(0), 20 * 4096), [lends[0]],
        'the lend never read holds its own pages, none of the others');
    // Being read in place: out; stashed by a claim: out no more, the read goes on.
    const reading = lender.lend(page(30), 4096);
    assert.equal(borrower.begin(reading), IN_PLACE);
    assert.deepEqual(outOverOf(lender, page(30), 4096), [reading]);
    borrower.done(reading);
    assert.equal(lender.claim(page(0), 4096), 0);
    assert.deepEqual(outOverOf(lender, page(0), 20 * 4096), [], 'stashed: nothing reads the range');
    assert.equal(lender.figures().outstanding, 1, 'still the borrower\'s to read, from the stash');
    // Withdrawn, and its slot lent again: the new lend is answered by its own name.
    const gone = lender.lend(page(40), 4096);
    lender.withdraw(gone);
    assert.deepEqual(outOverOf(lender, page(40), 4096), []);
    const again = lender.lend(page(41), 4096);
    assert.deepEqual(outOverOf(lender, page(40), 2 * 4096), [again]);
    assert.notEqual(again, gone);
});

test('a page\'s question walks what may cross the page and is out: a lend done leaves the index'
    + ' as a walk meets it, and short lends elsewhere are not walked, however many', ()=>{
    const { from, lender, borrower } = lendingOf(4096, 1 << 20, 8 << 20);
    const page = 4096;
    /** The entries of the lender's index `ask` met. @param {() => void} ask */
    const walkOf = ask=>{
        const before = lender.figures().walked;
        ask();
        return lender.figures().walked - before;
    };
    // A buffer re-lent at one address, as a game's constants each draw: 1000 lends of
    // one class.
    const hot = Array.from({ length: 1000 }, (_, k)=>lender.lend(from, 256 + (k & 255)));
    // Elsewhere, out: 300 short lends of every class below a page over 2 MiB, and 60
    // textures of 4 KiB to 256 KiB past them.
    for (let k = 0; k < 300; k++)
    {
        lender.lend(from + (1 << 20) + k * 7000, 16 << (k % 7));
    }
    for (let k = 0, at = from + (4 << 20); k < 60; at += 4096 << (k++ % 7))
    {
        lender.lend(at, 4096 << (k % 7));
    }
    // All but the last 10 read and done by the borrower, none given back yet: the
    // lender gives a slot back at a lend.
    hot.slice(0, 990).forEach(lend=>borrower.borrow(lend, ()=>{}));
    assert.equal(lender.figures().outstanding, 370);
    // A page nothing crosses: a step or two of chains other classes share, not the
    // short lends' classes walked whole.
    assert.ok(walkOf(()=>outOverOf(lender, from + 64 * page, page)) <= 4, 'a page of nothing');
    // The hot page: the lends done met once, and let go of; the next asks meet the 10.
    let found = /** @type {number[]} */ ([]);
    const first = walkOf(()=>{
        found = outOverOf(lender, from, page);
    });
    assert.deepEqual(found.sort(), hot.slice(990).sort());
    assert.ok(first <= 1000 + 4, `the first ask: ${first}`);
    for (let k = 0; k < 64; k++)
    {
        const walk = walkOf(()=>{
            found = outOverOf(lender, from + (k & 1) * 100, page - (k & 1) * 100);
        });
        assert.equal(found.length, 10);
        assert.ok(walk <= 10 + 4, `ask ${k}: ${walk} met`);
    }
    // A lend met and not crossed is kept, and one read in place met by a claim that
    // does not wait: each found again.
    const near = lender.lend(from + 32 * page + 3000, 100);
    const reading = lender.lend(from + 32 * page + 100, 100);
    assert.equal(borrower.begin(reading), IN_PLACE);
    assert.deepEqual(outOverOf(lender, from + 32 * page, 50), []);
    const stashing = walkOf(()=>{
        assert.equal(lender.claim(from + 32 * page, page, { wait: false }), 1);
    });
    // The lend the claim stashed left the index as it was stashed.
    assert.equal(walkOf(()=>{
        assert.deepEqual(outOverOf(lender, from + 32 * page, page), [reading]);
    }), stashing - 1);
    assert.ok(borrower.begin(near) >= 0, 'stashed by the claim: read from the stash');
    borrower.done(near);
    borrower.done(reading);
    // A lend done met by a claim leaves the index too.
    const once = walkOf(()=>lender.claim(from + 32 * page, page));
    assert.equal(walkOf(()=>lender.claim(from + 32 * page, page)), once - 1);
    // Each side counts its own index's walks: the borrower's `over` none of the lender's.
    const told = lender.lend(from + 40 * page, 100);
    assert.equal(borrower.expect(told), true);
    const walks = [lender.figures().walked, borrower.figures().walked];
    assert.deepEqual(lendsOver(borrower, from + 40 * page, 1), [told]);
    assert.deepEqual([lender.figures().walked, borrower.figures().walked],
        [walks[0], walks[1] + 1]);
    assert.throws(()=>lender.outOver(from, 1, /** @type {any} */ (undefined)), TypeError,
        'an array of the caller\'s');
    borrower.borrow(told, ()=>{});
});

test('a claim of what one lend lent meets the lends that start near it, not every short lend of'
    + ' its page: on either side, however many share the page', ()=>{
    const { from, lender, borrower } = lendingOf(2048, 1 << 20, 1 << 20);
    const most = [0, 0];
    // 1024 lends of one byte, a byte apart, all in one page or two, each fourth claimed
    // as it is lent and each told: the claim's walk, and the borrower's of the lend's byte.
    for (let k = 0; k < 1024; k++)
    {
        const lend = lender.lend(from + 2 * k, 1);
        assert.equal(borrower.expect(lend), true);
        if (k % 4 !== 1)
        {
            continue;
        }
        const walks = [lender.figures().walked, borrower.figures().walked];
        assert.equal(lender.claim(from + 2 * k, 1), 0);
        assert.deepEqual(lendsOver(borrower, from + 2 * k, 1), [lend]);
        most[0] = Math.max(most[0], lender.figures().walked - walks[0]);
        most[1] = Math.max(most[1], borrower.figures().walked - walks[1]);
    }
    // Two buckets of a lend's own width, a lend each, and what shares their chains -
    // where the page's buckets met every lend out before it.
    assert.ok(most[0] <= 6 && most[1] <= 6, `entries met at most: ${most.join(' and ')}`);
});

test('lends out past the stash are not refused: no room is taken at the lend; a claim takes one'
    + ' as it copies, and rooms lends keep idle go back where a claim finds none', ()=>{
    const { from, bytes, lender, borrower } = lendingOf(64, 4096, 1 << 16);
    fill(bytes(), from, 40_000, 3);
    const all = expected(40_000, 3);
    const lends = Array.from({ length: 40 }, (_, k)=>lender.lend(from + k * 1000, 1000));
    assert.ok(lends.every(lend=>lend >= 0), 'every lend lent');
    let figures = lender.figures();
    assert.deepEqual([figures.refused, figures.outstanding, figures.stashFree, figures.roomless],
        [0, 40, 4096, 0], '40 000 bytes out, no room held');
    // Four claimed: each copied into a room taken now, the stash full of them.
    assert.equal(lender.claim(from, 4000), 0);
    assert.deepEqual([lender.figures().stashed, lender.figures().stashFree], [4, 0]);
    bytes().fill(0, from, from + 4000);
    for (let k = 0; k < 4; k++)
    {
        assert.deepEqual(borrowed(borrower, lends[k]), all.subarray(k * 1000, k * 1000 + 1000));
    }
    // Their rooms kept idle in their slots, lent again: a claim finds them.
    for (let k = 4; k < 40; k += 9)
    {
        lender.claim(from + k * 1000, 1000);
        bytes().fill(0, from + k * 1000, from + k * 1000 + 1000);
        assert.deepEqual(borrowed(borrower, lends[k]), all.subarray(k * 1000, k * 1000 + 1000));
    }
    for (let k = 4; k < 40; k++)
    {
        if ((k - 4) % 9 !== 0)
        {
            assert.deepEqual(borrowed(borrower, lends[k]), all.subarray(k * 1000,
                k * 1000 + 1000), `lend ${k} read in place`);
        }
    }
    figures = lender.figures();
    assert.deepEqual([figures.outstanding, figures.stashFree, figures.waited, figures.roomless],
        [0, 4096, 0, 0]);
    // A lend of the whole stash finds it whole at its claim: no room kept idle holds it.
    fill(bytes(), from, 4096, 8);
    const whole = lender.lend(from, 4096);
    assert.equal(lender.claim(from, 1), 0);
    assert.equal(lender.figures().stashed, 9, 'stashed, not waited for');
    bytes().fill(0, from, from + 4096);
    assert.deepEqual(borrowed(borrower, whole), expected(4096, 8));
});

test('a claim that finds no room for its copy waits for the read, the batch sent first, counted'
    + ' roomless; a lend longer than the stash is lent and claimed the same', ()=>{
    const { from, bytes, lenderOf, borrower } = lendingOf(8, 4096, 1 << 16);
    fill(bytes(), from, 10_000, 5);
    let asked = 0;
    const lender = lenderOf({}, 10_000, ()=>{
        asked++;
    });
    const long = lender.lend(from, 10_000);
    assert.ok(long >= 0, 'longer than the stash, lent');
    /** @type {Uint8Array | null} */
    let got = null;
    const unserve = serveWhileWaiting(()=>{
        got ??= borrowed(borrower, long);
    });
    try
    {
        assert.equal(lender.claim(from + 9000, 1), 0);
    }
    finally
    {
        unserve();
    }
    assert.deepEqual(got, expected(10_000, 5));
    assert.equal(asked, 1, 'the batch sent before the wait');
    let figures = lender.figures();
    assert.deepEqual([figures.waited, figures.stashed, figures.roomless], [1, 0, 1]);
    // The stash full of a lend stashed and not read: the next claim finds no room.
    const full = lender.lend(from, 4096);
    lender.claim(from, 4096);
    fill(bytes(), from + 4096, 64, 6);
    const next = lender.lend(from + 4096, 64);
    assert.throws(()=>asOnAPage(()=>lender.claim(from + 4096, 64)), (/** @type {any} */ e)=>
        cannotWait(e) && /its lend with no room for its copy/.test(e.message));
    assert.equal(asked, 1, 'nothing sent where no wait follows');
    figures = lender.figures();
    assert.deepEqual([figures.waited, figures.stashed, figures.roomless], [1, 1, 2]);
    // Read, the stashed lend's room is free: the claim copies.
    borrowed(borrower, full);
    assert.equal(lender.claim(from + 4096, 64), 0);
    bytes().fill(0, from + 4096, from + 4160);
    assert.deepEqual(borrowed(borrower, next), expected(64, 6));
    assert.deepEqual([lender.figures().stashed, lender.figures().stashFree], [2, 4096]);
});

test('a claim that may not wait answers how many lends still read the range in place and waits'
    + ' for none: those not begun stashed, a wait refused nowhere', ()=>{
    const { from, bytes, lenderOf, borrower } = lendingOf(8, 4096);
    let asked = 0;
    const lender = lenderOf({}, 10_000, ()=>{
        asked++;
    });
    fill(bytes(), from, 8000, 1);
    const reading = lender.lend(from, 100);
    assert.equal(borrower.begin(reading), IN_PLACE);
    const waiting = lender.lend(from + 100, 100);
    const long = lender.lend(from + 200, 5000);
    assert.equal(lender.claim(from, 8000, { wait: false }), 2, 'one being read, one too long');
    assert.deepEqual(outOverOf(lender, from, 8000).sort(), [reading, long].sort());
    let figures = lender.figures();
    assert.deepEqual([figures.waited, figures.stashed, figures.roomless, asked], [0, 1, 1, 0]);
    // The range the answer leaves free written: the lend stashed reads as lent.
    bytes().fill(0, from + 100, from + 200);
    assert.deepEqual(borrowed(borrower, waiting), expected(8000, 1).subarray(100, 200));
    // On a thread that may not block, the same answer, no CannotWait.
    assert.equal(asOnAPage(()=>lender.claim(from, 100, { wait: false })), 1);
    assert.equal(asOnAPage(()=>lender.claim(from + 100, 100, { wait: false })), 0);
    // The reads in place untouched, as lent.
    const view = new Uint8Array(100);
    view.set(bytes().subarray(from, from + 100));
    assert.deepEqual(view, expected(8000, 1).subarray(0, 100));
    borrower.done(reading);
    assert.equal(borrowed(borrower, long)?.length, 5000);
    assert.equal(lender.claim(from, 8000, { wait: false }), 0);
    assert.equal(lender.claim(from, 8000), 0);
    figures = lender.figures();
    assert.deepEqual([figures.waited, figures.outstanding], [0, 0]);
    assert.throws(()=>lender.claim(from, 1, /** @type {any} */ ({ wait: 0 })),
        /a claim's wait of 0: a boolean/);
});

test('a borrower that begins while the claim takes a room and copies reads in place: the room'
    + ' stays idle in its slot and the next claim that needs it takes it back', ()=>{
    const { from, bytes, lender, borrower, arena } = lendingOf(8, 4096);
    fill(bytes(), from, 4096, 2);
    const first = lender.lend(from, 4096);
    const copyWithin = Uint8Array.prototype.copyWithin;
    let begun = -2;
    /** @param {[number, number, number?]} args @this {Uint8Array} */
    Uint8Array.prototype.copyWithin = function(...args){
        // The claim's copy into its room: the borrower begins before the state moves.
        if (begun === -2 && isBufferOf(arena.memory, this.buffer))
        {
            begun = borrower.begin(first);
        }
        return copyWithin.apply(this, args);
    };
    let unserve = ()=>{};
    try
    {
        unserve = serveWhileWaiting(()=>borrower.done(first));
        lender.claim(from, 4096);
    }
    finally
    {
        Uint8Array.prototype.copyWithin = copyWithin;
        unserve();
    }
    assert.equal(begun, IN_PLACE, 'read in place');
    assert.deepEqual([lender.figures().stashed, lender.figures().waited], [0, 1]);
    // The room the claim took is idle in the first slot: a lend in another slot takes it.
    const held = lender.lend(from, 64);
    const second = lender.lend(from + 64, 4096);
    assert.equal(lender.claim(from + 64, 4096), 0);
    assert.deepEqual([lender.figures().stashed, lender.figures().roomless], [1, 0]);
    borrower.borrow(second, ()=>{});
    borrower.borrow(held, ()=>{});
    assert.equal(lender.figures().stashFree, 4096);
});

test('a lender gone with the stash\'s lists torn: the next lender makes them again from the slots,'
    + ' a copy being read kept where it lies, every other room free', ()=>{
    const l = lendingOf(8, 8192);
    const dying = l.lenderOf();
    fill(l.bytes(), l.from, 3000, 4);
    const read = dying.lend(l.from, 1000);
    const left = dying.lend(l.from + 1000, 2000);
    dying.claim(l.from, 3000);
    const where = l.borrower.begin(read);
    assert.ok(where >= 0, 'its copy being read');
    // Its lists as a lender stopped inside a change of them may leave them.
    const lists = l.lending.at + lendingBytes({ slots: 8, stash: 8192 }) - 8192
        - Math.ceil(buddyBytes(8192) / 64) * 64;
    l.bytes().fill(0x55, lists, lists + buddyBytes(8192));
    assert.equal(l.table.gone(idOf(dying)), true);
    const lender = l.lenderOf();
    l.bytes().fill(0, l.from, l.from + 3000);
    assert.deepEqual(l.bytes().slice(where, where + 1000), expected(3000, 4).subarray(0, 1000),
        'the copy being read, whole');
    assert.equal(lender.claim(l.from + 4000, 1, { wait: false }), 0);
    const other = lender.lend(l.from + 4000, 7000);
    assert.equal(lender.claim(l.from + 4000, 1, { wait: false }), 1,
        'the copy being read holds its room: 7000 bytes find none');
    lender.withdraw(other);
    l.borrower.done(read);
    assert.equal(l.borrower.begin(left), -1, 'the lend not being read done by the take-over');
    assert.equal(wholeStash(lender, l.from), true, 'the whole stash one room once read');
});

test('claims that find no room again and again walk the slots for idle rooms only where one went'
    + ' idle since: a copy read, or a room left by a borrower that began first', ()=>{
    const { from, bytes, lender, borrower } = lendingOf(4096, 4096, 1 << 16);
    fill(bytes(), from, 8192, 3);
    const full = lender.lend(from, 4096);
    assert.equal(lender.claim(from, 4096), 0);
    const waiting = lender.lend(from + 4096, 4096);
    for (let k = 0; k < 1000; k++)
    {
        assert.equal(lender.claim(from + 4096, 4096, { wait: false }), 1);
    }
    let figures = lender.figures();
    assert.deepEqual([figures.roomless, figures.idleWalks], [1000, 1],
        'one walk: nothing went idle after it');
    // The copy read: its room idle, found by one walk more.
    assert.deepEqual(borrowed(borrower, full), expected(8192, 3).subarray(0, 4096));
    assert.equal(lender.claim(from + 4096, 4096, { wait: false }), 0);
    figures = lender.figures();
    assert.deepEqual([figures.roomless, figures.idleWalks, figures.stashed], [1000, 2, 2]);
    bytes().fill(0, from, from + 8192);
    assert.deepEqual(borrowed(borrower, waiting), expected(8192, 3).subarray(4096, 8192));
});

test('a room goes idle and the next claim with no room walks for it: a copy withdrawn, copies'
    + ' whose borrower was said gone, a room left by a borrower that began first', ()=>{
    /**
     * A lending whose stash holds `copies` copies of 4096 / `copies` bytes not read, and a
     * walk since that found nothing: a claim with no room must walk again to find one.
     *
     * @param {number} copies
     */
    const fullAndWalked = copies=>{
        const l = lendingOf(8, 4096, 1 << 16);
        fill(l.bytes(), l.from, 16_384, 6);
        const length = 4096 / copies;
        const lends = Array.from({ length: copies }, (_, k)=>l.lender.lend(l.from + k * length,
            length));
        assert.equal(l.lender.claim(l.from, 4096), 0);
        const probe = l.lender.lend(l.from + 12_000, 64);
        assert.equal(l.lender.claim(l.from + 12_000, 64, { wait: false }), 1, 'no room');
        l.lender.withdraw(probe);
        return { l, lends, walks: l.lender.figures().idleWalks };
    };
    // Withdrawn while stashed; a lend in another slot finds its room by a walk.
    {
        const { l, lends, walks } = fullAndWalked(1);
        const next = l.lender.lend(l.from + 8192, 4096);
        assert.equal(l.lender.withdraw(lends[0]), true);
        assert.equal(l.lender.claim(l.from + 8192, 4096, { wait: false }), 0, 'withdrawn: found');
        assert.equal(l.lender.figures().idleWalks, walks + 1);
        l.lender.withdraw(next);
    }
    // Being read when their borrower is said gone: the next lend's slot keeps half, the
    // other half found by a walk.
    {
        const { l, lends, walks } = fullAndWalked(2);
        const borrower = l.borrowerOf();
        assert.ok(lends.every(lend=>borrower.begin(lend) >= 0));
        assert.equal(l.table.gone(idOf(borrower)), true);
        l.lender.lend(l.from + 8192, 4096);
        assert.equal(l.lender.claim(l.from + 8192, 4096, { wait: false }), 0, 'gone: found');
        assert.equal(l.lender.figures().idleWalks, walks + 1);
    }
    // A room left idle by a borrower that began during the copy.
    {
        const { l, lends } = fullAndWalked(1);
        const next = l.borrowerOf();
        next.borrow(lends[0], ()=>{});
        const probe = l.lender.lend(l.from + 12_000, 64);
        const raced = l.lender.lend(l.from + 4096, 4096);
        const copyWithin = Uint8Array.prototype.copyWithin;
        let begun = false;
        /** @param {[number, number, number?]} args @this {Uint8Array} */
        Uint8Array.prototype.copyWithin = function(...args){
            if (!begun && isBufferOf(l.arena.memory, this.buffer))
            {
                begun = next.begin(raced) === IN_PLACE;
            }
            return copyWithin.apply(this, args);
        };
        let unserve = ()=>{};
        try
        {
            unserve = serveWhileWaiting(()=>next.done(raced));
            l.lender.claim(l.from + 4096, 4096);
        }
        finally
        {
            Uint8Array.prototype.copyWithin = copyWithin;
            unserve();
        }
        assert.equal(begun, true);
        const walks = l.lender.figures().idleWalks;
        assert.equal(l.lender.claim(l.from + 12_000, 64, { wait: false }), 0,
            'the room the race left found');
        assert.equal(l.lender.figures().idleWalks, walks + 1);
        next.borrow(probe, ()=>{});
    }
});

test('a frame space renamed under a lend being read: a claim that does not wait answers it, the'
    + ' host detaches the range, the guest writes fresh frames, the borrower reads the bytes as'
    + ' lent, and its done gives the old pages back', async()=>{
    const F = 65536;
    const s = await spaceOf(8, 6);
    assert.equal(s.space.map(0, 2 * F), 'ok');
    const lending = createLendingMemory({ memory: s.memory, at: 0x8000, slots: 8, stash: 4096 });
    const table = tableOf(3);
    const lender = openLender(lending, { space: s.space }, { identity: table.join() });
    let borrowerIdentity = table.join();
    let borrower = openBorrower(lending, { space: s.space }, { identity: borrowerIdentity });
    const from = F - 3000;
    /** The bytes of round `round`. @param {number} round */
    const keptOf = round=>Uint8Array.from({ length: 6000 }, (_, k)=>(k * 5 + round) & 255);
    keptOf(0).forEach((byte, k)=>s.write(from + k, byte));
    // A pin of the host's own held across both rounds: an older page of the same frames
    // stays detached, so each lend must read where its own epoch says.
    assert.equal(s.space.pin(from, 6000), 'ok');
    const held = s.space.epoch();
    const taken = s.taken();
    const committed = s.space.figures().pages.committed;
    for (const [round, gone] of /** @type {const} */ ([[0, false], [1, true], [2, false]]))
    {
        const kept = keptOf(round);
        const lend = lender.lend(from, 6000);
        // Told, and its read begun: a byte of it read, the rest to come.
        assert.equal(borrower.expect(lend), true);
        borrower.readInto(from, 1, new Uint8Array(1));
        // The guest would write the range: the claim answers the read, waiting for none.
        assert.equal(lender.claim(from, 6000, { wait: false }), 1);
        assert.equal(s.space.detach(0, 2 * F, (2 + 2 * round) * F), 'ok', 'renamed: fresh frames');
        for (let k = 0; k < 6000; k++)
        {
            s.write(from + k, 0xee);
        }
        spaceWhole(s, 'detached, the guest writing');
        if (!gone)
        {
            // The read goes on where the lend lay: through the borrower's begun lend.
            const read = new Uint8Array(6000);
            borrower.readInto(from, 6000, read);
            assert.deepEqual(read, kept, 'the bytes as lent, not the guest\'s new ones');
            borrower.finish();
        }
        else
        {
            table.gone(borrowerIdentity.id);
            borrowerIdentity = table.join();
            borrower = openBorrower(lending, { space: s.space }, { identity: borrowerIdentity });
        }
        // Done: the lender's next look lets the pins go where they went.
        assert.equal(lender.claim(from, 6000), 0);
        spaceWhole(s, gone ? 'the borrower said gone' : 'read and done');
        assert.deepEqual([s.space.figures().pinsNow, s.space.figures().pages.committed],
            [2, committed + 2], 'the lend\'s old pages given back, the'
            + ' host\'s held, the charge balanced');
        assert.equal(s.taken(), taken + 2, 'no page more than the host\'s held');
        keptOf(round + 1).forEach((byte, k)=>s.write(from + k, byte));
    }
    assert.equal(s.space.release(from, 6000, held), true);
    spaceWhole(s, 'the host\'s pin let go of');
    assert.equal(s.space.figures().pinsNow, 0);
    s.keeper.close();
});

/**
 * Whether the room of a lend that ended came back to the stash: with a lend out in
 * another slot (lent with no room, so its slot keeps whatever idle room it held), a
 * lend of the whole stash with its room is made, then both withdrawn.
 *
 * @param {ReturnType<typeof openLender>} lender @param {number} at @param {number} stash
 */
const roomBack = (lender, at, stash)=>{
    const other = lender.lend(at, 10);
    const whole = lender.lend(at, stash, { room: true });
    lender.withdraw(other);
    lender.withdraw(whole);
    return whole >= 0 && lender.figures().stashFree === stash;
};

test('a lend with its room: claimed with the rest of the stash full of copies not read, it'
    + ' copies into the room it holds - no wait, nothing found roomless - and the bytes are'
    + ' exact', ()=>{
    const l = lendingOf(8, 4096);
    // A short limit: a claim that waited would throw at once, not after 10 s.
    const lender = l.lenderOf({}, 100);
    fill(l.bytes(), l.from, 1000, 21);
    const ahead = lender.lend(l.from, 1000, { room: true });
    assert.notEqual(ahead, -1);
    assert.equal(lender.figures().stashFree, 4096 - 1024, 'its room taken at the lend');
    const fillers = [lender.lend(l.from + 2000, 1024), lender.lend(l.from + 4000, 2048)];
    assert.equal(lender.claim(l.from + 2000, 4048), 0);
    assert.equal(lender.figures().stashFree, 0, 'the rest of the stash full of copies');
    assert.equal(lender.readsInPlace(ahead), true);
    assert.equal(lender.claim(l.from, 1000), 0);
    l.bytes().fill(0xee, l.from, l.from + 1000);
    const figures = lender.figures();
    assert.deepEqual([figures.waited, figures.roomless, figures.timedOut, figures.stashed],
        [0, 0, 0, 3]);
    assert.equal(lender.readsInPlace(ahead), false, 'stashed');
    assert.deepEqual(borrowed(l.borrower, ahead), expected(1000, 21));
    for (const each of fillers)
    {
        l.borrower.borrow(each, ()=>{});
    }
    assert.equal(lender.figures().stashFree, 4096);
});

test('a lend with its room is refused, counted, where the stash has none for it - one longer'
    + ' than the stash, or the stash full of copies - and lent once a copy is read', ()=>{
    const l = lendingOf(8, 4096);
    assert.equal(l.lender.lend(l.from, 4097, { room: true }), -1, 'longer than the stash');
    assert.equal(l.lender.lend(l.from, 4097, { room: true, pieces: true }), -1);
    const full = l.lender.lend(l.from, 4096);
    l.lender.claim(l.from, 1);
    assert.equal(l.lender.lend(l.from + 5000, 1, { room: true }), -1, 'the stash full');
    assert.equal(l.lender.figures().refused, 3);
    const plain = l.lender.lend(l.from + 5000, 1);
    assert.notEqual(plain, -1, 'a lend with no room is lent all the same');
    l.borrower.borrow(full, ()=>{});
    const ahead = l.lender.lend(l.from + 5000, 4096, { room: true });
    assert.notEqual(ahead, -1, 'the copy read: its room found');
    assert.equal(l.lender.figures().stashFree, 0);
    assert.equal(l.lender.figures().refused, 3);
});

test('the room of a lend with its room comes back on every way it ends: read in place, claimed'
    + ' and read, begun then claimed, withdrawn, released, a lender closed or said gone, a'
    + ' borrower said gone', ()=>{
    /**
     * Each way: the lend ended, and the lender to lend on (another where it closed or
     * was said gone).
     *
     * @type {Record<string, (l: ReturnType<typeof lendingOf>, lend: number) =>
     *     ReturnType<typeof openLender>>}
     */
    const ends = {
        'read in place': (l, lend)=>{
            assert.deepEqual(borrowed(l.borrower, lend), expected(1500, 8));
            return l.lender;
        },
        'claimed and read': (l, lend)=>{
            assert.equal(l.lender.claim(l.from, 1500), 0);
            l.bytes().fill(0, l.from, l.from + 1500);
            assert.deepEqual(borrowed(l.borrower, lend), expected(1500, 8));
            return l.lender;
        },
        'begun then claimed': (l, lend)=>{
            assert.equal(l.borrower.begin(lend), IN_PLACE);
            assert.equal(l.lender.claim(l.from, 1500, { wait: false }), 1);
            l.borrower.done(lend);
            assert.equal(l.lender.claim(l.from, 1500), 0);
            return l.lender;
        },
        withdrawn: (l, lend)=>{
            assert.equal(l.lender.withdraw(lend), true);
            return l.lender;
        },
        released: (l, lend)=>{
            assert.equal(l.borrower.expect(lend), true);
            assert.equal(l.borrower.release(lend), true);
            return l.lender;
        },
        'lender closed': l=>{
            l.lender.close();
            return l.lenderOf();
        },
        'lender said gone': l=>{
            assert.equal(l.table.gone(idOf(l.lender)), true);
            return l.lenderOf();
        },
        'borrower said gone': l=>{
            assert.equal(l.table.gone(idOf(l.borrower)), true);
            return l.lender;
        },
    };
    for (const [how, end] of Object.entries(ends))
    {
        for (const pieces of [false, true])
        {
            const said = `${how}${pieces ? ', of pieces' : ''}`;
            const l = lendingOf(8, 4096);
            /** Copies not read, every other room of 1 KiB, where the lend is of pieces. */
            const others = [];
            if (pieces)
            {
                // Two rooms of 1 KiB apart: a room of 1500 bytes is two pieces and a list.
                const lends = Array.from({ length: 4 }, (_, k)=>l.lender.lend(l.from + 8192
                    + k * 1024, 1024));
                l.lender.claim(l.from + 8192, 4096);
                l.borrower.borrow(lends[0], ()=>{});
                l.borrower.borrow(lends[2], ()=>{});
                others.push(lends[1], lends[3]);
                assert.equal(l.lender.lend(l.from, 1500, { room: true }), -1, `${said}: one room`);
            }
            fill(l.bytes(), l.from, 1500, 8);
            const lend = l.lender.lend(l.from, 1500, { room: true, pieces });
            assert.notEqual(lend, -1, said);
            assert.equal(l.lender.figures().stashFree, pieces ? 0 : 4096 - 1536,
                `${said}: its room held`);
            assert.equal(l.lender.figures().pieced, pieces ? 1 : 0, said);
            // A lend longer than the stash walks the slots for idle rooms: the room held
            // is kept, and the next walk comes only once a room went idle since.
            assert.equal(l.lender.lend(l.from, 4097, { room: true }), -1, said);
            assert.equal(l.lender.figures().stashFree, pieces ? 0 : 4096 - 1536,
                `${said}: its room kept by the walk`);
            const lender = end(l, lend);
            // The copies not read taken back, where the end left them out.
            others.forEach(each=>lender.withdraw(each));
            const figures = lender.figures();
            assert.deepEqual([figures.outstanding, figures.stashFree, figures.roomless],
                [0, 4096, 0], `${said}: nothing out, no room held`);
            assert.equal(roomBack(lender, l.from, 4096), true, `${said}: the room back in use`);
        }
    }
});

test('lends with their room of every short size, in the page\'s class and past it, and of pieces:'
    + ' each holds its room in grains from the lend, and with the rest of the stash full each'
    + ' claim copies into it, exact', ()=>{
    const stash = 16_384;
    const l = lendingOf(16, stash);
    const lender = l.lenderOf({}, 100);
    const sizes = [1, 100, 511, 512, 513, 3000, 4095];
    let at = l.from;
    let held = 0;
    const lends = sizes.map((length, k)=>{
        fill(l.bytes(), at, length, k);
        const lend = lender.lend(at, length, { room: true });
        held += Math.ceil(length / 512) * 512;
        assert.equal(lender.figures().stashFree, stash - held, `${length} bytes: its grains`);
        const made = { lend, at, length, seed: k };
        at += length + 64;
        return made;
    });
    // The rest, 11 grains less a list's, a copy of pieces.
    const rest = stash - held - 512;
    const filler = lender.lend(at, rest, { pieces: true });
    assert.equal(lender.claim(at, rest, { wait: false }), 0);
    assert.equal(lender.figures().stashFree, 0, 'the stash full');
    for (const { at: from, length } of lends)
    {
        assert.equal(lender.claim(from, length, { wait: false }), 0, `${length} bytes`);
        l.bytes().fill(0xee, from, from + length);
    }
    assert.deepEqual([lender.figures().roomless, lender.figures().waited], [0, 0]);
    for (const { lend, length, seed } of lends)
    {
        assert.deepEqual(borrowed(l.borrower, lend), expected(length, seed), `${length} bytes`);
    }
    l.borrower.borrow(filler, ()=>{});
    assert.equal(lender.figures().stashFree, stash);
});

test('a lend with its room of pieces where no one room holds it: held from the lend, claimed'
    + ' with the stash otherwise full, read back whole', ()=>{
    const l = lendingOf(16, 8192);
    const out = fragmented(l);
    fill(l.bytes(), l.from + 9000, 3000, 13);
    assert.equal(l.lender.lend(l.from + 9000, 3000, { room: true }), -1, 'no one room');
    const lend = l.lender.lend(l.from + 9000, 3000, { room: true, pieces: true });
    assert.notEqual(lend, -1);
    assert.equal(l.lender.figures().pieced, 1);
    assert.equal(l.lender.figures().stashFree, 8192 - 4096 - 3072 - 512);
    const walks = l.lender.figures().idleWalks;
    assert.equal(l.lender.claim(l.from + 9000, 3000, { wait: false }), 0);
    l.bytes().fill(0, l.from + 9000, l.from + 12_000);
    // The copy made into the pieces held: none given back and taken again, no walk.
    assert.deepEqual([l.lender.figures().pieced, l.lender.figures().idleWalks,
        l.lender.figures().stashFree], [1, walks, 8192 - 4096 - 3072 - 512],
    'the claim took no room');
    assert.equal(l.lender.figures().roomless, 0);
    const into = new Uint8Array(3000);
    assert.equal(l.borrower.copyInto(lend, into), true);
    assert.deepEqual(into, expected(3000, 13));
    for (const each of out)
    {
        l.borrower.borrow(each, ()=>{});
    }
    assert.equal(wholeStash(l.lender, l.from), true, 'every piece and the list given back');
});

test('readsInPlace: true while a lend is lent or read in place, false once stashed, read from'
    + ' the stash, done, withdrawn, or a room taken - and false for a lend whose slot holds a'
    + ' later one', ()=>{
    const { from, bytes, lender, borrower } = lendingOf(1, 4096);
    fill(bytes(), from, 100, 1);
    const first = lender.lend(from, 100);
    assert.equal(lender.readsInPlace(first), true, 'lent');
    assert.equal(borrower.begin(first), IN_PLACE);
    assert.equal(lender.readsInPlace(first), true, 'read in place');
    borrower.done(first);
    assert.equal(lender.readsInPlace(first), false, 'done');
    // One slot: the next lend is in the first's, a number later.
    const second = lender.lend(from, 100);
    assert.notEqual(second, first);
    assert.equal(lender.readsInPlace(second), true);
    assert.equal(lender.readsInPlace(first), false, 'its slot another lend\'s, lent');
    lender.claim(from, 100);
    assert.equal(lender.readsInPlace(second), false, 'stashed');
    assert.ok(borrower.begin(second) >= 0);
    assert.equal(lender.readsInPlace(second), false, 'read from the stash');
    borrower.done(second);
    const third = lender.lend(from, 100, { room: true });
    assert.equal(lender.readsInPlace(third), true, 'lent with its room');
    assert.equal(lender.withdraw(third), true);
    assert.equal(lender.readsInPlace(third), false, 'withdrawn');
    const room = /** @type {Uint8Array} */ (lender.takeRoom(64));
    const fourth = lender.lend(0, 64, { bytes: room });
    assert.equal(lender.readsInPlace(fourth), false, 'a room taken reads the stash');
    assert.equal(lender.readsInPlace(first), false);
    assert.throws(()=>lender.readsInPlace(-1), RangeError);
    assert.throws(()=>lender.readsInPlace(2 ** 29), RangeError, 'past every lend of one slot');
});

test('a lend with its room over a frame space whose pin is refused: -1 and counted, its room'
    + ' given back by the next walk, so a lend with its room of the whole stash is lent', async()=>{
    const F = 65536;
    const s = await spaceOf(8, 4);
    assert.equal(s.space.map(0, 4 * F), 'ok');
    const lending = createLendingMemory({ memory: s.memory, at: 0x8000, slots: 8, stash: 4096 });
    const lender = openLender(lending, { space: s.space }, { identity: tableOf(2).join() });
    const from = 2 * F;
    // A first walk for idle rooms: the next comes only where a room went idle since.
    assert.equal(lender.lend(from, 4097, { room: true }), -1);
    assert.equal(lender.figures().idleWalks, 1);
    // Frames not mapped: the room is taken, then the pin refused.
    assert.equal(lender.lend(5 * F, 100, { room: true }), -1);
    assert.deepEqual([lender.figures().refused, lender.figures().outstanding,
        lender.figures().stashFree, s.space.figures().pinsNow], [2, 0, 4096, 0]);
    // A lend with no room in the slot the refused one took a room in; then one of the
    // whole stash finds it only by a walk.
    const plain = lender.lend(from, 10);
    const whole = lender.lend(from, 4096, { room: true });
    assert.ok(whole >= 0, 'the refused lend\'s room given back');
    assert.deepEqual([lender.figures().idleWalks, lender.figures().stashFree], [2, 0]);
    assert.equal(lender.withdraw(whole), true);
    assert.equal(lender.withdraw(plain), true);
    assert.equal(s.space.figures().pinsNow, 0);
    s.keeper.close();
});

test('a lend with its room left by a close with leave keeps its room held for its borrower, the'
    + ' next lender\'s walk passing over it, and gives it back once read or its borrower said'
    + ' gone', ()=>{
    for (const how of ['read', 'gone'])
    {
        const l = lendingOf(8, 4096);
        const leaving = l.lenderOf();
        fill(l.bytes(), l.from, 1000, 5);
        const lend = leaving.lend(l.from, 1000, { room: true });
        assert.notEqual(lend, -1, how);
        leaving.close({ leave: true });
        const borrower = l.borrower;
        assert.deepEqual([borrower.figures().outstanding, borrower.figures().stashFree],
            [1, 4096 - 1024], `${how}: held for its borrower`);
        const lender = l.lenderOf();
        assert.equal(lender.lend(l.from + 2000, 4096, { room: true }), -1,
            `${how}: the next lender's walk keeps it`);
        assert.equal(lender.figures().stashFree, 4096 - 1024, how);
        if (how === 'read')
        {
            assert.deepEqual(borrowed(borrower, lend), expected(1000, 5));
        }
        else
        {
            assert.equal(l.table.gone(idOf(borrower)), true);
        }
        assert.deepEqual([lender.figures().outstanding, lender.figures().stashFree], [0, 4096],
            `${how}: given back`);
        assert.equal(roomBack(lender, l.from, 4096), true, `${how}: the room back in use`);
    }
});

test('with hundreds of lends out, those read are given back as more are lent: the slots in use stay'
    + ' near the lends out', ()=>{
    const { from, lender, borrower } = lendingOf(4096, 1 << 16);
    const kept = Array.from({ length: 600 }, ()=>lender.lend(from, 64));
    assert.equal(lender.figures().slotsMost, 600);
    // Three out at a time beside those: read in turn.
    const out = [0, 1, 2].map(()=>lender.lend(from, 64));
    for (let k = 0; k < 5000; k++)
    {
        borrowed(borrower, out[k % 3]);
        out[k % 3] = lender.lend(from, 64);
        assert.ok(out[k % 3] >= 0);
    }
    // A round of the look over 603 lends takes 151 lends, each done one waiting for it at most.
    const { slotsMost, outstanding } = lender.figures();
    assert.equal(outstanding, 603);
    assert.ok(slotsMost <= 603 + 2 * 151, `${slotsMost} slots in use`);
    for (const lend of [...kept, ...out])
    {
        borrowed(borrower, lend);
    }
    assert.equal(lender.figures().outstanding, 0);
});

test('with sixty-four lends out, a long one read gives its room back to the next few: the stash'
    + ' holds three of them at most, not one for each lend the look goes round', ()=>{
    const { from, lender, borrower } = lendingOf(1024, 1 << 22, 1 << 20);
    for (let k = 0; k < 64; k++)
    {
        lender.lend(from, 64);
    }
    const length = 400_000;
    const target = new Uint8Array(length);
    for (let k = 0; k < 40; k++)
    {
        const lend = lender.lend(from, length);
        lender.claim(from, length);
        assert.equal(borrower.copyInto(lend, target), true);
    }
    const { stashMost } = lender.figures();
    assert.ok(stashMost <= 3 * (1 << 19), `${stashMost} bytes of the stash held at most`);
});
