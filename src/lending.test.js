/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A range lent from one thread to another and read later in place, one state
 * edge at a time: a claim before the read stashes, during it waits, after it
 * does nothing; the stash a ring of rooms taken at the lend and given back in
 * lend order; a lend refused said so; nothing made on a lend, claim, begin or
 * done.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createArena } from './arena.js';
import { IN_PLACE, LEND, LendTimedOut, createLendingMemory, lendingBytes, openBorrower,
    openLender } from './lending.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { whileWaiting } from './bell.js';
import { spaceOf } from './frames.fixture.js';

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
    return { arena, lending, from, bytes, lender: openLender(lending),
        borrower: openBorrower(lending) };
};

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

/** @param {number} length @param {number} seed */
const expected = (length, seed)=>Uint8Array.from({ length }, (_, k)=>(seed + k * 7) & 255);

test('a claim before the read stashes: the borrower reads the bytes as lent, the lender writes'
    + ' at once', ()=>{
    const { from, bytes, lender, borrower } = lendingOf(8, 4096);
    fill(bytes(), from, 100, 1);
    const slot = lender.lend(from, 100);
    assert.equal(slot, 0);
    lender.claim(from + 50, 1);
    fill(bytes(), from, 100, 2);
    assert.deepEqual(borrowed(borrower, slot), expected(100, 1));
    assert.deepEqual(lender.figures(), { outstanding: 0, lent: 1, refused: 0, stashed: 1,
        waited: 0, timedOut: 0, lostBegins: 0, stashFree: 4096 });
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
    const { lending, from, bytes } = lendingOf(8, 4096);
    const lender = openLender(lending, {}, { waitLimitMs: 300 });
    fill(bytes(), from, 64, 4);
    const source = `
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.url).then(({ openBorrower })=>{
            const borrower = openBorrower(workerData.lending);
            borrower.begin(workerData.slot);
            parentPort.postMessage('reading');
            const ms = workerData.ms;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
            if (ms < 1000) borrower.done(workerData.slot);
        });`;
    let served = 0;
    whileWaiting(()=>{
        served++;
    });
    for (const ms of [100, 5000])
    {
        const slot = lender.lend(from, 64);
        const worker = new Worker(source, { eval: true, workerData: { lending, slot, ms,
            url: new URL('./lending.js', import.meta.url).href } });
        await new Promise(resolve=>worker.once('message', resolve));
        const started = performance.now();
        if (ms < 1000)
        {
            lender.claim(from, 64);
            assert.ok(performance.now() - started >= 50, 'waited for the read');
            assert.equal(lender.figures().waited, 1);
        }
        else
        {
            assert.throws(()=>lender.claim(from, 64), LendTimedOut);
            assert.equal(lender.figures().timedOut, 1, 'said, and counted');
        }
        await worker.terminate();
    }
    whileWaiting(null);
    assert.ok(served > 0, 'the claim served while it waited');
});

test('the stash: rooms taken at the lend in lend order, whole (never across its end), given back'
    + ' in lend order; refused when full or out of slots, and counted', ()=>{
    const { from, bytes, lender, borrower } = lendingOf(4, 256, 4096);
    fill(bytes(), from, 4096, 5);
    const a = lender.lend(from, 100);
    const b = lender.lend(from + 100, 100);
    assert.equal(lender.lend(from + 200, 100), -1, 'no room: 56 bytes left');
    assert.equal(lender.figures().refused, 1);
    const c = lender.lend(from + 200, 50);
    // b done before a: given back only with a.
    assert.notEqual(borrowed(borrower, b), null);
    assert.equal(lender.figures().outstanding, 3);
    assert.equal(lender.figures().stashFree, 6);
    assert.notEqual(borrowed(borrower, a), null);
    assert.equal(lender.figures().outstanding, 1, 'a and b given back together');
    // 80 bytes would run past the end of the stash (at 250): a room from its start.
    const d = lender.lend(from + 300, 80);
    lender.claim(from, 4096);
    fill(bytes(), from, 4096, 6);
    assert.deepEqual(borrowed(borrower, d), expected(80 + 300, 5).subarray(300),
        'stashed whole across the stash\'s end');
    assert.deepEqual(borrowed(borrower, c), expected(250, 5).subarray(200));
    assert.equal(lender.figures().stashFree, 256, 'every room given back');
    for (let n = 0; n < 4; n++)
    {
        assert.notEqual(lender.lend(from, 8), -1);
    }
    assert.equal(lender.lend(from, 8), -1, 'out of slots');
    assert.equal(lender.figures().refused, 2);
});

test('a borrower gone while reading: the claim does not wait; its lends are given back', ()=>{
    const { from, lender, borrower, lending } = lendingOf(8, 4096);
    const reading = lender.lend(from, 64);
    const waiting = lender.lend(from + 64, 64);
    borrower.begin(reading);
    openBorrower(lending).gone('borrower');
    lender.claim(from, 128);
    assert.equal(lender.figures().outstanding, 0);
    assert.equal(borrower.begin(waiting), -1, 'gone with its borrower');
});

test('a lender gone: what is not being read is given back; what is, when it is done', ()=>{
    const { from, lending, borrower } = lendingOf(8, 4096);
    const dying = openLender(lending);
    const read = dying.lend(from, 64);
    dying.lend(from + 64, 64);
    dying.claim(from + 64, 1);
    dying.lend(from + 128, 64);
    borrower.begin(read);
    borrower.gone('lender');
    assert.equal(borrower.figures().outstanding, 3, 'held by the read');
    borrower.done(read);
    assert.equal(borrower.figures().outstanding, 0);
    assert.equal(borrower.figures().stashFree, 4096);
    const next = openLender(lending);
    assert.notEqual(next.lend(from, 64), -1, 'a new lender lends on');
});

test('positions and slots are integers in their domain', ()=>{
    const { from, lender, borrower } = lendingOf(8, 4096);
    for (const bad of [0.5, -1, NaN])
    {
        assert.throws(()=>lender.lend(bad, 4), RangeError);
        assert.throws(()=>lender.lend(from, bad), RangeError);
        assert.throws(()=>borrower.begin(bad), RangeError);
    }
    assert.throws(()=>lender.lend(from, 5000), RangeError, 'longer than the stash');
    assert.throws(()=>borrower.begin(8), RangeError);
    assert.equal(LEND.DONE, 3);
});

test('lend, claim, begin and done make nothing; nor a claim past 64 lends out', async()=>{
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
    const lender = openLender(lending, { space: s.space });
    const borrower = openBorrower(lending, { space: s.space });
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
    s.keeper.close();
});

/**
 * Runs `work` with the changes to `buffer` counted, stopped - thrown out of,
 * as a thread terminated - at the `stop`-th: whether it was stopped.
 *
 * @param {ArrayBufferLike} buffer @param {number} stop @param {() => void} work
 */
function stoppedAt(buffer, stop, work){
    const names = /** @type {const} */ (['store', 'add', 'sub', 'and', 'or', 'exchange',
        'compareExchange']);
    const real = Object.fromEntries(names.map(name=>[name, /** @type {any} */ (Atomics)[name]]));
    const STOP = new Error('stopped');
    let changes = 0;
    for (const name of names)
    {
        /** @type {any} */ (Atomics)[name] = (/** @type {any[]} */ ...args)=>{
            if (args[0].buffer === buffer && ++changes >= stop)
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

test('a side stopped after every change it makes, then said gone: the slots and the stash are'
    + ' whole and lend on', ()=>{
    /**
     * Each case: what is made first, the work of the side that dies, and the side.
     * @type {Record<string, { side: 'lender' | 'borrower',
     *     before?: (l: ReturnType<typeof lendingOf>, slots: number[]) => void,
     *     work: (l: ReturnType<typeof lendingOf>, slots: number[]) => void }>}
     */
    const cases = {
        lend: { side: 'lender', work: (l, slots)=>{
            slots.push(l.lender.lend(l.from, 100));
        } },
        // Both read and given back first: at 160 of 256, 120 bytes start the stash again.
        lendAcrossTheEnd: { side: 'lender', before: (l, slots)=>{
            l.borrower.borrow(slots[0], ()=>{});
            l.borrower.borrow(slots[1], ()=>{});
        }, work: (l, slots)=>{
            slots.push(l.lender.lend(l.from, 120));
        } },
        claim: { side: 'lender', work: l=>{
            l.lender.claim(l.from, 4096);
        } },
        begin: { side: 'borrower', work: (l, slots)=>{
            l.borrower.begin(slots[0]);
        } },
        borrow: { side: 'borrower', work: (l, slots)=>{
            l.borrower.borrow(slots[0], ()=>{});
        } },
        sweep: { side: 'borrower', work: (l, slots)=>{
            l.borrower.borrow(slots[1], ()=>{});
            l.borrower.borrow(slots[0], ()=>{});
        } },
    };
    for (const [name, { side, before, work }] of Object.entries(cases))
    {
        for (let stop = 1; ; stop++)
        {
            const l = lendingOf(4, 256, 4096);
            // Two lends out, one past the middle of the stash: the next wraps.
            const slots = [l.lender.lend(l.from, 60), l.lender.lend(l.from + 60, 100)];
            before?.(l, slots);
            const dying = side === 'lender' ? openLender(l.lending) : openBorrower(l.lending);
            l.lender = side === 'lender' ? /** @type {any} */ (dying) : l.lender;
            l.borrower = side === 'borrower' ? /** @type {any} */ (dying) : l.borrower;
            if (!stoppedAt(l.arena.memory.buffer, stop, ()=>work(l, slots)))
            {
                assert.ok(stop > 1, `${name} made no change to stop after`);
                break;
            }
            const said = `${name}, stopped at change ${stop}`;
            openBorrower(l.lending).gone(side);
            // Whole: what is left is read and given back, then two laps lend on.
            const lender = openLender(l.lending);
            const borrower = openBorrower(l.lending);
            for (const slot of [0, 1, 2, 3])
            {
                borrower.borrow(slot, ()=>{});
            }
            assert.equal(borrower.figures().outstanding, 0, `${said}: every lend given back`);
            assert.equal(borrower.figures().stashFree, 256, `${said}: the whole stash free`);
            for (let n = 0; n < 8; n++)
            {
                const slot = lender.lend(l.from + n, 120);
                assert.notEqual(slot, -1, `${said}: lend ${n} refused`);
                lender.claim(l.from, 4096);
                assert.equal(borrower.borrow(slot, ()=>{}), true, `${said}: lend ${n} read`);
            }
            assert.equal(borrower.figures().stashFree, 256, `${said}: the stash whole after`);
        }
    }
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
        if (got === null && args[0].buffer === arena.memory.buffer && args[2] === LEND.LENT
            && args[3] === LEND.STASHED)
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
