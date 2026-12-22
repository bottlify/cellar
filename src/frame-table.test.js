/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The frame table's format: what a reader testing `entry & 3` finds for every
 * state a writer leaves a frame in.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { FRAMES_MOST, FRAME_BYTES, FRAME_CHECK, FRAME_CLOSED, FRAME_ENTRY_BITS, FRAME_OUT,
    FRAME_SEAM, FRAME_TRIMMED, deltaOf, entryBytesFor, frameAt, frameBits, frameDelta,
    isUnmapped, readPlace, mapFrame, markFrameClosed, markSeams, placeOf } from './frame-table.js';

const NULL = 15 * FRAME_BYTES;

/** A table of `count` frames, every one unmapped. @param {number} count */
const tableOf = count=>{
    const table = new Uint32Array(new SharedArrayBuffer(count * 4));
    for (let frame = 0; frame < count; frame++)
    {
        mapFrame(table, NULL, frame, -1);
    }
    return table;
};

test('a mapped frame is its delta alone; frames that follow one another have no seam', ()=>{
    const table = tableOf(8);
    mapFrame(table, NULL, 2, 5 * FRAME_BYTES);
    mapFrame(table, NULL, 3, 6 * FRAME_BYTES);
    assert.equal(table[2] & 3, 0, 'frame 3 follows frame 2: no bit');
    assert.equal(table[3] & 3, FRAME_SEAM, 'frame 4 is not mapped: a seam');
    assert.equal(table[1] & 3, FRAME_CHECK | FRAME_SEAM, 'unmapped');
    assert.equal(placeOf(table, 2 * FRAME_BYTES + 7), 5 * FRAME_BYTES + 7);
    assert.equal(placeOf(table, 3 * FRAME_BYTES + 1), 6 * FRAME_BYTES + 1);
    assert.equal(placeOf(table, FRAME_BYTES), -1);
    // Mapped apart: the frame before carries the seam.
    mapFrame(table, NULL, 3, 1 * FRAME_BYTES);
    assert.equal(table[2] & 3, FRAME_SEAM);
});

test('deltas wrap mod 2^32: a high frame mapped low', ()=>{
    const table = tableOf(0x10000);
    mapFrame(table, NULL, 0xffff, 2 * FRAME_BYTES);
    assert.equal(deltaOf(table[0xffff]), (2 * FRAME_BYTES - 0xffff * FRAME_BYTES) >>> 0);
    assert.equal(placeOf(table, 0xffff * FRAME_BYTES + 3), 2 * FRAME_BYTES + 3);
    assert.equal(table[0xffff] & FRAME_SEAM, FRAME_SEAM,
        'the space\'s last frame is followed by none');
});

test('paged out and trimmed come with FRAME_CHECK, and the frame before gets a seam', ()=>{
    const table = tableOf(4);
    mapFrame(table, NULL, 0, 4 * FRAME_BYTES);
    mapFrame(table, NULL, 1, 5 * FRAME_BYTES);
    assert.equal(table[0] & 3, 0);
    for (const bit of [FRAME_OUT, FRAME_TRIMMED, FRAME_CLOSED])
    {
        mapFrame(table, NULL, 1, bit === FRAME_OUT ? -1 : 5 * FRAME_BYTES, bit);
        assert.equal(table[1] & (FRAME_CHECK | bit), FRAME_CHECK | bit, `bit ${bit} with CHECK`);
        // A window read from frame 0's entry into frame 1 meets the test too.
        assert.notEqual(table[0] & 3, 0, `the window across into a frame with bit ${bit}`);
        assert.equal(placeOf(table, FRAME_BYTES), -1);
    }
    mapFrame(table, NULL, 1, -1, FRAME_OUT);
    assert.equal(isUnmapped(table, 1, NULL), false, 'paged out is not unmapped');
    mapFrame(table, NULL, 1, -1);
    assert.equal(isUnmapped(table, 1, NULL), true);
    assert.throws(()=>mapFrame(table, NULL, 1, -1, FRAME_SEAM), /bits/);
    assert.throws(()=>mapFrame(table, NULL, 1, 100), /frame 1/);
});

test('a frame closed and opened: FRAME_CHECK follows while no other reason holds it', ()=>{
    const table = tableOf(4);
    mapFrame(table, NULL, 0, 4 * FRAME_BYTES);
    mapFrame(table, NULL, 1, 5 * FRAME_BYTES);
    markFrameClosed(table, NULL, 1, true);
    assert.equal(table[1] & (FRAME_CHECK | FRAME_CLOSED), FRAME_CHECK | FRAME_CLOSED);
    assert.equal(table[0] & FRAME_SEAM, FRAME_SEAM);
    markFrameClosed(table, NULL, 1, false);
    assert.equal(table[1] & FRAME_ENTRY_BITS & ~FRAME_SEAM, 0);
    assert.equal(table[0] & 3, 0, 'the seam gone with it');
    // Trimmed and closed: opened, it stays FRAME_CHECK for the trim.
    mapFrame(table, NULL, 1, 5 * FRAME_BYTES, FRAME_TRIMMED | FRAME_CLOSED);
    markFrameClosed(table, NULL, 1, false);
    assert.equal(table[1] & (FRAME_CHECK | FRAME_CLOSED | FRAME_TRIMMED),
        FRAME_CHECK | FRAME_TRIMMED);
    // An unmapped frame keeps its FRAME_CHECK whatever is said of its pages.
    markFrameClosed(table, NULL, 2, false);
    assert.equal(table[2] & FRAME_CHECK, FRAME_CHECK);
});

test('seams marked over a range as the entries say', ()=>{
    const table = tableOf(6);
    for (let frame = 0; frame < 6; frame++)
    {
        table[frame] = (8 * FRAME_BYTES) | FRAME_SEAM;
    }
    markSeams(table, 0, 5);
    assert.deepEqual([...table].map(entry=>entry & 3), [0, 0, 0, 0, 0, FRAME_SEAM]);
});

test('the reader\'s contract over every state a frame is left in: a place, fault or real',
    ()=>{
        const table = new Uint32Array(new SharedArrayBuffer(16));
        const physical = 9 * FRAME_BYTES;
        const address = FRAME_BYTES + 0x1234;
        const open = ()=>true;
        const shut = ()=>false;
        for (const reasons of [0, FRAME_CLOSED, FRAME_OUT, FRAME_TRIMMED,
            FRAME_CLOSED | FRAME_OUT, FRAME_CLOSED | FRAME_TRIMMED, FRAME_OUT | FRAME_TRIMMED,
            FRAME_CLOSED | FRAME_OUT | FRAME_TRIMMED])
        {
            // Mapped, with the next frame following it or not (SEAM).
            for (const next of [physical + FRAME_BYTES, -1])
            {
                mapFrame(table, NULL, 2, next);
                mapFrame(table, NULL, 1, reasons & FRAME_OUT ? -1 : physical, reasons);
                const entry = table[1];
                const said = `reasons ${reasons}, next ${next}`;
                if (reasons === 0)
                {
                    assert.equal(readPlace(table, NULL, address, shut), physical + 0x1234, said);
                    // The guest's own mask of its entry word, a word's bits, not a position.
                    // eslint-disable-next-line style/no-bit-align
                    assert.equal((address + (entry & ~3)) >>> 0, physical + 0x1234,
                        `${said}: the fast path's own sum`);
                }
                else if ((reasons & (FRAME_OUT | FRAME_TRIMMED)) !== 0)
                {
                    assert.equal(readPlace(table, NULL, address, open), 'fault', said);
                }
                else
                {
                    assert.equal(readPlace(table, NULL, address, open), physical + 0x1234, said);
                    assert.equal(readPlace(table, NULL, address, shut), 'real', said);
                    // What a slow path that masked & ~3 would read: off by the reason's bits.
                    // eslint-disable-next-line style/no-bit-align
                    assert.notEqual((address + (entry & ~3)) >>> 0, physical + 0x1234, said);
                }
            }
        }
        mapFrame(table, NULL, 1, -1);
        assert.equal(readPlace(table, NULL, address, open), 'real', 'unmapped');
    });

const G4 = 2 ** 32;

/** A table of 8-byte entries of `count` frames, every one unmapped. @param {number} count */
const wideOf = count=>{
    const table = new BigInt64Array(new SharedArrayBuffer(count * 8));
    for (let frame = 0; frame < count; frame++)
    {
        mapFrame(table, NULL, frame, -1);
    }
    return table;
};

test('an entry is 4 bytes where every place lies below 4 GiB, 8 where one may lie past it', ()=>{
    assert.deepEqual([G4 - FRAME_BYTES, G4, G4 + 1, 16 * G4].map(pagesEnd=>entryBytesFor(
        { address: 'i64', pagesEnd })), [4, 4, 8, 8]);
    assert.equal(entryBytesFor({ address: 'i32', pagesEnd: G4 }), 4);
});

test('8-byte entries: a frame mapped past 4 GiB, below its address and above it, read as the'
    + ' fast path reads it and by readPlace; seams and bits in the low half', ()=>{
    const table = wideOf(8);
    const far = 5 * G4 + 3 * FRAME_BYTES;
    mapFrame(table, NULL, 2, far);
    mapFrame(table, NULL, 3, far + FRAME_BYTES);
    mapFrame(table, NULL, 5, 4 * FRAME_BYTES);
    assert.equal(placeOf(table, 2 * FRAME_BYTES + 9), far + 9);
    assert.equal(placeOf(table, 3 * FRAME_BYTES + 9), far + FRAME_BYTES + 9);
    assert.equal(placeOf(table, 5 * FRAME_BYTES + 9), 4 * FRAME_BYTES + 9);
    assert.equal(frameDelta(table, 5), -FRAME_BYTES, 'a delta below the address: signed');
    // The fast path as generated code makes it: the entry whole, its low two bits, an add.
    const entry = table[2];
    assert.equal(Number(entry & 3n), 0, 'frame 3 follows frame 2: no bit');
    assert.equal(BigInt(2 * FRAME_BYTES + 9) + (entry & ~3n), BigInt(far + 9));
    assert.equal(Number(table[3] & 3n), FRAME_SEAM, 'frame 4 not mapped: a seam');
    assert.equal(frameBits(table, 1) & 3, FRAME_CHECK | FRAME_SEAM);
    assert.equal(isUnmapped(table, 1, NULL), true);
    assert.equal(isUnmapped(table, 2, NULL), false);
    mapFrame(table, NULL, 2, -1, FRAME_OUT);
    assert.equal(readPlace(table, NULL, 2 * FRAME_BYTES, ()=>true), 'fault');
    assert.equal(isUnmapped(table, 2, NULL), false, 'paged out is not unmapped');
    mapFrame(table, NULL, 2, far, FRAME_CLOSED);
    assert.equal(readPlace(table, NULL, 2 * FRAME_BYTES + 1, ()=>true), far + 1);
    assert.equal(readPlace(table, NULL, 2 * FRAME_BYTES + 1, ()=>false), 'real');
    markFrameClosed(table, NULL, 2, false);
    assert.equal(placeOf(table, 2 * FRAME_BYTES + 1), far + 1, 'opened: the fast path again');
    assert.equal(frameAt(table, 2), far);
});

test('a space past 4 GiB: frames up to 2^20, addresses numbers past 2^32, at either width', ()=>{
    const last = FRAMES_MOST - 1;
    const far = last * FRAME_BYTES;
    for (const table of [new Uint32Array(new SharedArrayBuffer(FRAMES_MOST * 4)),
        new BigInt64Array(new SharedArrayBuffer(FRAMES_MOST * 8))])
    {
        const width = table.BYTES_PER_ELEMENT;
        mapFrame(table, NULL, last, 7 * FRAME_BYTES);
        mapFrame(table, NULL, 0x10003, 8 * FRAME_BYTES);
        assert.equal(placeOf(table, far + 5), 7 * FRAME_BYTES + 5, `${width}: the last frame`);
        assert.equal(placeOf(table, 0x10003 * FRAME_BYTES + 5), 8 * FRAME_BYTES + 5,
            `${width}: a frame just past 4 GiB`);
        assert.equal(frameAt(table, last), 7 * FRAME_BYTES);
        assert.equal(frameBits(table, last) & FRAME_SEAM, FRAME_SEAM, 'the space\'s last');
        if (width === 4)
        {
            // The fast path as generated code makes it: the address's low 32 bits plus
            // the entry mod 2^32.
            assert.equal((0x10003 * FRAME_BYTES % G4 + deltaOf(Number(table[0x10003]))) % G4,
                8 * FRAME_BYTES);
        }
    }
});

test('an 8-byte entry whose high half changes gets FRAME_CHECK on its low half before the high'
    + ' half is stored, and its low half last', ()=>{
    const table = wideOf(4);
    mapFrame(table, NULL, 1, 2 * FRAME_BYTES);
    const halves = new Int32Array(table.buffer);
    /** @type {string[]} */
    const seen = [];
    const { store, or } = Atomics;
    /** What each store to frame 1's halves left the entry saying. */
    const note = ()=>{
        seen.push(`${halves[2] & FRAME_CHECK ? 'check' : 'fast'} ${halves[3]}`);
    };
    try
    {
        /** Whether a store is to frame 1's halves. @param {any} view @param {number} at */
        const ours = (view, at)=>view.buffer === table.buffer && view.BYTES_PER_ELEMENT === 4
            && (at === 2 || at === 3);
        /** @type {any} */ (Atomics).store = (/** @type {any} */ view, /** @type {any} */ at,
            /** @type {any} */ value)=>
        {
            const done = store(view, at, value);
            if (ours(view, at))
            {
                note();
            }
            return done;
        };
        /** @type {any} */ (Atomics).or = (/** @type {any} */ view, /** @type {any} */ at,
            /** @type {any} */ value)=>
        {
            const done = or(view, at, value);
            if (ours(view, at))
            {
                note();
            }
            return done;
        };
        mapFrame(table, NULL, 1, 6 * G4);
    }
    finally
    {
        Object.assign(Atomics, { store, or });
    }
    // Every state between: whole (the old, the new) or saying take the slow path.
    // The delta, 6 * 2^32 less the frame's address, has 5 in its high half.
    assert.deepEqual(seen, ['check 0', 'check 5', 'fast 5']);
    assert.equal(placeOf(table, FRAME_BYTES + 2), 6 * G4 + 2);
});

/**
 * `run`, with `meddle` called right after each load of the memory's words, as another thread's
 * writes fall between two of them.
 *
 * @template T
 * @param {() => T} run @param {() => void} meddle @returns {T}
 */
const between = (run, meddle)=>{
    const load = Atomics.load;
    let inside = false;
    Atomics.load = /** @type {any} */ ((/** @type {any} */ words, /** @type {number} */ at)=>{
        const said = load(words, at);
        if (!inside)
        {
            inside = true;
            meddle();
            inside = false;
        }
        return said;
    });
    try
    {
        return run();
    }
    finally
    {
        Atomics.load = load;
    }
};

for (const width of [4, 8])
{
    test(`a frame put out between two looks of a thread without the lock is not unmapped, nor has`
        + ` a place it never had: ${width}-byte entries`, ()=>{
        const table = width === 4 ? tableOf(4) : wideOf(4);
        const at = 5 * FRAME_BYTES;
        for (const was of [0, FRAME_TRIMMED, FRAME_CLOSED])
        {
            const put = ()=>mapFrame(table, NULL, 1, at, was);
            const out = ()=>mapFrame(table, NULL, 1, -1, FRAME_OUT);
            put();
            assert.equal(between(()=>isUnmapped(table, 1, NULL), out), false);
            put();
            const place = between(()=>placeOf(table, FRAME_BYTES + 3), out);
            assert.equal(place, was === 0 ? at + 3 : -1);
            put();
            assert.equal(between(()=>readPlace(table, NULL, FRAME_BYTES + 3, ()=>true), out),
                was === FRAME_TRIMMED ? 'fault' : at + 3);
        }
        // And one mapped as it is looked at: what it was, or what it is.
        mapFrame(table, NULL, 1, -1);
        assert.equal(between(()=>isUnmapped(table, 1, NULL), ()=>mapFrame(table, NULL, 1, at)),
            true);
    });
}

test('an 8-byte entry whose high half changes asks a reader to call the owner until it is whole:'
    + ' never a place half of each, nor an unmapped frame', ()=>{
    const table = wideOf(4);
    // One 4 GiB past the null frame: its low half with the null frame's high is the null frame.
    const places = [3 * G4 + 2 * FRAME_BYTES, 7 * G4 + 9 * FRAME_BYTES, NULL + G4];
    /** @type {[number, number][]} */
    const steps = [[places[0], 0], [places[1], 0], [places[2], 0], [-1, FRAME_OUT], [places[1], 0],
        [-1, 0], [places[2], FRAME_CLOSED], [-1, FRAME_OUT], [-1, 0], [places[0], 0]];
    const store = Atomics.store;
    for (const [physical, bits] of steps)
    {
        /** @type {(number | string)[]} */
        const read = [];
        /** @type {boolean[]} */
        const none = [];
        const look = ()=>{
            read.push(readPlace(table, NULL, FRAME_BYTES + 5, ()=>true));
            none.push(isUnmapped(table, 1, NULL));
        };
        const watched = /** @type {any} */ ((/** @type {any[]} */ ...given)=>{
            const said = /** @type {any} */ (store)(...given);
            look();
            return said;
        });
        look();
        Atomics.store = watched;
        try
        {
            mapFrame(table, NULL, 1, physical, bits);
        }
        finally
        {
            Atomics.store = store;
        }
        look();
        const whole = new Set([read[0], read.at(-1), 'fault']);
        assert.deepEqual(read.filter(place=>!whole.has(place)), [], `to ${physical}, ${bits}`);
        assert.ok(none[0] || none.at(-1) || !none.includes(true), `to ${physical}, ${bits}`);
    }
});
