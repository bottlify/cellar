/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A lending whose stash grows by steps (`step` as it is made, `steps` as its lender opens): one is
 * held from the start, another as no room is left in those there, up to the stash's bytes; one
 * empty a while is given back. What is lent is read whole wherever its copy lies.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';
import { createMemory, openMemory } from './memory.js';

const KIB = 1024;
const MIB = 1 << 20;

/**
 * @param {{ stash?: number, step?: number, hot?: number, slots?: number,
 *     waitLimitMs?: number }} [options]
 */
const opened = async(options = {})=>{
    const { stash = 8 * MIB, step = 256 * KIB, hot = 64 * MIB, slots = 256, waitLimitMs = 50 } =
        options;
    const run = await createMemory({ memory: { hot }, threads: 4 });
    const from = run.place(4 * MIB);
    const free = run.pages.free();
    const shape = { slots, stash, step };
    const at = run.place(lendingBytes(shape));
    const lending = createLendingMemory({ memory: run.memory, at, ...shape });
    let between = 0;
    /** Another's pages, after the lending and after each step: no copy may reach them. @type {number[]} */
    const guards = [];
    const guard = ()=>{
        const page = run.pages.take();
        if (page !== null)
        {
            run.pages.placed(page.page);
            new Uint8Array(run.memory.buffer, page.page * 65536, 65536).fill(0x5a);
            guards.push(page.page);
            between++;
        }
    };
    guard();
    // A page of another's after each, so no two steps lie side by side.
    const steps = { take: (/** @type {number} */ bytes)=>{
        const one = run.step(at, bytes);
        one < 0 || guard();
        return one;
    },
    give: (/** @type {number} */ one)=>run.giveStep(at, one) };
    const lender = openLender(lending, {}, { identity: run.identity, waitLimitMs, steps });
    const other = openMemory(run.memory);
    const borrower = openBorrower(lending, {}, { identity: other.identity });
    return { run, other, at, lending, steps, lender, borrower, from,
        bytes: ()=>new Uint8Array(run.memory.buffer, from, 4 * MIB),
        /** No page of another's written. */
        guarded(){
            guards.forEach(page=>assert.ok(new Uint8Array(run.memory.buffer, page * 65536, 65536)
                .every(byte=>byte === 0x5a), `page ${page}, another's`));
        },
        /** The pages the lending holds, its steps with it. */
        pages: ()=>free - run.pages.free() - between,
        /** Bytes `n` lent, copied into the stash as they are written over: the lend. */
        stashed(/** @type {number} */ n, /** @type {number} */ length, how = {}){
            this.bytes().fill(n & 0xff, 0, length);
            const lend = lender.lend(from, length, how);
            assert.ok(lend >= 0, `lend ${n}`);
            lender.claim(from, length);
            this.bytes().fill(0xee, 0, length);
            return lend;
        },
        /** Read whole. */
        read(/** @type {number} */ lend, /** @type {number} */ n, /** @type {number} */ length){
            const into = new Uint8Array(length);
            assert.equal(borrower.copyInto(lend, into), true, `lend ${n}`);
            assert.equal(into.findIndex(byte=>byte !== (n & 0xff)), -1, `lend ${n}`);
        } };
};

test('a stash holds one step at first and more as copies fill it; each is read whole, and all go'
    + ' with the range', async()=>{
    const l = await opened();
    const one = l.pages();
    assert.ok(one <= 9, `${one} pages for a stash of 8 MiB`);
    const lends = Array.from({ length: 2 }, (_, n)=>[l.stashed(n, 60 * KIB + n), n]);
    assert.equal(l.pages(), one);
    lends.push([l.stashed(2, 60 * KIB + 2), 2], [l.stashed(3, 60 * KIB + 3), 3]);
    assert.ok(l.pages() > one, 'the next had ahead, before a copy needs it');
    for (let n = 4; n < 60; n++)
    {
        lends.push([l.stashed(n, 60 * KIB + n), n]);
    }
    assert.ok(l.pages() > one + 40, `${l.pages()} pages`);
    assert.ok(l.pages() < 100);
    lends.forEach(([lend, n])=>l.read(lend, n, 60 * KIB + n));
    l.guarded();
    l.lender.close();
    l.borrower.close();
    const { run, at } = l;
    run.give(at);
    assert.equal(l.pages(), 0);
    run.close();
});

test('the most the stash may hold: past it a claim waits as ever, and is refused in its time',
    async()=>{
        const l = await opened({ stash: 512 * KIB });
        const lends = Array.from({ length: 8 }, (_, n)=>[l.stashed(n, 64 * KIB), n]);
        const most = l.pages();
        l.bytes().fill(9);
        assert.ok(l.lender.lend(l.from, 64 * KIB) >= 0);
        assert.throws(()=>l.lender.claim(l.from, 64 * KIB), { name: 'LendTimedOut' });
        assert.equal(l.pages(), most);
        lends.forEach(([lend, n])=>l.read(lend, n, 64 * KIB));
        l.run.close();
    });

test('a copy larger than a step lies in a run of steps of its own, read whole and given back with'
    + ' it', async()=>{
    const l = await opened();
    const before = l.pages();
    const lend = l.stashed(5, 700 * KIB);
    assert.ok(l.pages() - before <= 12 + 5, `${l.pages() - before} pages for 700 KiB`);
    const small = l.stashed(6, 30 * KIB);
    l.read(lend, 5, 700 * KIB);
    l.read(small, 6, 30 * KIB);
    // And its room serves small ones after it.
    const more = Array.from({ length: 30 }, (_, n)=>[l.stashed(n, 60 * KIB), n]);
    more.forEach(([one, n])=>l.read(one, n, 60 * KIB));
    l.run.close();
});

test('rooms taken to be written in place, and copies in pieces, over several steps', async()=>{
    const l = await opened({ stash: MIB });
    const rooms = Array.from({ length: 12 }, (_, n)=>{
        const room = /** @type {Uint8Array} */ (l.lender.takeRoom(60 * KIB));
        assert.ok(room !== null, `room ${n}`);
        room.fill(n + 1);
        return room;
    });
    const lends = rooms.map(room=>l.lender.lend(0, room.length, { bytes: room }));
    lends.forEach((lend, n)=>l.read(lend, n + 1, 60 * KIB));
    // Holes of 60 KiB in every step: one of 200 is had in pieces of them.
    const held = Array.from({ length: 14 }, (_, n)=>[l.stashed(n, 60 * KIB), n]);
    held.filter((_, k)=>k % 2 === 0).forEach(([lend, n])=>l.read(lend, n, 60 * KIB));
    const pieced = l.stashed(77, 230 * KIB, { pieces: true });
    l.read(pieced, 77, 230 * KIB);
    held.filter((_, k)=>k % 2 === 1).forEach(([lend, n])=>l.read(lend, n, 60 * KIB));
    l.run.close();
});

test('steps empty some seconds are given back at a later lend, but the first; not at once',
    async()=>{
        let now = 1_000_000;
        const real = Date.now;
        Date.now = ()=>now;
        try
        {
            const l = await opened();
            const one = l.pages();
            const lends = Array.from({ length: 40 }, (_, n)=>[l.stashed(n, 60 * KIB), n]);
            const large = l.stashed(3, 700 * KIB);
            const most = l.pages();
            lends.forEach(([lend, n])=>l.read(lend, n, 60 * KIB));
            l.read(large, 3, 700 * KIB);
            const again = ()=>l.read(l.stashed(1, 60 * KIB), 1, 60 * KIB);
            again();
            assert.equal(l.pages(), most);
            now += 1000;
            again();
            now += 1000;
            again();
            assert.equal(l.pages(), most, 'not within seconds');
            now += 4000;
            again();
            now += 1000;
            again();
            assert.equal(l.pages(), one);
            const back = Array.from({ length: 40 }, (_, n)=>[l.stashed(n, 60 * KIB), n]);
            back.forEach(([lend, n])=>l.read(lend, n, 60 * KIB));
            l.run.close();
        }
        finally
        {
            Date.now = real;
        }
    });

test('no room for a step: the stash is as full as what it has, and grows once there is', async()=>{
    const l = await opened({ hot: 16 * MIB });
    const rest = [];
    for (let one = l.run.pages.take(); one !== null; one = l.run.pages.take())
    {
        l.run.pages.placed(one.page);
        rest.push(one.page);
    }
    const lends = Array.from({ length: 4 }, (_, n)=>[l.stashed(n, 60 * KIB), n]);
    assert.equal(l.lender.takeRoom(60 * KIB), null);
    rest.forEach(page=>{
        l.run.pages.retake(page);
        l.run.pages.give(page);
    });
    lends.push([l.stashed(4, 60 * KIB), 4]);
    lends.forEach(([lend, n])=>l.read(lend, n, 60 * KIB));
    l.run.close();
});

test('a claim that waits for room has the next step soon after it can be had, no lend done'
    + ' meanwhile; one never to be had is waited for to the limit, and no longer', async()=>{
    const l = await opened({ waitLimitMs: 2000 });
    const { take } = l.steps;
    const lends = Array.from({ length: 4 }, (_, n)=>[l.stashed(n, 60 * KIB), n]);
    let from = Infinity;
    let refused = 0;
    l.steps.take = bytes=>{
        // Refused from the first ask on, for 100 ms.
        from = Math.min(from, performance.now() + 100);
        refused += performance.now() < from ? 1 : 0;
        return performance.now() < from ? -1 : take(bytes);
    };
    // Filled till a claim had to wait for the step.
    for (let n = 4; n < 12; n++)
    {
        lends.push([l.stashed(n, 60 * KIB), n]);
    }
    const { waitedFor } = l.lender.figures();
    assert.equal(waitedFor.room.count, 1);
    assert.ok(waitedFor.room.msPeak >= 50 && waitedFor.room.msPeak < 1000,
        `${waitedFor.room.msPeak} ms`);
    assert.ok(refused > 1);
    lends.forEach(([lend, n])=>l.read(lend, n, 60 * KIB));
    l.guarded();
    l.run.close();

    const none = await opened({ waitLimitMs: 100 });
    none.steps.take = ()=>-1;
    const began = performance.now();
    assert.throws(()=>{
        for (let n = 0; n < 12; n++)
        {
            none.stashed(n, 60 * KIB);
        }
    }, { name: 'LendTimedOut' });
    const ms = performance.now() - began;
    assert.ok(ms >= 100 && ms < 1000, `${ms} ms`);
    none.run.close();
});

test('a lender gone with copies in several steps: the one being read is read whole, and the next'
    + ' lender goes on with every step there', async()=>{
    const l = await opened();
    const lends = Array.from({ length: 30 }, (_, n)=>[l.stashed(n, 60 * KIB), n]);
    const reading = lends[29][0];
    const where = l.borrower.begin(reading);
    assert.ok(where > 0);
    const third = openMemory(l.run.memory);
    l.run.identities.gone(l.run.identity.id, { ended: true });
    const next = openLender(l.lending, {}, { identity: third.identity, waitLimitMs: 50,
        steps: { take: bytes=>third.step(l.at, bytes), give: one=>third.giveStep(l.at, one) } });
    const bytes = new Uint8Array(third.memory.buffer, where, 60 * KIB);
    assert.ok(bytes.every(byte=>byte === 29), 'as it was being read');
    const from = third.place(MIB);
    const own = new Uint8Array(third.memory.buffer, from, MIB);
    const more = Array.from({ length: 60 }, (_, n)=>{
        own.fill(n + 100, 0, 60 * KIB);
        const lend = next.lend(from, 60 * KIB);
        next.claim(from, 60 * KIB);
        return [lend, n + 100];
    });
    assert.ok(bytes.every(byte=>byte === 29), 'and still');
    l.borrower.done(reading);
    for (const [lend, n] of more)
    {
        const into = new Uint8Array(60 * KIB);
        assert.equal(l.borrower.copyInto(lend, into), true);
        assert.ok(into.every(byte=>byte === n), `${n}`);
    }
    third.close();
});

test('a run of steps taken together stays while a copy lies in any of them', async()=>{
    const real = Date.now;
    try
    {
        for (let kept = 0; kept < 16; kept++)
        {
            let now = 1_000_000;
            Date.now = ()=>now;
            const l = await opened();
            l.read(l.stashed(5, 700 * KIB), 5, 700 * KIB);
            const lends = Array.from({ length: 16 }, (_, n)=>[l.stashed(n, 60 * KIB), n]);
            const where = l.borrower.begin(lends[kept][0]);
            lends.forEach(([lend, n])=>n === kept || l.read(lend, n, 60 * KIB));
            for (let look = 0; look < 6; look++)
            {
                now += 1500;
                l.read(l.stashed(99, 1000), 99, 1000);
            }
            assert.equal(l.run.pages.holderOf(Math.floor(where / 65536)).by, 'placed', `${kept}`);
            assert.ok(new Uint8Array(l.run.memory.buffer, where, 60 * KIB)
                .every(byte=>byte === kept), `${kept}`);
            l.run.close();
        }
    }
    finally
    {
        Date.now = real;
    }
});

test('a copy in pieces crosses no two steps, though their room is one after another in the stash',
    async()=>{
        const l = await opened({ stash: MIB });
        const lends = Array.from({ length: 16 }, (_, n)=>[l.stashed(n, 60 * KIB), n]);
        lends.forEach(([lend, n])=>l.read(lend, n, 60 * KIB));
        // Every step there and free, none for a run of three: pieces of a step each.
        l.read(l.stashed(7, 700 * KIB, { pieces: true }), 7, 700 * KIB);
        l.guarded();
        l.run.close();
    });

test('a lender gone as a copy longer than a step is read: the next keeps it, and gives it back once'
    + ' it is read', async()=>{
    const l = await opened();
    const lend = l.stashed(5, 700 * KIB);
    const where = l.borrower.begin(lend);
    const third = openMemory(l.run.memory);
    l.run.identities.gone(l.run.identity.id, { ended: true });
    const next = openLender(l.lending, {}, { identity: third.identity, waitLimitMs: 50,
        steps: { take: bytes=>third.step(l.at, bytes), give: one=>third.giveStep(l.at, one) } });
    const rooms = Array.from({ length: 40 }, ()=>next.takeRoom(60 * KIB));
    rooms.forEach(room=>room?.fill(0xaa));
    assert.ok(new Uint8Array(third.memory.buffer, where, 700 * KIB).every(byte=>byte === 5));
    l.borrower.done(lend);
    third.close();
});

test('a room lent in a step given back is forgotten with it: another\'s bytes that lie there later'
    + ' are lent as any', async()=>{
    let now = 1_000_000;
    const real = Date.now;
    Date.now = ()=>now;
    try
    {
        const l = await opened();
        const rooms = Array.from({ length: 12 }, ()=>
            /** @type {Uint8Array} */ (l.lender.takeRoom(60 * KIB)));
        const lends = rooms.map(room=>l.lender.lend(0, room.length, { bytes: room.fill(3) }));
        lends.forEach(lend=>l.read(lend, 3, 60 * KIB));
        for (let look = 0; look < 6; look++)
        {
            now += 1500;
            l.read(l.stashed(1, 1000), 1, 1000);
        }
        const gone = rooms.filter(room=>l.run.pages.holderOf(room.byteOffset >>> 16).by === 'free');
        assert.ok(gone.length > 0);
        const { byteOffset } = gone[0];
        assert.ok(l.run.pages.takeAt(byteOffset >>> 16, 1) !== null);
        const own = new Uint8Array(l.run.memory.buffer, byteOffset, 1000).fill(9);
        l.read(l.lender.lend(0, 1000, { bytes: own }), 9, 1000);
        l.run.close();
    }
    finally
    {
        Date.now = real;
    }
});
