/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { buddyBytes, createBuddy as openBuddy, GRAIN, UNIT } from './buddy.js';

/**
 * The buddy allocator written plainly, free blocks as sets of offsets by
 * order: which block a body is placed in, from the smallest order with one
 * free, the one freed longest ago, the upper halves of a split left free;
 * then the end of the block the body leaves free, as the bits of what it
 * leaves laid from the block's end, largest first. A body given back is
 * the bits of its grains laid from its start, largest first, each joined
 * with its twins. The allocator's lists must place exactly as this does.
 *
 * @param {number} bytes
 */
function plainBuddy(bytes){
    const top = Math.log2(bytes / GRAIN);
    /** @type {Set<number>[]} */
    const free = Array.from({ length: top + 1 }, ()=>new Set());
    free[top].add(0);
    /** @type {Map<number, { grains: number, length: number, owner: number }>} */
    const given = new Map();
    /** The bits of `n`, largest first. @param {number} n */
    const bits = n=>Array.from({ length: 31 }, (_, i)=>2 ** (30 - i)).filter(bit=>(n & bit) !== 0);
    /** @param {number} order @param {number} offset */
    const join = (order, offset)=>{
        let at = offset;
        while (order < top && free[order].delete(at ^ (GRAIN << order)))
        {
            at = Math.min(at, at ^ (GRAIN << order));
            order++;
        }
        free[order].add(at);
    };
    return {
        /** @param {number} length */
        place(length){
            if (!(length > 0) || length > bytes)
            {
                return -1;
            }
            const grains = Math.ceil(length / GRAIN);
            const order = Math.ceil(Math.log2(grains));
            let at = order;
            while (at <= top && free[at].size === 0)
            {
                at++;
            }
            if (at > top)
            {
                return -1;
            }
            const offset = /** @type {number} */ (free[at].values().next().value);
            free[at].delete(offset);
            while (at > order)
            {
                at--;
                free[at].add(offset + (GRAIN << at));
            }
            let end = offset + (GRAIN << order);
            for (const bit of bits(2 ** order - grains))
            {
                end -= bit * GRAIN;
                free[Math.log2(bit)].add(end);
            }
            given.set(offset, { grains, length, owner: -1 });
            return offset;
        },
        /** @param {number} offset */
        give(offset){
            const { grains } = /** @type {{ grains: number }} */ (given.get(offset));
            given.delete(offset);
            let at = offset;
            for (const bit of bits(grains))
            {
                join(Math.log2(bit), at);
                at += bit * GRAIN;
            }
        },
        /** @param {number} offset @param {number} owner */
        own(offset, owner){
            /** @type {{ owner: number }} */ (given.get(offset)).owner = owner;
        },
        /** @param {number} from @param {number} span */
        ownersWithin: (from, span)=>[...given]
            .filter(([offset, one])=>offset < from + span && offset + one.grains * GRAIN > from)
            .sort((a, b)=>a[0] - b[0]).map(([, one])=>one.owner),
        used: ()=>[...given.values()].reduce((sum, one)=>sum + one.grains * GRAIN, 0),
        wasted: ()=>[...given.values()].reduce((sum, one)=>sum + one.grains * GRAIN - one.length,
            0),
        empty: ()=>given.size === 0,
        largest(){
            for (let order = top; order >= 0; order--)
            {
                if (free[order].size > 0)
                {
                    return GRAIN << order;
                }
            }
            return 0;
        },
    };
}

/** What a side has its lists in: a buffer, or a shared memory, which the crate reaches. */
const SIDES = { JavaScript: (/** @type {number} */ bytes)=>new SharedArrayBuffer(bytes),
    Rust: (/** @type {number} */ bytes)=>new WebAssembly.Memory({
        initial: Math.ceil(bytes / 65536), maximum: Math.ceil(bytes / 65536), shared: true }) };
/** The side a test is on. @type {(bytes: number) => any} */
let memoryOf = SIDES.JavaScript;
/** @param {any} memory @returns {ArrayBufferLike} */
const bytesOf = memory=>memory.buffer ?? memory;
/** @type {typeof openBuddy} */
const createBuddy = (bytes, store)=>openBuddy(bytes,
    store ?? { memory: memoryOf(buddyBytes(bytes)), at: 0, fresh: true });
/** A test on both sides, which each ends before the next begins. @param {string} name @param {() => void} run */
const check = (name, run)=>Object.entries(SIDES).forEach(([side, memory])=>
    test(`${name}, in ${side}`, ()=>{
        memoryOf = memory;
        run();
    }));

check('the buddy places, joins and reports as the plain allocator does, over random work', ()=>{
    for (const bytes of [UNIT, 16 * UNIT, 256 * UNIT])
    {
        for (let seed = 1; seed <= 20; seed++)
        {
            let state = seed * 2654435761 >>> 0;
            const random = ()=>{
                state = (state * 1103515245 + 12345) >>> 0;
                return state / 2 ** 32;
            };
            const buddy = createBuddy(bytes);
            const plain = plainBuddy(bytes);
            /** @type {{ offset: number, length: number }[]} */
            const held = [];
            for (let step = 0; step < 2000; step++)
            {
                if (held.length > 0 && random() < 0.45)
                {
                    const [one] = held.splice(Math.floor(random() * held.length), 1);
                    buddy.give(one.offset, one.length);
                    plain.give(one.offset);
                }
                else
                {
                    // Mostly small bodies, now and then one past a unit or past the segment.
                    const length = 1 + Math.floor(random() ** 3 * bytes * 1.1);
                    const offset = buddy.place(length);
                    assert.equal(offset, plain.place(length), `${bytes}/${seed}/${step}: place ${length}`);
                    if (offset >= 0)
                    {
                        buddy.own(offset, step);
                        plain.own(offset, step);
                        held.push({ offset, length });
                    }
                }
                assert.equal(buddy.used(), plain.used());
                assert.equal(buddy.wasted(), plain.wasted());
                assert.equal(buddy.empty(), plain.empty());
                assert.equal(buddy.largest(), plain.largest());
                if (held.length > 0)
                {
                    // The block of a random size and place around a body held.
                    const one = held[Math.floor(random() * held.length)];
                    const span = Math.max(GRAIN << Math.floor(random() * 8),
                        1 << Math.ceil(Math.log2(one.length)));
                    const from = one.offset & -Math.min(span, bytes);
                    assert.deepEqual(buddy.ownersWithin(from, Math.min(span, bytes)),
                        plain.ownersWithin(from, Math.min(span, bytes)));
                }
            }
            for (const one of held)
            {
                buddy.give(one.offset, one.length);
            }
            assert.equal(buddy.empty(), true);
            assert.equal(buddy.largest(), bytes,
                `${bytes}/${seed}: one free block again once all went`);
        }
    }
});

check('small bodies lie several to a page, a body takes its length rounded to a grain, and the'
    + ' page is whole once they go',
()=>{
    const buddy = createBuddy(8 * UNIT);
    const offsets = Array.from({ length: UNIT / GRAIN }, ()=>buddy.place(100));
    assert.deepEqual(offsets, offsets.map((_, i)=>i * GRAIN),
        'a page of grains, one after another');
    assert.equal(buddy.used(), UNIT);
    assert.equal(buddy.wasted(), UNIT - offsets.length * 100);
    const nine = buddy.place(9000);
    assert.equal(nine, 4 * UNIT, 'in the half of the segment left whole');
    assert.equal(buddy.used(), UNIT + Math.ceil(9000 / GRAIN) * GRAIN,
        'its grains, not its power of two');
    assert.equal(buddy.place(UNIT - 1), UNIT, 'the next page');
    assert.equal(buddy.place(GRAIN), 4 * UNIT + Math.ceil(9000 / GRAIN) * GRAIN,
        'right after it');
    assert.deepEqual(buddy.ownersWithin(0, 8 * UNIT).length, offsets.length + 3);
    for (const at of offsets)
    {
        buddy.give(at, 100);
    }
    assert.deepEqual(buddy.ownersWithin(0, UNIT), []);
    assert.deepEqual([buddy.place(UNIT), buddy.place(UNIT)].sort((a, b)=>a - b), [0, 7 * UNIT],
        'the page is whole again, beside the end the 9000 left');
});

check('a body is placed below a bound where a block there holds it, and refused where none does',
    ()=>{
        const buddy = createBuddy(64 * 1024);
        // The first quarter and a block past the half taken, the second quarter freed.
        const a = buddy.place(16 * 1024);
        const b = buddy.place(16 * 1024);
        const c = buddy.place(32 * 1024);
        assert.deepEqual([a, b, c], [0, 16 * 1024, 32 * 1024]);
        buddy.give(b, 16 * 1024);
        buddy.give(c, 32 * 1024);
        // Free now: 16 KiB at 16 KiB and 32 KiB at 32 KiB, listed as given back.
        assert.equal(buddy.place(4096, 16 * 1024), -1, 'nothing free below 16 KiB');
        assert.equal(buddy.place(4096, 20 * 1024), 16 * 1024, 'the block that starts low enough');
        assert.equal(buddy.place(8192, 20 * 1024), -1, 'its rest runs past the bound');
        assert.equal(buddy.place(8192), 24 * 1024, 'unbounded, the smallest block that holds it');
    });

check('lists kept in a store: a second opening of it sees and changes the same blocks', ()=>{
    const bytes = 64 * GRAIN;
    const buffer = memoryOf(64 + buddyBytes(bytes) + 64);
    const guard = new Uint8Array(bytesOf(buffer));
    guard.fill(0xee);
    const one = createBuddy(bytes, { memory: buffer, at: 64, fresh: true });
    const two = createBuddy(bytes, { memory: buffer, at: 64, fresh: false });
    const a = one.place(3 * GRAIN);
    one.own(a, 7);
    const b = two.place(8 * GRAIN);
    two.own(b, 9);
    assert.ok(two.holds(a) && one.holds(b));
    assert.equal(two.lengthOf(a), 3 * GRAIN, 'the length it was placed with');
    /** @type {[number, number][]} */
    const seen = [];
    one.bodies((offset, owner)=>seen.push([offset, owner]));
    assert.deepEqual(seen.sort((x, y)=>x[0] - y[0]), [[a, 7], [b, 9]].sort((x, y)=>x[0] - y[0]));
    two.give(a, two.lengthOf(a));
    assert.equal(one.holds(a), false);
    assert.equal(one.used(), two.used());
    one.give(b, one.lengthOf(b));
    assert.equal(two.used(), 0);
    assert.equal(guard[63], 0xee, 'nothing written before the store');
    assert.equal(guard[64 + buddyBytes(bytes)], 0xee, 'nor after it');
});

check('a body placed with its owner names it from the store that makes it a body: no instant has'
    + ' a body with none', ()=>{
    const buffer = memoryOf(buddyBytes(UNIT));
    const buddy = createBuddy(UNIT, { memory: buffer, at: 0, fresh: true });
    // A copy of the store taken at each change would show it; the body's own word is
    // written before its order, so the first copy that sees a body sees its owner.
    const offset = buddy.place(256, UNIT, 7);
    /** @type {[number, number][]} */
    const seen = [];
    buddy.bodies((at, owner)=>seen.push([at, owner]));
    assert.deepEqual(seen, [[offset, 7]]);
    const other = createBuddy(UNIT, { memory: buffer, at: 0, fresh: false });
    assert.deepEqual(other.ownersWithin(offset, 256), [7], 'another opening of the store sees it');
});

check('lists made again from the bodies placed: placed where they lay, the free blocks are the'
    + ' same, and a place where no free block holds a body is refused', ()=>{
    let seed = 7;
    const random = (/** @type {number} */ below)=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % below;
    };
    for (let round = 0; round < 50; round++)
    {
        const bytes = 1 << 16;
        const first = createBuddy(bytes);
        /** @type {[number, number][]} */
        let placed = [];
        for (let k = 0; k < 40; k++)
        {
            const length = 1 + random(4096);
            const at = first.place(length);
            if (at >= 0)
            {
                placed.push([at, length]);
            }
        }
        placed = placed.filter(([at, length])=>{
            const keep = random(2) === 0;
            if (!keep)
            {
                first.give(at, length);
            }
            return keep;
        });
        const again = createBuddy(bytes);
        for (const [at, length] of placed)
        {
            assert.equal(again.placeAt(at, length), true, `round ${round}: ${length} at ${at}`);
            assert.equal(again.placeAt(at, length), false, 'taken already');
        }
        assert.deepEqual([again.used(), again.wasted(), again.largest()],
            [first.used(), first.wasted(), first.largest()]);
        // The rest filled grain by grain: the same grains free in both.
        const grainsOf = (/** @type {ReturnType<typeof createBuddy>} */ buddy)=>{
            const free = [];
            for (let at = buddy.place(GRAIN); at >= 0; at = buddy.place(GRAIN))
            {
                free.push(at);
            }
            return free.sort((a, b)=>a - b);
        };
        assert.deepEqual(grainsOf(again), grainsOf(first), `round ${round}: the free grains`);
    }
    const buddy = createBuddy(1 << 16);
    assert.equal(buddy.placeAt(512, 1024), false, 'not at a multiple of its block');
    assert.equal(buddy.placeAt(1 << 16, 512), false, 'past the end');
    assert.equal(buddy.placeAt(0, 0), false);
});

check('a body grows in place inside its block over free grains, never past it or over another,'
    + ' and every grain comes back joined', ()=>{
    const buddy = createBuddy(64 * 1024);
    // 3 grains, in a block of 4: its fourth grain free.
    const a = buddy.place(3 * GRAIN);
    assert.equal(buddy.grow(a, 4 * GRAIN), true);
    assert.equal(buddy.lengthOf(a), 4 * GRAIN);
    assert.equal(buddy.grow(a, 5 * GRAIN), false, 'past its block');
    assert.equal(buddy.grow(a, 2 * GRAIN), true, 'shorter: nothing to do');
    assert.equal(buddy.lengthOf(a), 4 * GRAIN);
    // 5 grains in a block of 8: a body placed in its tail stops it at that body.
    const b = buddy.place(5 * GRAIN);
    const c = buddy.place(GRAIN);
    assert.equal(c, b + 5 * GRAIN, 'the tail\'s first grain');
    assert.equal(buddy.grow(b, 6 * GRAIN), false, 'over another body');
    buddy.give(c, buddy.lengthOf(c));
    assert.equal(buddy.grow(b, 7 * GRAIN), true);
    assert.equal(buddy.place(GRAIN), b + 7 * GRAIN, 'what is left of its block free again');
    assert.equal(buddy.grow(b, 8 * GRAIN), false, 'that grain held now');
    // A bound: a body grows no further than `below`.
    const d = buddy.place(9 * GRAIN);
    assert.equal(buddy.grow(d, 16 * GRAIN, d + 12 * GRAIN), false);
    assert.equal(buddy.grow(d, 12 * GRAIN, d + 12 * GRAIN), true);
    for (const [at] of [[a], [b], [b + 7 * GRAIN], [d]])
    {
        buddy.give(at, buddy.lengthOf(at));
    }
    assert.equal(buddy.empty(), true);
    assert.equal(buddy.used(), 0);
    assert.equal(buddy.largest(), 64 * 1024, 'one free block again');
});

check('lists grown to a larger segment keep every body and free block, the room past them free',
    ()=>{
        const small = 64 * 1024;
        const size = 4 * small;
        const memory = memoryOf(buddyBytes(small) + buddyBytes(size) + 8);
        const at = Math.ceil(buddyBytes(small) / 8) * 8;
        const buddy = createBuddy(small, { memory, at: 0, fresh: true });
        /** The same bodies in a buddy of `size` from its making: the grown one must place as it does. */
        const plain = createBuddy(size);
        const bodies = [3, 700, 20000, 9000, 512].map((length, owner)=>{
            const offset = buddy.place(length, small, owner);
            assert.equal(plain.place(length, small, owner), offset);
            return { offset, length, owner };
        });
        buddy.give(bodies[1].offset, bodies[1].length);
        plain.give(bodies[1].offset, bodies[1].length);
        const grown = buddy.grown(size, { memory, at });
        assert.equal(grown.bytes, size);
        assert.equal(grown.metadataBytes(), buddyBytes(size));
        assert.deepEqual([grown.used(), grown.wasted()], [plain.used(), plain.wasted()]);
        for (const { offset, owner } of [bodies[0], ...bodies.slice(2)])
        {
            assert.equal(grown.holds(offset), true);
            assert.equal(grown.ownerOf(offset), owner);
        }
        assert.deepEqual(grown.ownersWithin(0, size), plain.ownersWithin(0, size));
        assert.equal(grown.largest(), plain.largest());
        for (const length of [GRAIN, 3000, small, 2 * small, 600])
        {
            assert.equal(grown.place(length), plain.place(length), `${length} placed alike`);
        }
        // Every body gone, one free block of the whole segment: the grown room joined in.
        const empty = createBuddy(small, { memory, at: 0, fresh: true });
        const whole = empty.grown(size, { memory, at });
        assert.equal(whole.largest(), size);
        assert.throws(()=>whole.grown(size, { memory, at: 0 }), RangeError);
    });

check('lists another wrote over are said where they are not whole, not walked for ever', ()=>{
    const size = 64 * 1024;
    const memory = memoryOf(buddyBytes(size));
    const buddy = createBuddy(size, { memory, at: 0, fresh: true });
    const offsets = [3000, 600, 9000].map((length, owner)=>buddy.place(length, size, owner));
    const whole = new Uint8Array(bytesOf(memory)).slice();
    // As a page of them zeroed by its next taker leaves them: a body placed, of no length.
    for (const length of [0, -1, 4000])
    {
        const words = new Int32Array(bytesOf(memory));
        const lengths = buddyBytes(size) / 4 - 4 - size / GRAIN - size / GRAIN / 4;
        words[lengths + offsets[1] / GRAIN] = length;
        assert.throws(()=>buddy.ownersWithin(0, size), new RegExp(
            `room lists are not whole at ${offsets[1]} of ${size} bytes: mark 32, length ${length},`
            + ' owner 1'));
        assert.throws(()=>buddy.end(), /not whole/);
        new Uint8Array(bytesOf(memory)).set(whole);
    }
    assert.deepEqual(buddy.ownersWithin(0, size), [0, 1, 2]);
});

check('room in a hole: in a span that holds something, never the one named, ending within reach,'
    + ' free bytes of each span as they are', ()=>{
    const SPAN = 65536;
    const buddy = createBuddy(4 * SPAN);
    assert.equal(buddy.place(32768), 0);
    assert.equal(buddy.place(SPAN), SPAN);
    assert.equal(buddy.placeAt(2 * SPAN, 32768), true);
    const holes = new Int32Array(4);
    assert.equal(buddy.holesIn(SPAN, 4 * SPAN, holes), 65536);
    // The last is free whole: no hole.
    assert.deepEqual([...holes], [32768, 0, 32768, 0]);
    assert.equal(buddy.placeInHole(30000, SPAN, 2 * SPAN, 0, SPAN), -1,
        'the other lies past the reach');
    assert.equal(buddy.placeInHole(30000, SPAN, 4 * SPAN, 0, SPAN), 2 * SPAN + 32768);
    assert.equal(buddy.placeInHole(30000, SPAN, 4 * SPAN, 0, SPAN), -1);
    assert.equal(buddy.placeInHole(30000, SPAN, 4 * SPAN, SPAN, 3 * SPAN), 32768);
});

check('marks lie in the memory a byte a grain as before, and an offset outside the segment is'
    + ' refused, not read of what lies after its lists', ()=>{
    const bytes = 8 * UNIT;
    const at = 64;
    const buffer = memoryOf(at + buddyBytes(bytes) + 64);
    new Uint8Array(bytesOf(buffer)).fill(0x20);
    const buddy = createBuddy(bytes, { memory: buffer, at, fresh: true });
    const marks = new Int8Array(bytesOf(buffer), at + buddyBytes(bytes) - bytes / GRAIN, bytes / GRAIN);
    assert.equal(buddy.place(3 * GRAIN), 0);
    assert.deepEqual([...marks.subarray(0, 9)], [0x20, -1, -1, 0x40, 0x42, -1, -1, -1, 0x43]);
    for (const offset of [bytes, bytes + GRAIN, -GRAIN, GRAIN / 2])
    {
        assert.equal(buddy.holds(offset), false);
        assert.equal(buddy.away(offset), false);
        assert.throws(()=>buddy.give(offset, GRAIN), /no body/);
        assert.throws(()=>buddy.grow(offset, GRAIN), /no body/);
        assert.throws(()=>buddy.own(offset, 1), RangeError);
        assert.throws(()=>buddy.ownerOf(offset), RangeError);
    }
    buddy.give(0, 3 * GRAIN);
    assert.equal(buddy.largest(), bytes);
    assert.ok(new Uint8Array(bytesOf(buffer), at + buddyBytes(bytes)).every(byte=>byte === 0x20));
    assert.ok(new Uint8Array(bytesOf(buffer), 0, at).every(byte=>byte === 0x20));
});

check('bodies asked for in a page inside a larger free block are none; the lists are whole', ()=>{
    const SPAN = 65536;
    const buddy = createBuddy(8 * SPAN);
    for (let owner = 0; owner < 8; owner++)
    {
        buddy.place(SPAN, 8 * SPAN, owner);
    }
    // Twins: one block of two pages, that starts at the page before.
    buddy.give(2 * SPAN, SPAN);
    buddy.give(3 * SPAN, SPAN);
    assert.deepEqual(buddy.ownersWithin(3 * SPAN, SPAN), []);
    assert.deepEqual(buddy.ownersWithin(2 * SPAN, SPAN), []);
    assert.deepEqual(buddy.ownersWithin(3 * SPAN + GRAIN, GRAIN), []);
    assert.deepEqual(buddy.ownersWithin(0, 8 * SPAN), [0, 1, 4, 5, 6, 7]);
    // Of four pages, the last of them asked for, and with the page after it given away.
    buddy.give(0, SPAN);
    buddy.give(SPAN, SPAN);
    buddy.give(4 * SPAN, SPAN);
    assert.equal(buddy.withdrawAt(4 * SPAN, SPAN), true);
    for (let page = 0; page < 5; page++)
    {
        assert.deepEqual(buddy.ownersWithin(page * SPAN, SPAN), [], `page ${page}`);
    }
    assert.deepEqual(buddy.ownersWithin(4 * SPAN, 4 * SPAN), [5, 6, 7]);
});
