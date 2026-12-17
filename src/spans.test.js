/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Spans by themselves: placed and given by any opening, each its owner's, lent
 * and taken back, a refusal that says why, and the repair of a thread said gone
 * - its spans given back, those lent to it returned, those it lent left with the
 * borrower - and of one that died holding the lock mid-place.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { createSpansMemory, openSpans, spansBytes } from './spans.js';
import { NoRoom } from './reader.js';
import { tableOf } from './identity.fixture.js';

const KIB = 1024;

/** Spans of `bytes` in a buffer of their own, and `count` openings of a table of 8. @param {number} bytes */
const spansOf = (bytes, count = 2)=>{
    const ids = tableOf(8, 5);
    const memory = createSpansMemory({ bytes });
    const openings = Array.from({ length: count }, ()=>openSpans(memory, { identity: ids.join() }));
    return { ids, memory, openings };
};

test('spans placed by one opening and given by another; zeros; a span that does not fit is NoRoom'
    + ' saying why', ()=>{
    const { memory, openings: [a, b] } = spansOf(64 * KIB);
    assert.equal(spansBytes({ bytes: 64 * KIB }) % 512, 0);
    const one = a.place(1000);
    const two = b.place(3 * KIB);
    assert.equal(one % 512, 0, 'a span lies at a multiple of 512');
    const ids = [a.ownerOf(one), a.ownerOf(two)];
    assert.notEqual(ids[0], ids[1], 'each span its placer\'s');
    const bytes = new Uint8Array(/** @type {SharedArrayBuffer} */ (memory.memory));
    bytes.fill(7, one, one + 1000);
    b.give(one);
    // Placed again until its block is: every span placed answers zeros.
    for (let again = a.place(1000); ; again = a.place(1000))
    {
        assert.ok(bytes.subarray(again, again + 1024).every(byte=>byte === 0), 'zeros');
        if (again === one)
        {
            break;
        }
    }
    assert.throws(()=>a.place(64 * KIB), e=>e instanceof NoRoom && e.reason === 'pieces'
        && /^spans: no room for a span, 65536 bytes: no free block holds it/.test(e.message)
        && /the largest free block is \d+ bytes/.test(e.message));
    assert.equal(a.figures().refused, 1);
    assert.equal(a.placeIfRoom(64 * KIB), -1, 'placeIfRoom answers -1, counted nowhere');
    assert.equal(a.figures().refused, 1);
    assert.throws(()=>a.give(one + 512), /spans: no span placed at/);
});

test('a span lent to another owner is its; the lender takes it back; only the owner lends, only'
    + ' the lender takes back', ()=>{
    const { openings: [parent, child] } = spansOf(64 * KIB);
    const at = parent.place(4 * KIB);
    const parentId = parent.ownerOf(at);
    const childId = child.ownerOf(child.place(512));
    assert.throws(()=>child.lend(at, parentId), /not this thread's to lend/);
    parent.lend(at, childId);
    assert.deepEqual([parent.ownerOf(at), parent.lenderOf(at), parent.figures().lent],
        [childId, parentId, 1]);
    assert.throws(()=>parent.lend(at, childId), /not this thread's to lend/);
    assert.throws(()=>child.takeBack(at), /not lent by this thread/);
    parent.takeBack(at);
    assert.deepEqual([parent.ownerOf(at), parent.lenderOf(at), parent.figures().lent],
        [parentId, 0, 0]);
});

test('a thread said gone: its spans given back, a span lent to it back with its lender, a span it'
    + ' lent left with its borrower until the borrower gives it or is gone', ()=>{
    const { ids, openings: [parent, child, other] } = spansOf(64 * KIB, 3);
    const parentId = parent.ownerOf(parent.place(512));
    const childId = child.ownerOf(child.place(512));
    const lentToChild = parent.place(8 * KIB);
    parent.lend(lentToChild, childId);
    const lentByChild = child.place(8 * KIB);
    child.lend(lentByChild, parentId);
    const used = other.figures().usedBytes;
    // The borrower gone: the span its lender's again, its own span given back.
    ids.gone(childId);
    assert.deepEqual([other.ownerOf(lentToChild), other.lenderOf(lentToChild)], [parentId, 0]);
    // The span the child lent: the lender gone, the borrower's alone.
    assert.deepEqual([other.ownerOf(lentByChild), other.lenderOf(lentByChild)], [parentId, 0]);
    assert.equal(other.figures().usedBytes, used - 512, 'the child\'s own span given back');
    assert.equal(other.figures().lent, 0);
    // Now the parent lends to a borrower that lives on, and goes itself.
    const borrowerId = other.ownerOf(other.place(512));
    parent.lend(lentToChild, borrowerId);
    ids.gone(parentId);
    assert.deepEqual([other.ownerOf(lentToChild), other.lenderOf(lentToChild)], [borrowerId, 0],
        'the parent gone while lent: the span stays its borrower\'s');
    assert.equal(other.holds(lentByChild), false, 'the parent\'s own spans given back');
    other.give(lentToChild);
    assert.equal(other.figures().usedBytes, 512, 'the borrower\'s span alone left');
});

test('a thread gone holding the lock mid-place: the next place repairs it on the way', ()=>{
    const { ids, memory, openings: [dead, live] } = spansOf(64 * KIB);
    const deadId = dead.ownerOf(dead.place(2 * KIB));
    // What a thread stopped inside a place leaves: the lock its own.
    const words = new Int32Array(/** @type {SharedArrayBuffer} */ (memory.memory), memory.at, 16);
    words[3] = deadId;
    ids.fence(deadId);
    const at = live.place(512);
    assert.ok(at >= 0);
    assert.equal(words[3], 0, 'the lock free again');
    assert.equal(live.figures().usedBytes, 512, 'the dead thread\'s span given back by the repair');
});

test('an opening\'s repair runs at its table\'s gone; close takes it off', ()=>{
    const ids = tableOf(4, 5);
    const memory = createSpansMemory({ bytes: 16 * KIB });
    const mine = openSpans(memory, { identity: ids.join() });
    const theirs = ids.join();
    const theirSpans = openSpans(memory, { identity: theirs });
    theirSpans.place(512);
    ids.gone(theirs.id);
    assert.equal(mine.figures().usedBytes, 0, 'the repair of this opening gave it back');
    const later = ids.join();
    openSpans(memory, { identity: later }).place(512);
    mine.close();
    ids.gone(later.id);
    assert.equal(mine.figures().usedBytes, 512, 'closed: its repair taken off');
});

test('a span is lent only to another live thread; one whose borrower is gone goes back with its'
    + ' lender, or is given back where the lender goes too', ()=>{
    const { ids, openings: [lender, borrower, other] } = spansOf(64 * KIB, 3);
    const at = lender.place(4 * KIB);
    const lenderId = lender.ownerOf(at);
    const kept = borrower.place(512);
    const borrowerId = borrower.ownerOf(kept);
    assert.throws(()=>lender.lend(at, lenderId), /this thread itself: only another live thread/);
    // An id no thread holds, and one said gone: refused, the span still the lender's.
    assert.throws(()=>lender.lend(at, 7), /no live thread/);
    const deadId = ids.join().id;
    ids.gone(deadId);
    assert.throws(()=>lender.lend(at, deadId), /no live thread/);
    assert.deepEqual([lender.ownerOf(at), lender.lenderOf(at), lender.figures().lent],
        [lenderId, 0, 0]);
    // Lent to a live borrower that is then fenced - no longer live, its repair not run yet -
    // and the lender goes: given back, not left to the borrower gone.
    const outsider = ids.join();
    const lent = lender.place(8 * KIB);
    lender.lend(lent, outsider.id);
    ids.fence(outsider.id);
    assert.equal(lender.ownerOf(lent), outsider.id, 'its borrower\'s repair not run');
    ids.gone(lenderId);
    assert.equal(other.holds(lent), false, 'both gone: given back');
    assert.equal(other.figures().lent, 0);
    assert.equal(other.figures().usedBytes, borrower.lengthOf(kept),
        'the lender\'s own given back too: the borrower\'s own span alone left');
    assert.equal(borrower.ownerOf(kept), borrowerId);
});

test('a full arena reports no room: largestBytes counts no block past its end', ()=>{
    for (const bytes of [512, 1536, 6144])
    {
        const { openings: [a] } = spansOf(bytes, 1);
        assert.equal(a.figures().largestBytes, bytes, `${bytes}: all of it free`);
        const at = [];
        for (let left = bytes; left > 0; left -= 512)
        {
            at.push(a.place(512));
        }
        assert.deepEqual([a.figures().usedBytes, a.figures().largestBytes], [bytes, 0],
            `${bytes}: full, no room`);
        assert.throws(()=>a.place(512), e=>e instanceof NoRoom
            && e.message.includes('the largest free block is 0 bytes'), `${bytes}: refused`);
        a.give(at[0]);
        assert.equal(a.figures().largestBytes, 512, `${bytes}: one grain free`);
    }
    // Room in two places, the larger a block cut at the end: 1024 bytes free whole, and the
    // last 2048 of a block of 4096 that runs past the arena's 6144.
    const { openings: [b] } = spansOf(6144, 1);
    b.place(1024);
    b.place(2048);
    assert.equal(b.figures().largestBytes, 2048, 'the block cut at the end, larger');
    b.place(2048);
    assert.equal(b.figures().largestBytes, 1024, 'it placed there: the whole block left');
});

test('spans in a buffer one or three bytes longer than words reach open and place', ()=>{
    for (const extra of [1, 3])
    {
        const length = spansBytes({ bytes: 16 * KIB }) + 64 + extra;
        const buffer = new SharedArrayBuffer(length);
        const where = createSpansMemory({ bytes: 16 * KIB, memory: buffer, at: 64 });
        const spans = openSpans(where, { identity: tableOf(8, 5).join() });
        const big = spans.place(1000);
        const small = spans.place(20);
        assert.ok(big > 0 && small > 0, `${length} bytes`);
        spans.give(small);
        spans.give(big);
    }
});

test('spans past 4 GiB of a shared buffer place, read and give small values and spans', ()=>{
    const at = 2 ** 32 + 64;
    const buffer = new SharedArrayBuffer(at + spansBytes({ bytes: 16 * KIB }) + 3);
    const spans = openSpans(createSpansMemory({ bytes: 16 * KIB, memory: buffer, at }),
        { identity: tableOf(8, 5).join() });
    const small = [spans.place(20), spans.place(20)];
    const big = spans.place(1000);
    assert.ok(small.every(value=>value > at && spans.holds(value) && spans.lengthOf(value) === 24));
    assert.notEqual(small[0], small[1]);
    for (const value of [...small, big])
    {
        spans.give(value);
    }
    assert.ok(spans.empty());
});
