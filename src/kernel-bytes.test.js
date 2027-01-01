/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Bytes of a memory copied and zeroed by the crate against `copyWithin` and `fill`: of a memory32,
 * and of a memory64 past 4 GiB, whatever the ends and however the two overlap.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { bytesPerCall } from './allocation.fixture.js';
import { randomOf } from './buddy-work.fixture.js';
import { bufferReaching, movedBy, moverOf, zero } from './bytes.js';
import { kernelOver } from './kernel.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';
import { newMemory } from './memory64.js';
import { copyWithinRun } from './same-memory.js';

const PAGE = 65536;
const LENGTH = 4096;

for (const wide of [false, true])
{
    const where = wide ? ', past 4 GiB of a memory64' : '';
    test(`the crate moves and zeroes the bytes JavaScript would${where}`, t=>{
        const pages = wide ? PAGE + 2 : 2;
        /** @type {WebAssembly.Memory} */
        let memory;
        try
        {
            memory = newMemory({ bytes: pages * PAGE, most: pages * PAGE }).memory;
        }
        catch (e){
            t.skip(String(e));
            return;
        }
        const buffer = bufferReaching(memory, pages * PAGE);
        const base = (pages - 1) * PAGE;
        const all = new Uint8Array(buffer, base, LENGTH);
        assert.equal(moverOf(buffer), null, 'by JavaScript until the crate is open there');
        assert.ok(kernelOver(memory));
        assert.ok(moverOf(buffer), 'and by the crate from then on');
        const random = randomOf(7);
        const expected = new Uint8Array(LENGTH);
        for (let step = 0; step < 20_000; step++)
        {
            if (step % 200 === 0)
            {
                all.forEach((_, k)=>{
                    all[k] = random(255) + 1;
                });
            }
            expected.set(all);
            // Views of their own, each from wherever, as a caller's are.
            const [one, two] = [random(64), random(64)];
            const into = new Uint8Array(buffer, base + one, LENGTH - one);
            const source = new Uint8Array(buffer, base + two, LENGTH - two);
            const length = random(random(2) === 0 ? 24 : 1000);
            const at = random(LENGTH - one - length);
            const from = random(LENGTH - two - length);
            if (random(4) === 0)
            {
                zero(into, at, length);
                expected.fill(0, one + at, one + at + length);
            }
            else
            {
                assert.equal(copyWithinRun(into, at, source, from, length), true);
                expected.copyWithin(one + at, two + from, two + from + length);
            }
            assert.equal(Buffer.compare(all, expected), 0, `${step}: ${length} at ${one + at}`);
        }
        assert.equal(copyWithinRun(all, LENGTH - 3, all, 0, 4), false, 'past a view');
        // The last bytes of the memory, and none at its very end.
        const last = new Uint8Array(buffer, pages * PAGE - 8, 8);
        last.set([1, 2, 3, 4, 5, 6, 7, 8]);
        assert.equal(copyWithinRun(last, 3, last, 0, 5), true);
        assert.deepEqual([...last], [1, 2, 3, 1, 2, 3, 4, 5]);
        zero(last, 7, 1);
        for (const empty of [()=>copyWithinRun(last, 8, last, 8, 0), ()=>zero(last, 8, 0)])
        {
            empty();
            assert.deepEqual([...last], [1, 2, 3, 1, 2, 3, 4, 0]);
        }
        assert.throws(()=>zero(all, LENGTH - 3, 4), RangeError);
    });
}

test('the crate moves bytes between a view made before the memory grew and one past that, and'
    + ' zeroes what it grew by', ()=>{
    const { memory } = newMemory({ bytes: 2 * PAGE, most: 8 * PAGE });
    const before = new Uint8Array(bufferReaching(memory, 2 * PAGE), PAGE, PAGE);
    assert.ok(kernelOver(memory));
    memory.grow(5);
    const buffer = bufferReaching(memory, 7 * PAGE);
    const after = new Uint8Array(buffer, 6 * PAGE, PAGE);
    assert.notEqual(before.buffer, buffer);
    assert.ok(moverOf(before.buffer, buffer));
    const bytes = Uint8Array.from({ length: PAGE }, (_, k)=>k * 7 + 1);
    before.set(bytes);
    assert.equal(copyWithinRun(after, 0, before, 0, PAGE), true);
    assert.equal(Buffer.compare(after, bytes), 0);
    before.fill(0);
    assert.equal(copyWithinRun(before, 1, after, 5, PAGE - 5), true);
    assert.equal(Buffer.compare(before.subarray(1, PAGE - 4), bytes.subarray(5)), 0);
    zero(after, 0, PAGE);
    assert.ok(after.every(byte=>byte === 0));
    // Of another memory: JavaScript's to refuse.
    const other = newMemory({ bytes: PAGE, most: PAGE }).memory;
    assert.ok(kernelOver(other));
    const theirs = new Uint8Array(bufferReaching(other, PAGE));
    assert.equal(moverOf(theirs.buffer, buffer), null);
    assert.equal(copyWithinRun(theirs, 0, after, 0, 8), false);
});

test('a copy and a zeroing by the crate make nothing', async()=>{
    const { memory } = newMemory({ bytes: 4 * PAGE, most: 4 * PAGE });
    const all = new Uint8Array(bufferReaching(memory, 4 * PAGE));
    assert.ok(kernelOver(memory));
    let n = 0;
    for (const [what, body] of /** @type {[string, () => undefined][]} */ ([
        ['copy', ()=>void copyWithinRun(all, n++ & 1023, all, 70_001, 250)],
        ['zeroing', ()=>void zero(all, n++ & 1023, 250)]]))
    {
        for (let call = 0; call < 20_000; call++)
        {
            body();
        }
        await new Promise(resolve=>setTimeout(resolve, 20));
        const bytes = await bytesPerCall(body, { calls: 4000 });
        assert.ok(bytes < 1, `${bytes.toFixed(2)} bytes a ${what}`);
    }
});

test('a lend written over before it is read is copied aside by the crate', ()=>{
    const stash = 1 << 20;
    const from = Math.ceil(lendingBytes({ slots: 8, stash }) / PAGE) * PAGE;
    const length = 3 * PAGE + 5;
    const pages = from / PAGE + 4;
    const { memory } = newMemory({ bytes: pages * PAGE, most: pages * PAGE });
    const bytes = new Uint8Array(bufferReaching(memory, pages * PAGE));
    /** @type {number[]} */
    const moved = [];
    const crate = kernelOver(memory);
    assert.ok(crate);
    movedBy(memory, { memory_zero: crate.memory_zero, memory_copy: (to, source, fours, odd)=>{
        moved.push(fours * 4 + (odd >>> 4));
        return crate.memory_copy(to, source, fours, odd);
    } });
    const lending = createLendingMemory({ memory, slots: 8, stash, at: 0 });
    const lender = openLender(lending, { base: 0 }, { identity: undefined });
    const borrower = openBorrower(lending, {}, { identity: undefined });
    for (let k = 0; k < length; k++)
    {
        bytes[from + 3 + k] = k * 7 + 1;
    }
    const lent = bytes.slice(from + 3, from + 3 + length);
    const slot = lender.lend(from + 3, length);
    lender.claim(from + 3, length);
    assert.deepEqual(moved, [length], 'the claim\'s copy, the whole of it at once');
    bytes.fill(0, from);
    assert.equal(borrower.borrow(slot, (there, at, count)=>{
        assert.equal(Buffer.compare(there.subarray(at, at + count), lent), 0);
        assert.equal(count, length);
    }), true);
});
