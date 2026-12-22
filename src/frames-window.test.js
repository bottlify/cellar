/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A space in the run's window: each of its frames at its home, the guest address plus one
 * constant, or not backed - whatever is mapped, freed, filled and taken by others beside it - so
 * code that reads the space by that constant is right wherever the state word says it may.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { FRAME_BYTES, FRAME_CHECK, frameAt, frameBits, isUnmapped, mapFrame }
    from './frame-table.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';
import { createMemory } from './memory.js';
import { framesBytes, openFrames } from './frames.js';
import { openQuiet, quietBytes } from './quiet.js';
import { bodyOf } from './cache.fixture.js';

const F = FRAME_BYTES;
const MIB = 1 << 20;
/** The bit of a page's flag byte that says it is away. */
const AWAY = 128;

/**
 * A run with a window and a space of `count` frames in it, `open` opening another space or the
 * same one again; `reads` a byte as code with the constant does, `writes` one.
 *
 * @param {{ hot?: number, window?: number, count?: number, asks?: boolean,
 *     flagged?: boolean, more?: object }} [shape]
 */
const windowed = async({ hot = 32 * MIB, window = 64 * MIB, count = 2048, asks = true,
    flagged = false, more = {} } = {})=>{
    const run = await createMemory({ memory: { hot, window, limit: 3 * hot }, threads: 8 });
    const nullFrame = run.place(F);
    /** @param {boolean} wants @param {number} frames */
    const make = (wants, frames)=>{
        const tableAt = run.place(frames * 4);
        const quietAt = run.place(quietBytes({ slots: 8 }));
        const at = run.place(framesBytes({ count: frames, pageCount: run.pages.count }));
        const table = new Uint32Array(run.memory.buffer, tableAt, frames);
        for (let frame = 0; frame < frames; frame++)
        {
            mapFrame(table, nullFrame, frame, -1);
        }
        const quiet = openQuiet({ memory: run.memory, at: quietAt, slots: 8,
            identity: run.identity });
        /** @type {Map<string, Uint8Array>} */
        const disk = new Map();
        const flags = { at: run.place(frames * 16), bit: AWAY };
        const options = { memory: run.memory, table, at, nullFrame, pages: run.pages, quiet, flags,
            window: wants && { ...flagged ? { flags } : {}, ...more }, pageFile: {
                evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
                    disk.set(name, view.slice());
                    return true;
                },
                restore: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
                    view.set(/** @type {Uint8Array} */ (disk.get(name)));
                    return true;
                },
                drop: (/** @type {string} */ name)=>disk.delete(name),
            } };
        return { space: openFrames(options), table, quiet, disk, options };
    };
    const made = make(asks, count);
    const at = made.space.window?.at ?? NaN;
    return { run, make, nullFrame, ...made,
        /** @param {number} address */
        reads: address=>new Uint8Array(run.memory.buffer)[at + address],
        /** @param {number} address @param {number} value */
        writes: (address, value)=>{
            new Uint8Array(run.memory.buffer)[at + address] = value;
        },
        state: ()=>new Int32Array(run.memory.buffer)[made.space.windowStateAt / 4],
        /** Every frame backed lies at its home, with no reason to ask; how many are backed. */
        whole: ()=>{
            let backed = 0;
            for (let frame = 0; frame < Math.min(count, window / F); frame++)
            {
                if (!isUnmapped(made.table, frame, nullFrame))
                {
                    backed++;
                    assert.equal(frameAt(made.table, frame), at + frame * F, `frame ${frame}`);
                    assert.equal(frameBits(made.table, frame) & FRAME_CHECK, 0, `frame ${frame}`);
                }
            }
            return backed;
        } };
};

/** A generator of numbers below `most`, the same each run. */
const numbers = ()=>{
    let seed = 9;
    return (/** @type {number} */ most)=>{
        seed = Math.imul(seed, 1103515245) + 12345 | 0;
        return (seed >>> 8) % most;
    };
};

test('a space that asks for the window has its frames at one constant, whatever is mapped and'
    + ' freed, in any order, with the cache and others taking pages beside it', async()=>{
    const s = await windowed();
    const { run, space } = s;
    assert.deepEqual(space.window, { at: 32 * MIB, bytes: 64 * MIB });
    assert.equal(s.state(), 0);
    const keeper = await run.openKeeper({ segmentBytes: MIB, disk: null });
    const reader = run.reader({ ...keeper.calls });
    const random = numbers();
    /** What the program wrote, by frame. @type {Map<number, number>} */
    const holds = new Map();
    /** @type {number[]} */
    const placed = [];
    for (let step = 0; step < 1500; step++)
    {
        const first = random(1000);
        const length = 1 + random(random(4) === 0 ? 20 : 3);
        if (holds.size > 160 || random(3) === 0)
        {
            assert.equal(space.unmap(first * F, length * F), true);
            for (let frame = first; frame < first + length; frame++)
            {
                holds.delete(frame);
            }
        }
        else
        {
            const deferred = random(2) === 0;
            assert.equal(space.map(first * F, length * F, { deferred }), 'ok');
            for (let frame = first; frame < first + length; frame++)
            {
                assert.equal(s.reads(frame * F + 77), holds.get(frame) ?? 0, `frame ${frame}`);
                holds.set(frame, 1 + random(250));
                s.writes(frame * F + 77, /** @type {number} */ (holds.get(frame)));
            }
        }
        step % 7 === 0 && reader.put(`b/${step}`, bodyOf(1000 + random(100_000), step));
        if (step % 50 === 0)
        {
            placed.push(run.place(F * (1 + random(3))));
            placed.length > 5 && run.give(/** @type {number} */ (placed.shift()));
        }
        step % 100 === 0 && assert.equal(s.whole(), holds.size);
    }
    assert.equal(s.whole(), holds.size);
    for (const [frame, value] of holds)
    {
        assert.equal(s.reads(frame * F + 77), value);
    }
    assert.equal(s.state(), 0);
    assert.equal(space.audit().wrong, 0);
    run.close();
});

test('a frame freed is had again at its home at once, zeroed, though a thread that read it before'
    + ' is inside its section still', async()=>{
    const s = await windowed();
    const other = openQuiet({ memory: s.run.memory, at: s.quiet.at, slots: 8,
        identity: s.run.identity.identities.join() });
    const slot = other.join();
    assert.equal(s.space.map(3 * F, 2 * F), 'ok');
    s.writes(3 * F, 5);
    s.writes(4 * F, 6);
    other.enter(slot);
    const free = s.run.pages.free();
    s.space.unmap(3 * F, F);
    s.space.settle();
    assert.equal(s.run.pages.free(), free, 'waits for the reader');
    assert.equal(s.space.map(3 * F, F), 'ok');
    assert.deepEqual([s.reads(3 * F), s.reads(4 * F)], [0, 6]);
    other.leave(slot);
    s.space.settle();
    assert.equal(s.whole(), 2, 'the give that waited is off');
    assert.equal(s.run.pages.free(), free);
    s.space.unmap(3 * F, 2 * F);
    s.space.settle();
    assert.equal(s.run.pages.free(), free + 2);
    s.run.close();
});

test('nothing of a window read by plain accesses goes from its page: not by the clock, a trim, an'
    + ' owner\'s word or another\'s want; the RAM full is said, and no page more is in use',
async()=>{
    const s = await windowed({ hot: 16 * MIB });
    const { run, space } = s;
    let mapped = 0;
    while (space.map(mapped * 3 * F, F) === 'ok')
    {
        s.writes(mapped * 3 * F, 1 + mapped % 200);
        mapped++;
    }
    assert.ok(mapped > 100 && mapped < 256, `${mapped} frames of a RAM of 256 pages`);
    assert.equal(run.pages.free(), 0);
    assert.equal(space.trim(10_000), 0);
    assert.equal(space.evictCold(100), 0);
    assert.equal(space.evictNow(0, 300 * F), 0);
    assert.throws(()=>run.place(2 * MIB), /no room/);
    assert.equal(s.disk.size, 0);
    assert.equal(s.whole(), mapped);
    for (let k = 0; k < mapped; k++)
    {
        assert.equal(s.reads(k * 3 * F), 1 + k % 200);
    }
    // One freed is one to have, wherever.
    space.unmap(0, F);
    assert.equal(space.map(7 * F, F), 'ok');
    assert.equal(space.discard(3 * F, F), 1, 'let go of: zeros where it lies');
    assert.equal(s.reads(3 * F), 0);
    run.close();
});

test('a source\'s frames with a home are filled before it answers, again where its bytes were on'
    + ' their way; those past the window at their first access', async()=>{
    const s = await windowed({ window: 1 * MIB, count: 64 });
    assert.equal(s.space.window?.bytes, MIB);
    let there = false;
    /** @type {number[]} */
    const filled = [];
    /** @param {number} frame @param {Uint8Array} bytes */
    const fill = (frame, bytes)=>{
        if (frame === 13 && !there)
        {
            return /** @type {const} */ ('later');
        }
        filled.push(frame);
        bytes.fill(frame);
        return true;
    };
    const source = { writable: ()=>false, fill };
    assert.equal(s.space.source(12 * F, 8 * F, source), 'later');
    there = true;
    assert.equal(s.space.source(12 * F, 8 * F, source), 'ok');
    assert.deepEqual(filled.sort((a, b)=>a - b), [12, 13, 14, 15]);
    assert.deepEqual([12, 13, 14, 15].map(frame=>s.reads(frame * F + 9)), [12, 13, 14, 15]);
    assert.equal(s.whole(), 4);
    assert.equal(s.space.fault(17), 'ok');
    assert.ok(frameAt(s.table, 17) < 32 * MIB, 'in the RAM, by the table');
    s.run.close();
});

test('one space has the window: another asks and has none, and lies in the RAM; it has it once the'
    + ' first has ended', async()=>{
    const s = await windowed();
    const second = s.make(true, 256);
    assert.equal(second.space.window, null);
    assert.equal(second.space.map(0, 4 * F), 'ok');
    assert.ok(frameAt(second.table, 0) < 32 * MIB);
    // An opening of the first by its place reads what it has.
    const again = openFrames({ pages: s.run.pages, space: s.space.place });
    assert.deepEqual(again.window, s.space.window);
    assert.equal(again.map(9 * F, F), 'ok');
    assert.equal(s.whole(), 1);
    again.close();
    assert.equal(s.space.map(0, 4 * F), 'ok');
    s.space.close({ end: true });
    const third = s.make(true, 4096);
    assert.deepEqual(third.space.window, { at: 32 * MIB, bytes: 64 * MIB });
    assert.equal(third.space.map(0, F), 'ok');
    const plain = s.make(false, 256);
    assert.equal(plain.space.window, null, 'not asked for');
    s.run.close();
});

test('with no flags a page at a second address of the space ends its window for good: said, and'
    + ' the frames lie anywhere after; a reader inside meanwhile is waited for', async()=>{
    const s = await windowed();
    assert.equal(s.space.map(0, 8 * F), 'ok');
    s.writes(2 * F, 42);
    const view = s.space.share(2 * F, F);
    assert.ok(view !== null);
    assert.equal(s.state(), 0, 'one address: its home');
    assert.equal(s.whole(), 8);
    const other = openQuiet({ memory: s.run.memory, at: s.quiet.at, slots: 8,
        identity: s.run.identity.identities.join() });
    const slot = other.join();
    other.enter(slot);
    assert.equal(s.space.share(6 * F, F, view), null, 'a reader is inside');
    assert.equal(s.state(), 2, 'and the next will know');
    other.leave(slot);
    assert.ok(s.space.share(6 * F, F, view) !== null);
    assert.equal(frameAt(s.table, 6), frameAt(s.table, 2));
    assert.equal(s.space.map(40 * F, 4 * F), 'ok');
    assert.ok(frameAt(s.table, 40) < 32 * MIB);
    assert.equal(s.reads(2 * F), 42, 'those there stay');
    assert.ok(s.space.trim(10_000) > 0, 'and may go');
    s.run.close();
});

test('short of RAM a window\'s frames go, once its readers know: the word rises, those inside are'
    + ' waited for, and from then on a page away is flagged before it goes and until it is back',
async()=>{
    const s = await windowed({ hot: 16 * MIB, flagged: true });
    const { run, space } = s;
    const flags = new Uint8Array(run.memory.buffer);
    const flagsAt = s.options.flags.at;
    /** A program's access as its code makes it once the word says 1. @param {number} address */
    const access = address=>{
        for (let asks = 0; (flags[flagsAt + (address >>> 12)] & AWAY) !== 0; asks++)
        {
            const said = space.fault(Math.floor(address / F));
            assert.ok(said === 'ok' || said === 'later', said);
            assert.ok(asks < 1000);
            space.settle();
        }
        assert.equal(frameAt(s.table, Math.floor(address / F)), 16 * MIB + address - address % F);
    };
    let mapped = 0;
    while (run.pages.free() > 0)
    {
        assert.equal(space.map(mapped * F, F), 'ok');
        s.writes(mapped * F + 5, 1 + mapped % 200);
        mapped++;
    }
    assert.equal(s.state(), 0);
    // Another bit of the byte is its owner's.
    flags[flagsAt + 3 * 16] = 1;
    const other = openQuiet({ memory: run.memory, at: s.quiet.at, slots: 8,
        identity: run.identity.identities.join() });
    const slot = other.join();
    other.enter(slot);
    assert.equal(space.map(mapped * F, F), 'later', 'a reader who does not know is inside');
    assert.equal(s.state(), 1);
    assert.equal(s.disk.size, 0);
    assert.ok(flags.subarray(flagsAt, flagsAt + mapped * 16).every(one=>(one & AWAY) === 0));
    other.leave(slot);
    const random = numbers();
    /** @type {Map<number, number>} */
    const holds = new Map(Array.from({ length: mapped }, (_, k)=>[k, 1 + k % 200]));
    for (let step = 0; step < 3000; step++)
    {
        const frame = random(400);
        if (!holds.has(frame))
        {
            let said = space.map(frame * F, F);
            for (let asks = 0; said === 'later' && asks < 1000; asks++)
            {
                space.settle();
                said = space.map(frame * F, F);
            }
            assert.equal(said, 'ok');
            assert.equal(s.reads(frame * F + 5), 0);
        }
        else if (random(6) === 0)
        {
            assert.equal(space.unmap(frame * F, F), true);
            holds.delete(frame);
            continue;
        }
        else
        {
            access(frame * F + 5);
            assert.equal(s.reads(frame * F + 5), holds.get(frame), `frame ${frame} at ${step}`);
        }
        access(frame * F + 5);
        const value = 1 + random(250);
        s.writes(frame * F + 5, value);
        holds.set(frame, value);
        assert.ok(run.pages.free() >= 0);
    }
    assert.ok(space.figures().pagesOut > 100 && space.figures().pagesIn > 100);
    assert.equal(space.audit().wrong, 0);
    for (const [frame, value] of holds)
    {
        access(frame * F + 5);
        assert.equal(s.reads(frame * F + 5), value);
        // The flag as the entry says it, on each page of the frame; its owner's bit as it was.
        const asks = (frameBits(s.table, frame) & FRAME_CHECK) !== 0;
        assert.equal((flags[flagsAt + frame * 16 + 15] & AWAY) !== 0, asks);
    }
    assert.equal(flags[flagsAt + 3 * 16] & 1, 1);
    assert.equal(space.trim(10_000), 0, 'for being idle nothing goes still');
    run.close();
});

test('a window whose readers read the table: every frame at its home, and trims, page-outs,'
    + ' deferral and a source\'s first access as in any space', async()=>{
    const s = await windowed({ hot: 16 * MIB, more: { table: true } });
    const { run, space } = s;
    assert.deepEqual(space.window, { at: 16 * MIB, bytes: 64 * MIB });
    assert.equal(space.map(0, 4 * F, { deferred: true }), 'ok');
    assert.equal(run.pages.heldByOthers(-1), 0, 'no page yet');
    assert.equal(space.fault(2), 'ok');
    assert.equal(frameAt(s.table, 2), 16 * MIB + 2 * F);
    assert.equal(space.trim(10_000), 1);
    const random = numbers();
    for (let step = 0; step < 2000; step++)
    {
        const frame = random(400);
        const said = isUnmapped(s.table, frame, s.nullFrame) ? space.map(frame * F, F)
            : space.fault(frame);
        assert.ok(['ok', 'later', 'real'].includes(said), said);
        space.settle();
        random(20) === 0 && space.unmap(random(400) * F, F);
        step % 100 === 0 && space.evictCold(3);
    }
    let resident = 0;
    for (let frame = 0; frame < 400; frame++)
    {
        if (!isUnmapped(s.table, frame, s.nullFrame) && (frameBits(s.table, frame) & 8) === 0)
        {
            resident++;
            assert.equal(frameAt(s.table, frame), 16 * MIB + frame * F);
        }
    }
    assert.ok(resident > 150 && space.figures().pagesOut > 100);
    assert.equal(space.becomeWhole(), false, 'not for these readers');
    assert.equal(space.audit().wrong, 0);
    run.close();
});

test('a window that starts away: a source\'s frames flagged until they are filled, whenever; whole'
    + ' once none is, by its host\'s word, and away again at the first want of RAM', async()=>{
    const s = await windowed({ hot: 16 * MIB, flagged: true, more: { starts: 'away' } });
    const flags = new Uint8Array(s.run.memory.buffer, s.options.flags.at, 2048 * 16);
    assert.equal(s.state(), 1);
    const source = { writable: ()=>false,
        fill: (/** @type {number} */ frame, /** @type {Uint8Array} */ bytes)=>{
            bytes.fill(frame);
            return true;
        } };
    assert.equal(s.space.source(8 * F, 3 * F, source), 'ok');
    assert.equal(s.space.map(0, 2 * F), 'ok');
    assert.deepEqual([0, 8, 10].map(frame=>flags[frame * 16 + 5] & AWAY), [0, AWAY, AWAY]);
    assert.equal(s.space.becomeWhole(), false);
    assert.equal(s.state(), 1);
    for (const frame of [8, 9, 10])
    {
        assert.equal(s.space.fault(frame), 'ok');
        assert.deepEqual([flags[frame * 16], s.reads(frame * F)], [0, frame]);
    }
    assert.equal(s.space.becomeWhole(), true);
    assert.equal(s.state(), 0);
    assert.equal(s.space.becomeWhole(), true);
    assert.equal(s.whole(), 5);
    assert.equal(s.space.source(20 * F, F, source), 'ok');
    assert.equal(s.reads(20 * F), 20, 'filled at once now');
    let next = 30;
    for (; s.state() === 0; next++)
    {
        assert.match(s.space.map(next * F, F), /^(ok|later)$/);
    }
    s.space.map(next * F, F);
    s.space.settle();
    assert.ok(s.space.figures().pagesOut + s.space.figures().trimmed > 0);
    await assert.rejects(windowed({ more: { starts: 'away' } }), /names its flags/);
    s.run.close();
});

test('for a reader of the table the memory grows to each home as it is taken, for plain accesses to'
    + ' the whole window at once', async()=>{
    const length = async(/** @type {object} */ more)=>{
        const s = await windowed({ more });
        const { run, space } = s;
        const opened = run.memory.buffer.byteLength;
        assert.equal(space.map(100 * F, F), 'ok');
        const mapped = run.memory.buffer.byteLength;
        run.close();
        return [opened >= 96 * MIB, mapped >= 96 * MIB, mapped >= 32 * MIB + 101 * F];
    };
    assert.deepEqual(await length({ table: true }), [false, false, true]);
    assert.deepEqual(await length({}), [true, true, true]);
});

test('in a run with no window a reader of the table has its frames at one constant as far as the'
    + ' RAM has the places, and anywhere past that', async()=>{
    const s = await windowed({ hot: 64 * MIB, window: 0, more: { table: true } });
    const { run, space, table } = s;
    assert.equal(space.window, null);
    const second = s.make(true, 256);
    const at = ()=>new Set(Array.from({ length: 2048 }, (_, frame)=>frame)
        .filter(frame=>!isUnmapped(table, frame, s.nullFrame))
        .map(frame=>frameAt(table, frame) - frame * F));
    // Far apart, in any order, with another space's and the run's own taken between.
    for (const frame of [500, 3, 40, 200, 41, 90, 7, 300])
    {
        assert.equal(space.map(frame * F, 4 * F), 'ok');
        assert.equal(second.space.map(frame % 200 * F, F), 'ok');
        run.place(F);
    }
    assert.equal(at().size, 1);
    space.unmap(40 * F, 4 * F);
    space.settle();
    assert.equal(space.map(40 * F, 4 * F), 'ok');
    assert.equal(at().size, 1, 'and mapped again');
    // More than its places: no page is kept from it, none refused.
    let mapped = 0;
    for (let frame = 1000; run.pages.free() > 0; frame++, mapped++)
    {
        assert.equal(space.map(frame * F, F), 'ok');
    }
    assert.ok(mapped > 500);
    assert.equal(space.audit().wrong, 0);
    run.close();
});

test('a window\'s views begin at it, the same ones for good, indexed by the guest address; none for'
    + ' a reader of the table', async()=>{
    const s = await windowed();
    const { space, run } = s;
    const views = /** @type {NonNullable<typeof space.windowViews>} */ (space.windowViews);
    assert.equal(space.map(3 * F, F), 'ok');
    views.i32[(3 * F + 8) / 4] = 0x3f800000;
    assert.equal(s.reads(3 * F + 11), 0x3f);
    assert.deepEqual([views.u8[3 * F + 11], views.f32[(3 * F + 8) / 4],
        views.view.getInt32(3 * F + 8, true)], [0x3f, 1, 0x3f800000]);
    for (const view of Object.values(views))
    {
        assert.deepEqual([view.byteOffset, view.byteLength], [space.window?.at, 64 * MIB]);
    }
    assert.equal(space.windowViews, views);
    run.close();
    const table = await windowed({ more: { table: true } });
    assert.equal(table.space.windowViews, null);
    table.run.close();
});

test('lends counted from a window past 2 GiB: read in place, stashed by a claim, copied and viewed'
    + ' by the guest address, a place below the window beside them; and no number made of a place',
async()=>{
    const s = await windowed({ hot: 2048 * MIB, count: 4096, window: 256 * MIB });
    const { run, space } = s;
    const window = /** @type {{ at: number, bytes: number }} */ (space.window);
    assert.equal(window.at, 2 ** 31);
    const pack = { slots: 64, stash: MIB };
    const lending = createLendingMemory({ memory: run.memory, at: run.place(lendingBytes(pack)),
        ...pack });
    const lender = openLender(lending, { window }, { identity: run.identity });
    const borrower = openBorrower(lending, { window }, { identity: run.identity });
    assert.equal(space.map(0, 8 * F), 'ok');
    const { u8 } = /** @type {NonNullable<typeof space.windowViews>} */ (space.windowViews);
    const low = run.place(F);
    const all = new Uint8Array(run.memory.buffer);
    /** @param {number} address */
    const check = address=>{
        u8.fill(7, address, address + 300);
        all.fill(9, low, low + 300);
        const below = low - window.at + 2 ** 32;
        for (const [lent, says] of [[address, 7], [below, 9]])
        {
            const target = new Uint8Array(300);
            const plain = lender.lend(lent, 300);
            borrower.borrow(plain, (view, offset, length)=>{
                assert.deepEqual([view[offset], view[offset + 299], length], [says, says, 300]);
                assert.equal(offset, says === 7 ? address : low);
            });
            assert.equal(borrower.copyInto(lender.lend(lent, 300), target), true);
            assert.ok(target.every(one=>one === says));
            const told = lender.lend(lent, 300);
            borrower.expect(told);
            assert.equal(borrower.viewOf(lent, 300)?.[299], says);
            borrower.finish();
            borrower.readInto(lent, 300, target.fill(0));
            assert.ok(target.every(one=>one === says));
            const stashed = lender.lend(lent, 300);
            lender.claim(lent, 300);
            (says === 7 ? u8 : all).fill(1, says === 7 ? address : low,
                (says === 7 ? address : low) + 300);
            assert.equal(borrower.copyInto(stashed, target), true);
            assert.ok(target.every(one=>one === says), 'as it was lent');
        }
    };
    check(2 * F + 100);
    for (const [address, length] of [[window.bytes - 8, 16], [window.bytes, 16],
        [2 ** 32 - 8, 16], [2 ** 32 - window.at - 8, 16]])
    {
        assert.throws(()=>lender.lend(address, length), /counted from a window/);
    }
    assert.throws(()=>openLender(lending, { window, base: 5 }, { identity: run.identity }),
        /one of them/);
    let k = 0;
    const use = ()=>{};
    /** @type {number[]} */
    const over = [];
    const made = await bytesPerCall(()=>{
        const address = (k++ & 7) * F;
        const lend = lender.lend(address, 4096);
        lender.outOver(address, 4096, over);
        borrower.borrow(lend, use);
        lender.claim(address, 4096);
        return undefined;
    }, { calls: 8000, empty: ()=>{
        k++;
        return undefined;
    } });
    assert.ok(made < 8, `${made} bytes a lend: ${allocatedWhere()}`);
    run.close();
});

test('with flags a page at a second address keeps the window: that address flagged away and read by'
    + ' the table, every other at its home; and flagged no more once it has its own', async()=>{
    const s = await windowed({ flagged: true });
    const { run, space, table } = s;
    const flags = new Uint8Array(run.memory.buffer, s.options.flags.at, 2048 * 16);
    /** The frames whose pages all say away; none says so in part. */
    const away = ()=>Array.from({ length: 2048 }, (_, frame)=>frame).filter(frame=>{
        const said = flags.subarray(frame * 16, frame * 16 + 16).filter(one=>one & AWAY).length;
        assert.ok(said === 0 || said === 16);
        return said === 16;
    });
    const home = (/** @type {number} */ frame)=>frameAt(table, frame) === 32 * MIB + frame * F;
    assert.equal(space.map(0, 12 * F), 'ok');
    s.writes(2 * F, 42);
    const first = /** @type {NonNullable<ReturnType<typeof space.share>>} */ (
        space.share(2 * F, 2 * F));
    const other = openQuiet({ memory: run.memory, at: s.quiet.at, slots: 8,
        identity: run.identity.identities.join() });
    const slot = other.join();
    other.enter(slot);
    assert.equal(space.share(6 * F, 2 * F, first), null, 'a reader is inside');
    assert.deepEqual([s.state(), away()], [1, []]);
    other.leave(slot);
    const second = /** @type {NonNullable<ReturnType<typeof space.share>>} */ (
        space.share(6 * F, 2 * F, first));
    assert.ok(second !== null);
    assert.deepEqual([s.state(), away()], [1, [6, 7]]);
    assert.equal(frameAt(table, 6), frameAt(table, 2));
    assert.ok([0, 1, 2, 3, 4, 5, 8, 11].every(home));
    assert.equal(space.fault(6), 'ok');
    assert.deepEqual(away(), [6, 7], 'there by the table alone');
    assert.equal(space.map(40 * F, 4 * F), 'ok');
    assert.ok([40, 41, 42, 43].every(home), 'the window goes on');
    assert.equal(space.becomeWhole(), false);
    // Its own again: a private copy, at its home.
    space.settle();
    assert.equal(second.makePrivate(), true);
    assert.ok(home(6) && home(7));
    assert.equal(s.reads(6 * F), 42);
    assert.deepEqual(away(), []);
    assert.equal(space.becomeWhole(), true);
    assert.equal(s.state(), 0);
    assert.equal(space.audit().wrong, 0);
    run.close();
});

test('a home another space holds still, a page shared with it: its frame mapped anew lies'
    + ' elsewhere, flagged, and those around it at theirs', async()=>{
    const s = await windowed({ flagged: true });
    const { run, space, table } = s;
    const flags = new Uint8Array(run.memory.buffer, s.options.flags.at, 2048 * 16);
    const child = s.make(false, 256);
    assert.equal(space.map(0, 8 * F), 'ok');
    s.writes(3 * F, 42);
    const mine = /** @type {NonNullable<ReturnType<typeof space.share>>} */ (
        space.share(3 * F, F));
    assert.equal(child.space.map(9 * F, F), 'ok');
    const theirs = child.space.share(9 * F, F, mine);
    assert.ok(theirs !== null);
    assert.deepEqual([s.state(), flags[3 * 16] & AWAY], [0, 0], 'the first address is at its home');
    assert.equal(mine.release(), true);
    space.unmap(2 * F, 3 * F);
    space.settle();
    let said = space.map(2 * F, 3 * F);
    for (let asks = 0; said === 'later' && asks < 100; asks++)
    {
        space.settle();
        said = space.map(2 * F, 3 * F);
    }
    assert.equal(said, 'ok');
    assert.equal(s.state(), 1);
    assert.deepEqual([2, 3, 4].map(frame=>flags[frame * 16] & AWAY), [0, AWAY, 0]);
    assert.ok(frameAt(table, 3) < 32 * MIB && frameAt(table, 4) === 32 * MIB + 4 * F);
    assert.equal(new Uint8Array(run.memory.buffer)[frameAt(table, 3)], 0, 'a page of its own');
    assert.equal(new Uint8Array(run.memory.buffer)[frameAt(child.table, 9)], 42);
    assert.equal(space.audit().wrong, 0);
    // Let go of by the other: the next map has the home.
    assert.equal(theirs.release(), true);
    space.unmap(3 * F, F);
    space.settle();
    assert.equal(space.map(3 * F, F), 'ok');
    assert.equal(frameAt(table, 3), 32 * MIB + 3 * F);
    assert.equal(flags[3 * 16] & AWAY, 0);
    run.close();
});

test('two thousand shares, releases, private copies, maps and unmaps in a window with flags: each'
    + ' frame reads its own bytes, by the constant where its flag is clear', async()=>{
    const s = await windowed({ hot: 16 * MIB, flagged: true, count: 256, window: 16 * MIB });
    const { run, space, table } = s;
    const memory = new Uint8Array(run.memory.buffer);
    const flagsAt = s.options.flags.at;
    const random = numbers();
    const FRAMES = 40;
    /** What a frame reads: a cell, one with every frame its page is shared by. @type {Map<number,
     *     { value: number }>} */
    const cells = new Map();
    /** @type {Map<number, NonNullable<ReturnType<typeof space.share>>>} */
    const views = new Map();
    let shared = 0;
    let anew = 0;
    for (let step = 0; step < 2000; step++)
    {
        const frame = random(FRAMES);
        const cell = cells.get(frame);
        const view = views.get(frame);
        const what = random(4);
        space.settle();
        if (cell === undefined)
        {
            if (space.map(frame * F, F) === 'ok')
            {
                cells.set(frame, { value: 0 });
            }
        }
        else if (view !== undefined && what === 0)
        {
            if (view.release())
            {
                // Its frame is backed still, zeroed at its first access.
                views.delete(frame);
                cells.delete(frame);
                space.unmap(frame * F, F);
            }
        }
        else if (view !== undefined && what === 1)
        {
            if (view.makePrivate())
            {
                views.delete(frame);
                cells.set(frame, { value: cell.value });
            }
        }
        else if (view === undefined && what === 0)
        {
            space.unmap(frame * F, F);
            cells.delete(frame);
        }
        else if (view === undefined && what === 1)
        {
            const mine = space.share(frame * F, F);
            mine !== null && views.set(frame, mine);
        }
        else if (view === undefined && what === 2 && views.size > 0)
        {
            const from = [...views.keys()][random(views.size)];
            const joined = space.share(frame * F, F, views.get(from));
            if (joined !== null)
            {
                views.set(frame, joined);
                cells.set(frame, /** @type {{ value: number }} */ (cells.get(from)));
                shared++;
            }
        }
        for (const [one, holds] of cells)
        {
            const flagged = (memory[flagsAt + one * 16 + 7] & AWAY) !== 0;
            flagged && assert.equal(space.fault(one), 'ok');
            const at = flagged ? frameAt(table, one) : 16 * MIB + one * F;
            assert.equal(memory[at + 9], holds.value, `frame ${one} at ${step}, ${flagged}`);
            assert.ok(!flagged || s.state() === 1);
            anew += flagged && !views.has(one) ? 1 : 0;
        }
        const written = cells.get(frame);
        if (written !== undefined)
        {
            written.value = 1 + random(250);
            memory[frameAt(table, frame) + 9] = written.value;
        }
    }
    assert.ok(shared > 100 && anew > 100, `${shared} shared, ${anew} alone and elsewhere`);
    assert.equal(space.audit().wrong, 0);
    run.close();
});

test('a source given late in a window: the word rises, a reader inside is waited for, and its'
    + ' frames are flagged and filled one by one; with no flags it is filled at once', async()=>{
    const s = await windowed({ hot: 16 * MIB, flagged: true, count: 1024 });
    const { run, space } = s;
    const flags = new Uint8Array(run.memory.buffer, s.options.flags.at, 1024 * 16);
    /** @type {number[]} */
    const filled = [];
    const source = { writable: ()=>false,
        fill: (/** @type {number} */ frame, /** @type {Uint8Array} */ bytes)=>{
            filled.push(frame);
            bytes.fill(frame & 255);
            return true;
        } };
    const own = s.quiet.join();
    s.quiet.enter(own);
    assert.equal(space.source(100 * F, 600 * F, source, { late: true }), 'later');
    assert.deepEqual([s.state(), s.whole()], [1, 0], 'nothing backed by a call that answers later');
    s.quiet.leave(own);
    // More than the RAM holds.
    assert.equal(space.source(100 * F, 600 * F, source, { late: true }), 'ok');
    assert.deepEqual(filled, []);
    assert.equal(flags[100 * 16] & flags[699 * 16 + 15] & AWAY, AWAY);
    for (let frame = 100; frame < 700; frame += 7)
    {
        let said = space.fault(frame);
        for (let asks = 0; said === 'later' && asks < 100; asks++)
        {
            space.settle();
            said = space.fault(frame);
        }
        assert.equal(said, 'ok');
        assert.deepEqual([flags[frame * 16] & AWAY, s.reads(frame * F + 9)], [0, frame & 255]);
    }
    assert.ok(new Set(filled).size === 86 && s.disk.size === 0);
    assert.equal(space.audit().wrong, 0);
    run.close();
    const bare = await windowed();
    filled.length = 0;
    assert.equal(bare.space.source(0, 3 * F, source, { late: true }), 'ok');
    assert.deepEqual([filled, bare.state()], [[0, 1, 2], 0]);
    bare.run.close();
});

test('a window that grows by steps: the memory and its top reach the first, twice as much as a'
    + ' frame past it is mapped or its host asks, no more than the frames with homes', async()=>{
    const s = await windowed({ flagged: true, more: { step: 8 * MIB, most: 48 * MIB } });
    const { run, space } = s;
    const length = ()=>new Uint8Array(run.memory.buffer).length / MIB - 32;
    const top = ()=>new Int32Array(run.memory.buffer)[space.windowTopAt / 4] * F / MIB;
    assert.deepEqual(space.window, { at: 32 * MIB, bytes: 48 * MIB });
    assert.deepEqual([top(), length()], [8, 8]);
    const views = space.windowViews;
    assert.equal(views?.u8.length, 8 * MIB);
    assert.equal(space.map(0, 128 * F), 'ok');
    assert.deepEqual([top(), length()], [8, 8]);
    assert.equal(space.windowViews, views);
    // An opening of another thread's reads the top there is.
    const again = openFrames({ pages: run.pages, space: space.place });
    assert.equal(space.map(127 * F, 3 * F), 'ok', 'over the edge');
    assert.deepEqual([top(), length()], [16, 16]);
    assert.equal(s.whole(), 130);
    assert.equal(space.windowViews?.u8.length, 16 * MIB);
    assert.equal(again.windowViews?.f64.length, 2 * MIB);
    assert.equal(space.raiseTop(10 * MIB), true);
    assert.equal(top(), 16, 'never less, nor more than asked for');
    assert.equal(again.raiseTop(17 * MIB), true);
    assert.deepEqual([top(), length()], [32, 32]);
    assert.equal(space.raiseTop(2 ** 31), true);
    assert.deepEqual([top(), length()], [48, 48]);
    // Past those with homes: in the RAM, whatever the window holds.
    assert.equal(space.map(48 * MIB, F), 'ok');
    assert.ok(frameAt(s.table, 768) < 32 * MIB);
    assert.equal(space.map(47 * MIB, 32 * F), 'ok');
    assert.equal(frameAt(s.table, 767), 32 * MIB + 767 * F);
    assert.ok(frameAt(s.table, 769) < 32 * MIB);
    assert.throws(()=>space.raiseTop(-1), RangeError);
    again.close();
    const plain = s.make(false, 64);
    assert.equal(plain.space.raiseTop(MIB), false);
    assert.equal(space.audit().wrong, 0);
    run.close();
});

test('lends counted from a window follow its top as it grows, on either side', async()=>{
    const s = await windowed({ more: { step: MIB } });
    const { run, space } = s;
    const window = /** @type {{ at: number, bytes: number }} */ (space.window);
    const pack = { slots: 64, stash: MIB };
    const lending = createLendingMemory({ memory: run.memory, at: run.place(lendingBytes(pack)),
        ...pack });
    const lender = openLender(lending, { window }, { identity: run.identity });
    const borrower = openBorrower(lending, { window }, { identity: run.identity });
    const target = new Uint8Array(200);
    for (const frame of [3, 40, 300, 1023])
    {
        assert.equal(space.map(frame * F, F), 'ok');
        space.windowViews?.u8.fill(frame & 255, frame * F, frame * F + 200);
        assert.equal(borrower.copyInto(lender.lend(frame * F, 200), target), true);
        assert.ok(target.every(one=>one === (frame & 255)));
        const kept = lender.lend(frame * F, 200);
        lender.claim(frame * F, 200);
        space.windowViews?.u8.fill(1, frame * F, frame * F + 200);
        assert.equal(borrower.copyInto(kept, target), true);
        assert.ok(target.every(one=>one === (frame & 255)));
    }
    run.close();
});
