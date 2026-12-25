/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A lending whose stash is cut up by copies nobody read yet: a copy that may lie in pieces has its
 * room wherever the free bytes are, however many the pieces, and a claim waits only where the bytes
 * are not there. A lend begun is read by its number, any part of it, as often as its reader likes.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { NOISE_BYTES, bytesPerCall } from './allocation.fixture.js';
import { serveWhileWaiting } from './bell.js';
import { IN_PIECES, IN_PLACE, createLendingMemory, lendingBytes, openBorrower, openLender }
    from './lending.js';
import { createMemory, openMemory } from './memory.js';

const KIB = 1024;
const MIB = 1 << 20;

/** @param {{ stash?: number, slots?: number, waitLimitMs?: number }} [options] */
const opened = async({ stash = 16 * MIB, slots = 4096, waitLimitMs = 50 } = {})=>{
    const run = await createMemory({ memory: { hot: 64 * MIB }, threads: 4 });
    const from = run.place(24 * MIB);
    const at = run.place(lendingBytes({ slots, stash }));
    const lending = createLendingMemory({ memory: run.memory, at, slots, stash });
    const other = openMemory(run.memory);
    const third = openMemory(run.memory);
    const lender = openLender(lending, {}, { identity: run.identity, waitLimitMs });
    const borrower = openBorrower(lending, {}, { identity: other.identity });
    const bytes = new Uint8Array(run.memory.buffer, from, 24 * MIB);
    return { run, from, lending, lender, borrower, bytes, third,
        /**
         * The stash filled with copies of `length`, all read but one in `every`.
         *
         * @param {number} length @param {number} every
         */
        cut(length, every){
            const lends = [];
            for (let place = 8 * MIB; lends.length < slots - 8 && place + length <= bytes.length
                && lender.figures().stashFree >= length; place += length)
            {
                const lend = lender.lend(from + place, length, { pieces: true, room: true });
                assert.ok(lend >= 0);
                lends.push(lend);
            }
            lender.claim(from + 8 * MIB, 16 * MIB);
            lends.forEach((lend, n)=>n % every === 0 || borrower.borrow(lend, ()=>{}));
            return lends.filter((_, n)=>n % every === 0);
        } };
};
/** Bytes that tell where in the lend they lie. @param {Uint8Array} bytes @param {number} length */
const marked = (bytes, length)=>{
    for (let k = 0; k < length; k++)
    {
        bytes[k] = k * 7 + (k >>> 8) * 13 + (k >>> 16);
    }
    return bytes.slice(0, length);
};
/** @param {Uint8Array} a @param {Uint8Array} b */
const same = (a, b)=>Buffer.compare(a, b) === 0;

for (const [length, every] of [4, 60].flatMap(k=>[2, 4, 8].map(n=>[k * KIB, n])))
{
    test(`a stash cut up by copies of ${length / KIB} KiB, one in ${every} unread: no claim waits`
        + ' while the bytes are there, and each copy is read whole', async()=>{
        const l = await opened();
        l.cut(length, every);
        for (const size of [256 * KIB, MIB, 4 * MIB])
        {
            const want = marked(l.bytes, size);
            const { stashFree } = l.lender.figures();
            assert.ok(stashFree > size + size / 16, `${stashFree} free`);
            const lend = l.lender.lend(l.from, size, { pieces: true });
            l.lender.claim(l.from, size);
            l.bytes.fill(0xee, 0, size);
            assert.equal(l.lender.figures().waited, 0);
            const into = new Uint8Array(size);
            assert.equal(l.borrower.copyInto(lend, into), true);
            assert.ok(same(into, want), `${size} bytes`);
        }
        l.run.close();
    });
}

test('copies in pieces and their bytes are in the figures, a copy in one room is not', async()=>{
    const l = await opened({ stash: MIB });
    l.lender.lend(l.from, 100_000, { pieces: true });
    l.lender.claim(l.from, 1);
    assert.deepEqual([l.lender.figures().pieced, l.lender.figures().piecedBytes], [0, 0]);
    l.cut(4 * KIB, 2);
    l.lender.lend(l.from + 200_000, 100_000, { pieces: true });
    l.lender.claim(l.from + 200_000, 1);
    // By whole grains of 512.
    assert.deepEqual([l.lender.figures().pieced, l.lender.figures().piecedBytes], [1, 100_352]);
    l.run.close();
});

test('every piece and list goes back: a stash cut up and read again and again is one room at the'
    + ' end, a copy that found too little leaving nothing', async()=>{
    const l = await opened({ stash: MIB });
    for (let turn = 0; turn < 20; turn++)
    {
        const left = l.cut(4 * KIB, 2);
        const lend = l.lender.lend(l.from, 400_000 + turn * 512, { pieces: true });
        l.lender.claim(l.from, 1);
        // More than there is, with the first there or not.
        const many = l.lender.lend(l.from + 4 * MIB, 700_000, { pieces: true });
        assert.equal(l.lender.claim(l.from + 4 * MIB, 1, { wait: false }), 1);
        assert.equal(l.lender.withdraw(many), true);
        [...left, lend].forEach(one=>assert.equal(l.borrower.borrow(one, ()=>{}), true));
        const whole = l.lender.lend(l.from, MIB);
        l.lender.claim(l.from, 1);
        assert.equal(l.borrower.begin(whole) >= 0, true, `turn ${turn}: one room`);
        l.borrower.done(whole);
    }
    assert.equal(l.lender.figures().waited, 0);
    l.run.close();
});

test('a lender gone as a copy of many pieces is read: the next keeps each of them', async()=>{
    const l = await opened({ stash: MIB });
    const left = l.cut(4 * KIB, 2);
    const want = marked(l.bytes, 450_000);
    const lend = l.lender.lend(l.from, want.length, { pieces: true });
    l.lender.claim(l.from, 1);
    l.bytes.fill(0xee, 0, want.length);
    assert.equal(l.borrower.begin(lend), IN_PIECES);
    l.run.identities.gone(l.run.identity.id);
    const next = openLender(l.lending, {}, { identity: l.third.identity, waitLimitMs: 50 });
    left.forEach(one=>l.borrower.release(one));
    // The rest of the stash written over by others' copies.
    for (let n = 0; n < 100; n++)
    {
        l.bytes.fill(n, 4 * MIB, 4 * MIB + 5000);
        next.lend(l.from + 4 * MIB, 5000, { pieces: true });
        next.claim(l.from + 4 * MIB, 1, { wait: false });
    }
    const into = new Uint8Array(want.length);
    assert.equal(l.borrower.readBegun(lend, 0, want.length, into), true);
    assert.ok(same(into, want));
    l.borrower.done(lend);
});

test('a lend begun is read by its number, any part, as often as asked: in place, in one room and in'
    + ' pieces; not before it is begun nor after it is done', async()=>{
    const l = await opened({ stash: MIB });
    const size = 300_000;
    for (const how of ['in place', 'one room', 'pieces'])
    {
        how === 'pieces' && l.cut(4 * KIB, 2);
        const want = marked(l.bytes, size);
        const lend = l.lender.lend(l.from, size, { pieces: true });
        if (how !== 'in place')
        {
            l.lender.claim(l.from, 1);
            l.bytes.fill(0xee, 0, size);
        }
        const into = new Uint8Array(size + 10);
        assert.equal(l.borrower.readBegun(lend, 0, 10, into), false, `${how}: not begun`);
        const where = l.borrower.begin(lend);
        assert.equal(how === 'in place' ? where === IN_PLACE : how === 'pieces'
            ? where === IN_PIECES : where >= 0, true, how);
        for (const [at, length] of [[0, size], [0, 1], [size - 1, 1], [4095, 2], [5000, 120_001],
            [262_143, 30_000], [7, 0]])
        {
            into.fill(0xaa);
            assert.equal(l.borrower.readBegun(lend, at, length, into, 3), true);
            assert.ok(same(into.subarray(3, 3 + length), want.subarray(at, at + length)),
                `${how}: ${length} at ${at}`);
            assert.ok(into.subarray(0, 3).every(b=>b === 0xaa)
                && into.subarray(3 + length).every(b=>b === 0xaa), 'nothing beside it');
        }
        assert.throws(()=>l.borrower.readBegun(lend, size - 1, 2, into), RangeError);
        assert.throws(()=>l.borrower.readBegun(lend, 0, 20, into, size), RangeError);
        l.borrower.done(lend);
        assert.equal(l.borrower.readBegun(lend, 0, 10, into), false, `${how}: done`);
    }
    l.run.close();
});

test('a stash full of rooms held for lends made ahead: a claim has their rooms, not the lends,'
    + ' which are read in place all the same; where they would not do, none is given up', async()=>{
    const l = await opened({ stash: MIB, slots: 64, waitLimitMs: 2000 });
    /** @type {number[]} */
    const ahead = [];
    for (let n = 0; n < 16; n++)
    {
        l.bytes.fill(n + 1, 8 * MIB + n * 65536, 8 * MIB + (n + 1) * 65536);
        ahead.push(l.lender.lend(l.from + 8 * MIB + n * 65536, 65536,
            { pieces: true, room: true }));
    }
    assert.equal(l.lender.figures().stashFree, 0);
    // Longer than all of it: their rooms would be given for nothing.
    const long = l.lender.lend(l.from, 2 * MIB, { pieces: true });
    assert.equal(l.lender.claim(l.from, 1, { wait: false }), 1);
    assert.deepEqual([l.lender.figures().stashFree, l.lender.figures().roomsGivenUp], [0, 0]);
    assert.equal(l.lender.withdraw(long), true);

    // One written over before: its copy is the only place its bytes are, and keeps its room.
    l.lender.claim(l.from + 9 * MIB - 65536, 65536);
    l.bytes.fill(0xee, 9 * MIB - 65536, 9 * MIB);
    const want = marked(l.bytes, 200_000);
    const lend = l.lender.lend(l.from, want.length, { pieces: true });
    // One that does not wait leaves them; one that does first gives a read time to bring room.
    assert.equal(l.lender.claim(l.from, want.length, { wait: false }), 1);
    assert.equal(l.lender.figures().roomsGivenUp, 0);
    const began = performance.now();
    l.lender.claim(l.from, want.length);
    const ms = performance.now() - began;
    assert.ok(ms >= 245 && ms < 600, `${ms} ms`);
    l.bytes.fill(0xee, 0, want.length);
    assert.ok(l.lender.figures().roomsGivenUp > 0);
    const into = new Uint8Array(want.length);
    assert.equal(l.borrower.copyInto(lend, into), true);
    assert.ok(same(into, want));
    // Each still lent; one written over takes a room again as any lend does.
    l.lender.claim(l.from + 8 * MIB, 65536);
    l.bytes.fill(0xee, 8 * MIB, 8 * MIB + 65536);
    ahead.forEach((one, n)=>{
        const its = new Uint8Array(65536);
        assert.equal(l.borrower.copyInto(one, its), true);
        assert.ok(its.every(byte=>byte === n + 1), `ahead ${n}`);
    });
    l.run.close();
});

test('a read of a part of a lend begun makes no garbage up to 64 bytes, nor into the run\'s memory;'
    + ' longer, into bytes of its reader\'s own, a view a stretch', async()=>{
    const l = await opened({ stash: MIB });
    const size = 300_000;
    const into = new Uint8Array(size);
    const inRun = l.bytes.subarray(MIB, 2 * MIB);
    for (const how of ['in place', 'one room', 'pieces'])
    {
        how === 'pieces' && l.cut(4 * KIB, 2);
        const lend = l.lender.lend(l.from, size, { pieces: true });
        how === 'in place' || l.lender.claim(l.from, 1);
        const where = l.borrower.begin(lend);
        assert.equal(where === IN_PIECES, how === 'pieces');
        let at = 0;
        const read = (/** @type {number} */ length, /** @type {Uint8Array} */ target)=>
            bytesPerCall(()=>{
                at = (at + 4099) % (size - length);
                l.borrower.readBegun(lend, at, length, target, at % 7);
            }, { calls: 4000, empty: ()=>undefined });
        for (const [length, target, most] of /** @type {[number, Uint8Array, number][]} */ ([
            [4, into, NOISE_BYTES], [64, into, NOISE_BYTES], [1500, inRun, NOISE_BYTES],
            // A view is 104 bytes: one a stretch, of which 1,500 bytes meet two at most.
            [1500, into, how === 'pieces' ? 210 : 106]]))
        {
            const bytes = await read(length, target);
            assert.ok(bytes < most, `${how}, ${length}: ${bytes} bytes a read`);
        }
        l.borrower.done(lend);
    }
    l.run.close();
});

test('a room held for a lend made ahead is not taken where a read brings room in time: its own'
    + ' claim waits for none', async()=>{
    const l = await opened({ stash: MIB, slots: 64, waitLimitMs: 2000 });
    const ahead = l.lender.lend(l.from + 8 * MIB, 4096, { pieces: true, room: true });
    // The rest of the stash but its list.
    const full = l.lender.lend(l.from, MIB - 4096 - 1024, { pieces: true });
    l.lender.claim(l.from, 1);
    assert.equal(l.lender.figures().waited, 0);
    const began = performance.now();
    const stop = serveWhileWaiting(()=>{
        performance.now() - began > 60 && l.borrower.borrow(full, ()=>{});
    });
    l.lender.lend(l.from + 4 * MIB, 4096, { pieces: true });
    l.lender.claim(l.from + 4 * MIB, 1);
    stop();
    const { waited, roomsGivenUp } = l.lender.figures();
    assert.deepEqual([waited, roomsGivenUp], [1, 0]);
    l.lender.claim(l.from + 8 * MIB, 1);
    assert.equal(l.lender.figures().waited, 1);
    assert.equal(l.borrower.borrow(ahead, ()=>{}), true);
    l.run.close();
});
