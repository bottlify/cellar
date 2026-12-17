/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Bytes written into a room of the stash a link hands out (`buffer`) and sent from
 * there: the other side reads that very room, no copy made; a room is sent once,
 * given back as the handler settles, and one not sent given back by `giveBack` or the
 * side's close. Over seeded random programs the other side reads what it would of the
 * same bytes sent as a thread's own, the figures alike, and every room comes back.
 */

import { afterEach } from 'node:test';
import { asOnAPage, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { LinkClosed, createLinkMemory, openLink } from './link.js';

/** @type {Set<{ close: () => any }>} */
const left = new Set();
afterEach(()=>{
    for (const each of left)
    {
        each.close();
    }
    left.clear();
});
/** `openLink`, the side ended after the test. @type {typeof openLink} */
const open = (end, handlers, options)=>{
    const link = openLink(end, handlers, options);
    left.add(link);
    return link;
};

/** `count` bytes, each its index plus `seed`. @param {number} count @param {number} seed */
const bytesOf = (count, seed)=>Uint8Array.from({ length: count }, (_, k)=>(k + seed) & 255);

/**
 * A call of `side`, answered by `other` pumping in this thread.
 *
 * @param {any} side @param {any} other @param {string} method @param {any[]} args
 */
const callNow = async(side, other, method, args)=>{
    const answered = side.call('t', method, args);
    other.pump();
    side.pump();
    return answered;
};

test('a buffer is written where the other side reads it and sent with no copy, once: given back as'
    + ' its handler settles; one not sent given back; a short one lent all the same; none where'
    + ' the stash has no room', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16, stash: 8192 });
    /** @type {Uint8Array[]} */
    const seen = [];
    const other = open(b, { t: { m: (/** @type {Uint8Array} */ v)=>{
        seen.push(v);
        return v[1];
    } } });
    const side = open(a, {});
    const buffer = /** @type {Uint8Array} */ (side.buffer(3000));
    assert.equal(buffer.buffer, a.memory, 'in the link\'s memory');
    buffer.set(bytesOf(3000, 7));
    assert.equal(await callNow(side, other, 'm', [buffer]), 8);
    assert.equal(seen[0].byteOffset, buffer.byteOffset, 'read in the very room it was written in');
    assert.equal(side.figures().lentBytes, 3000);
    assert.equal(side.figures().copiedBytes, 0);
    assert.throws(()=>side.tell('t', 'm', [buffer]), /a room lent again/, 'sent once');
    assert.equal(side.giveBack(buffer), false, 'sent: the other side\'s');
    // Short of `LEND_FROM`, a part from its start: lent, never copied through the ring.
    const short = /** @type {Uint8Array} */ (side.buffer(4096));
    short.set(bytesOf(100, 1));
    assert.equal(await callNow(side, other, 'm', [short.subarray(0, 100)]), 2);
    assert.equal(seen[1].byteOffset, short.byteOffset);
    assert.equal(seen[1].length, 100);
    assert.equal(side.figures().copiedBytes, 0);
    // Taken and not sent: the side's until it gives it back.
    const whole = /** @type {Uint8Array} */ (side.buffer(8192));
    assert.equal(side.buffer(1), null, 'no room: the caller sends its own bytes');
    assert.equal(side.giveBack(whole), true);
    assert.equal(side.giveBack(whole), false);
    assert.equal(side.giveBack(bytesOf(10, 0)), false, 'bytes of its own: no room');
    const all = /** @type {Uint8Array} */ (side.buffer(8192));
    all.set(bytesOf(8192, 5));
    assert.equal(await callNow(side, other, 'm', [all]), 6,
        'the whole stash: every room came back');
    // A closed link hands out no buffer, as it sends nothing; one held went back with it.
    const held = /** @type {Uint8Array} */ (side.buffer(4096));
    side.close();
    assert.throws(()=>side.buffer(1024), LinkClosed);
    assert.equal(side.giveBack(held), false, 'given back by the close');
});

test('a buffer in a record kept for room, on a thread that may not block, is the record\'s as it'
    + ' is - no copy - and given back to the side where the record cannot go yet', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16, stash: 8192 });
    /** @type {Uint8Array[]} */
    let kept = [];
    let keeping = true;
    /** @type {Uint8Array[]} */
    const seen = [];
    /** @type {any} */
    let other;
    other = open(b, { t: { m: (/** @type {Uint8Array[]} */ ...values)=>{
        seen.push(...values);
        if (keeping)
        {
            kept = values;
            values.forEach(value=>other.keep(value));
        }
        return values.map(value=>value[1]);
    } } });
    const side = open(a, {});
    assert.deepEqual(await callNow(side, other, 'm', [bytesOf(3000, 1)]), [2]);
    keeping = false;
    // The buffer finds its room; the bytes after it none: the buffer goes back to the side,
    // not lent, and is lent again with them once the room comes.
    const buffer = /** @type {Uint8Array} */ (side.buffer(1500));
    buffer.set(bytesOf(1500, 2));
    const waiting = asOnAPage(()=>side.call('t', 'm', [buffer, bytesOf(3000, 3)]));
    other.pump();
    assert.equal(seen.length, 1, 'no room for all: not sent');
    other.giveBack(kept[0]);
    asOnAPage(()=>side.pump());
    other.pump();
    side.pump();
    // Said at once, not by a wait for an answer that would never come: a room copied
    // apart would keep the room it was copied from, and its record no room to go in.
    assert.equal(seen.length, 3, 'sent once the room came');
    assert.deepEqual(await waiting, [3, 4]);
    assert.equal(seen[1].byteOffset, buffer.byteOffset, 'the buffer itself, no copy');
    assert.equal(side.figures().copiedBytes, 0);
    assert.equal(await callNow(side, other, 'm', [bytesOf(8192, 5)]).then(got=>got[0]), 6,
        'the whole stash lent at once: nothing of it lost');
});

test('buffers sent go as a thread\'s own bytes do: over seeded random programs the other side reads'
    + ' the same bytes, the figures are the same, and every room comes back', async()=>{
    const stash = 1 << 20;
    for (let seed = 1; seed <= 20; seed++)
    {
        let state = seed * 2654435761 >>> 0;
        /** @param {number} below */
        const random = below=>{
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            return state % below;
        };
        /** Two links, the same program sent down each: of a thread's own bytes and of buffers. */
        const arms = [false, true].map(rooms=>{
            const { a, b } = createLinkMemory({ capacity: 1 << 16, stash });
            /** @type {number[][]} */
            const read = [];
            /** @type {ArrayBufferView[]} */
            const kept = [];
            /** @type {any} */
            let other;
            other = openLink(b, { t: { m: (/** @type {Uint8Array[]} */ ...values)=>{
                read.push(...values.map(value=>[value.length, value[0], value[value.length >>> 1],
                    value[value.length - 1]]));
                const keep = values.filter(()=>kept.length < 3 && random(4) === 0);
                keep.forEach(value=>{
                    other.keep(value);
                    kept.push(value);
                });
                return values.length;
            } } });
            return { rooms, side: openLink(a, {}), other, read, kept };
        });
        const program = Array.from({ length: 60 }, ()=>Array.from({ length: 1 + random(3) },
            ()=>({ length: 1024 + random(64 << 10), seed: random(256), dropped: random(8) === 0,
                back: random(3) })));
        for (const arm of arms)
        {
            // The handlers' keeps drawn from a draw of their own, the same down each arm.
            state = seed * 40503 >>> 0;
            for (const values of program)
            {
                const args = values.map(({ length, seed: from, dropped })=>{
                    const bytes = bytesOf(length, from);
                    const room = arm.rooms ? arm.side.buffer(length) : null;
                    if (arm.rooms && dropped)
                    {
                        // A buffer taken and not sent costs nothing once given back.
                        const spare = /** @type {Uint8Array} */ (arm.side.buffer(length));
                        assert.equal(arm.side.giveBack(spare), true);
                    }
                    room?.set(bytes);
                    return room ?? bytes;
                });
                assert.equal(await callNow(arm.side, arm.other, 'm', args), values.length);
                for (let back = values[0].back; back > 0 && arm.kept.length > 0; back--)
                {
                    arm.other.giveBack(/** @type {ArrayBufferView} */ (arm.kept.shift()));
                }
            }
            arm.kept.splice(0).forEach(view=>arm.other.giveBack(view));
        }
        const [own, rooms] = arms;
        assert.deepEqual(rooms.read, own.read, `seed ${seed}: what is read`);
        const figures = (/** @type {any} */ link)=>{
            const { lent, lentBytes, copiedBytes, kept } = link.figures();
            return { lent, lentBytes, copiedBytes, kept };
        };
        assert.deepEqual(figures(rooms.side), figures(own.side), `seed ${seed}: the figures`);
        assert.deepEqual(figures(rooms.other), figures(own.other), `seed ${seed}: the figures`);
        for (const arm of arms)
        {
            assert.notEqual(arm.side.buffer(stash), null, `seed ${seed}: every room back`);
            arm.side.close();
            arm.other.close();
        }
    }
});
