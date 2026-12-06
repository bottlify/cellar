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

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createArena } from './arena.js';
import { IN_PLACE, LEND, LendTimedOut, createLendingMemory, lendingBytes, openBorrower,
    openLender } from './lending.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { whileWaiting } from './bell.js';
import { Fenced, identitiesBytes, openIdentities } from './identity.js';
import { spaceOf } from './frames.fixture.js';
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
    const ids = { memory: new SharedArrayBuffer(identitiesBytes(16)), at: 0, count: 16 };
    // A side these tests stop stops for good: a repair waits 5 ms for it, not
    // the second a live thread is given.
    const table = openIdentities({ ...ids, boundMs: 5 });
    /** A lender as a thread of its own. @param {LendSource} [source] @param {number} [waitLimitMs] */
    const lenderOf = (source = {}, waitLimitMs = 10_000)=>{
        const identity = table.join();
        return named(openLender(lending, source, { identity, waitLimitMs }), identity.id);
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
        waited: 0, timedOut: 0, lostBegins: 0, withdrawn: 0, stashFree: 4096 });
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
    whileWaiting(()=>{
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
        }
        else
        {
            assert.throws(()=>lender.claim(from, 64), LendTimedOut);
            assert.equal(lender.figures().timedOut, 1, 'said, and counted');
        }
        await worker.terminate();
        // Its thread ended: said gone, so the next worker's borrower takes the side.
        table.gone(id);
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
    assert.equal(borrower.figures().outstanding, 3, 'held by the read');
    borrower.done(read);
    assert.equal(borrower.figures().outstanding, 0);
    assert.equal(borrower.figures().stashFree, 4096);
    assert.throws(()=>lenderOf(), /the lender is held by/, 'fenced, not yet freed: refused');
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
        assert.throws(()=>open(), new RegExp(`the ${name} is held by ${idOf(first)}`),
            `a second ${name} while the first lives`);
        assert.equal(table.fence(idOf(first)), true);
        assert.throws(()=>open(), new RegExp(`the ${name} is held by`),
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

test('a side held by an id of no place of its table is held: refused, not a wrong argument', ()=>{
    const { lending, lenderOf } = lendingOf(8, 4096);
    // Another table's thread at a place past this table's sixteen: one table a
    // lending is the rule, and an id it cannot place is read as held.
    const other = tableOf(64);
    const ids = Array.from({ length: 20 }, ()=>other.join());
    const foreign = ids[19];
    openLender(lending, {}, { identity: foreign });
    assert.throws(()=>lenderOf(), new RegExp(`the lender is held by ${foreign.id}`));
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
    assert.throws(()=>lender.settled(8), RangeError);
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
// One test a case, each stopping its side after every change it makes: one
// test of them all took 20 s.
for (const [name, { side, before, work }] of Object.entries(stopCases))
{
    test(`a ${side} stopped after every change of ${name}, then said gone: the slots and the stash`
        + ' are whole and lend on', ()=>{
        for (let stop = 1; ; stop++)
        {
            const l = lendingOf(4, 256, 4096);
            // Two lends out, one past the middle of the stash: the next wraps.
            const slots = [l.lender.lend(l.from, 60), l.lender.lend(l.from + 60, 100)];
            before?.(l, slots);
            const dying = side === 'lender' ? l.lender : l.borrower;
            if (!stoppedAt(l.arena.memory.buffer, stop, ()=>work(l, slots)))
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
    });
}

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
    whileWaiting(()=>{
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
        whileWaiting(null);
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
