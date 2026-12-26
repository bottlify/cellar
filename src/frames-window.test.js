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
import { replacing, test } from './test.fixture.js';
import { FRAME_BYTES, FRAME_CHECK, deltaOf, frameAt, frameBits, isUnmapped, mapFrame }
    from './frame-table.js';
import { serveWhileWaiting } from './bell.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';
import { memoryDisk } from './disk.fixture.js';
import { createMemory } from './memory.js';
import { framesBytes, openFrames } from './frames.js';
import { openKeeper } from './keeper.js';
import { openPages, pageArena } from './pages.js';
import { createReader } from './reader.js';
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
const windowed = async({ hot = 96 * MIB, window = 64 * MIB, count = 2048, asks = true,
    flagged = false, more = {} } = {})=>{
    const run = await createMemory({ memory: { hot, window, limit: 3 * hot }, threads: 8 });
    /** Pages of the RAM that are another's for good, `n` or all there are. @param {number} [n] */
    const others = (n = Infinity)=>{
        for (let one = n > 0 ? run.pages.take() : null; one !== null;
            one = --n > 0 ? run.pages.take() : null)
        {
            run.pages.placed(one.page);
        }
    };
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
    return { run, make, nullFrame, others, home: at, ...made,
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
            for (let frame = 0; frame < (made.space.window?.bytes ?? 0) / F; frame++)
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
    assert.deepEqual(space.window, { at: 12 * MIB, bytes: 64 * MIB });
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
    + ' owner\'s word or another\'s want',
async()=>{
    const s = await windowed({ hot: 16 * MIB, count: 192 });
    const { run, space } = s;
    let mapped = 0;
    for (; mapped < 41; mapped++)
    {
        assert.equal(space.map(mapped * F, F), 'ok');
        s.writes(mapped * F, 1 + mapped % 200);
    }
    // Others have the rest: below the homes, and past the program's.
    s.others();
    assert.equal(run.pages.free(), 0);
    assert.equal(space.trim(10_000), 0);
    assert.equal(space.evictCold(100), 0);
    assert.equal(space.evictNow(0, 190 * F), 0);
    assert.throws(()=>run.place(2 * MIB), /no room/);
    assert.equal(s.disk.size, 0);
    assert.equal(s.whole(), mapped);
    for (let k = 0; k < mapped; k++)
    {
        assert.equal(s.reads(k * F), 1 + k % 200);
    }
    // One freed is one to have, wherever.
    space.unmap(0, F);
    assert.equal(space.map(0, F), 'ok');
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
    assert.ok(frameAt(s.table, 17) !== s.home + 17 * F, 'by the table');
    s.run.close();
});

test('one space has the window: another asks and has none, and lies in the RAM; it has it once the'
    + ' first has ended', async()=>{
    const s = await windowed();
    const second = s.make(true, 256);
    assert.equal(second.space.window, null);
    assert.equal(second.space.map(0, 4 * F), 'ok');
    const lies = frameAt(second.table, 0);
    assert.ok(lies < s.home || lies >= s.home + 8 * MIB, 'beside the first homes');
    // An opening of the first by its place reads what it has.
    const again = openFrames({ pages: s.run.pages, space: s.space.place });
    assert.deepEqual(again.window, s.space.window);
    assert.equal(again.map(9 * F, F), 'ok');
    assert.equal(s.whole(), 1);
    again.close();
    assert.equal(s.space.map(0, 4 * F), 'ok');
    s.space.close({ end: true });
    const third = s.make(true, 4096);
    assert.deepEqual(third.space.window, { at: 12 * MIB, bytes: 64 * MIB });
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
    assert.ok(frameAt(s.table, 40) !== s.home + 40 * F);
    assert.equal(s.reads(2 * F), 42, 'those there stay');
    assert.ok(s.space.trim(10_000) > 0, 'and may go');
    s.run.close();
});

test('short of RAM a window\'s frames go, once its readers know: the word rises, those inside are'
    + ' waited for, and from then on a page away is flagged before it goes and until it is back',
async()=>{
    const s = await windowed({ hot: 16 * MIB, flagged: true, count: 192 });
    const { run, space } = s;
    run.pages.reach(run.pages.first + run.pages.count);
    const memory = new Uint8Array(run.memory.buffer);
    const flags = memory;
    const flagsAt = s.options.flags.at;
    /**
     * Where a program's access goes, as its code makes it once the word says 1: its home, or by
     * the table where the flag stays.
     *
     * @param {number} address
     */
    const access = address=>{
        for (let asks = 0; (flags[flagsAt + (address >>> 12)] & AWAY) !== 0; asks++)
        {
            const said = space.fault(Math.floor(address / F));
            const at = frameAt(s.table, Math.floor(address / F)) + address % F;
            if (said === 'ok' && at !== s.home + address)
            {
                strays++;
                return at;
            }
            assert.ok(said === 'ok' || said === 'later', said);
            assert.ok(asks < 1000, `${said} for ${address / F}, ${run.pages.free()} free`);
            space.settle();
        }
        assert.equal(frameAt(s.table, Math.floor(address / F)), s.home + address - address % F);
        return s.home + address;
    };
    let strays = 0;
    let mapped = 0;
    while (mapped < 90)
    {
        assert.equal(space.map(mapped * F, F), 'ok');
        s.writes(mapped * F + 5, 1 + mapped % 200);
        mapped++;
    }
    // Others have the rest, homes the program has not come to among it.
    s.others();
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
        const frame = random(170);
        if (!holds.has(frame))
        {
            let said = space.map(frame * F, F);
            for (let asks = 0; said === 'later' && asks < 1000; asks++)
            {
                space.settle();
                said = space.map(frame * F, F);
            }
            assert.equal(said, 'ok');
            assert.equal(memory[access(frame * F + 5)], 0);
        }
        else if (random(6) === 0)
        {
            assert.equal(space.unmap(frame * F, F), true);
            holds.delete(frame);
            continue;
        }
        else
        {
            assert.equal(memory[access(frame * F + 5)], holds.get(frame),
                `frame ${frame} at ${step}`);
        }
        const value = 1 + random(250);
        memory[access(frame * F + 5)] = value;
        holds.set(frame, value);
        assert.ok(run.pages.free() >= 0);
    }
    assert.ok(space.figures().pagesOut > 100 && space.figures().pagesIn > 100 && strays > 100);
    assert.equal(space.audit().wrong, 0);
    for (const [frame, value] of holds)
    {
        const at = access(frame * F + 5);
        assert.equal(memory[at], value);
        // The flag as the entry says it, on each page of the frame; its owner's bit as it was.
        const asks = (frameBits(s.table, frame) & FRAME_CHECK) !== 0
            || at !== s.home + frame * F + 5;
        assert.equal((flags[flagsAt + frame * 16 + 15] & AWAY) !== 0, asks);
    }
    assert.equal(flags[flagsAt + 3 * 16] & 1, 1);
    assert.equal(space.trim(10_000), 0, 'for being idle nothing goes still');
    run.close();
});

test('a window whose readers read the table: every frame at its home, and trims, page-outs,'
    + ' deferral and a source\'s first access as in any space', async()=>{
    const s = await windowed({ hot: 16 * MIB, count: 192, more: { table: true } });
    const { run, space } = s;
    assert.deepEqual(space.window, { at: 2 * MIB, bytes: 12 * MIB });
    assert.equal(space.map(0, 4 * F, { deferred: true }), 'ok');
    assert.equal(run.pages.heldByOthers(-1), 0, 'no page yet');
    assert.equal(space.fault(2), 'ok');
    assert.equal(frameAt(s.table, 2), s.home + 2 * F);
    assert.equal(space.trim(10_000), 1);
    const random = numbers();
    s.others(90);
    for (let step = 0; step < 2000; step++)
    {
        const frame = random(190);
        const said = isUnmapped(s.table, frame, s.nullFrame) ? space.map(frame * F, F)
            : space.fault(frame);
        assert.ok(['ok', 'later', 'real'].includes(said), said);
        space.settle();
        random(20) === 0 && space.unmap(random(190) * F, F);
        step % 100 === 0 && space.evictCold(3);
    }
    let resident = 0;
    let home = 0;
    for (let frame = 0; frame < 190; frame++)
    {
        if (!isUnmapped(s.table, frame, s.nullFrame) && (frameBits(s.table, frame) & 8) === 0)
        {
            resident++;
            home += frameAt(s.table, frame) === s.home + frame * F ? 1 : 0;
        }
    }
    // 27 to 41 over 80 runs, by what the clock lets go when; about one were any place as good.
    assert.ok(resident > 100 && home > 15 && space.figures().pagesOut > 100,
        `${home} of ${resident} at home`);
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
    s.others(s.run.pages.free() - 20);
    let next = 30;
    for (; s.state() === 0; next++)
    {
        assert.match(s.space.map(next * F, F), /^(ok|later)$/);
    }
    s.space.map(next * F, F);
    s.space.settle();
    await assert.rejects(windowed({ more: { starts: 'away' } }), /names its flags/);
    s.run.close();
});

test('the memory grows with the frames mapped and no further, and the window\'s top says how far;'
    + ' a top raised ahead keeps others out and grows nothing', async()=>{
    for (const more of [{}, { table: true }])
    {
        const s = await windowed({ more });
        const { run, space } = s;
        const length = ()=>new Uint8Array(run.memory.buffer).length;
        const top = ()=>new Int32Array(run.memory.buffer)[space.windowTopAt / 4];
        assert.equal(length(), s.home);
        assert.equal(space.raiseTop(20 * MIB), true);
        assert.equal(length(), s.home);
        assert.equal(space.map(100 * F, F), 'ok');
        assert.deepEqual([length(), top()], [s.home + 101 * F, 101]);
        assert.equal(space.windowViews?.u8.length, 'table' in more ? undefined : 101 * F);
        assert.equal(space.map(3 * F, F), 'ok');
        assert.equal(top(), 101, 'never less');
        // One that grew the memory for itself is seen at the next map past the top.
        while (length() < s.home + 200 * F)
        {
            const one = run.pages.take();
            assert.ok(one !== null && (one.page * F < s.home || one.page * F >= s.home + 20 * MIB));
        }
        assert.equal(space.map(110 * F, F), 'ok');
        assert.ok(top() >= 200);
        run.close();
    }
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

test('a space without a window beside a program\'s homes keeps one delta a stretch of its'
    + ' addresses, across other takes and backward faults', async()=>{
    const s = await windowed({ hot: 512 * MIB, window: 256 * MIB });
    const { space, table } = s.make(false, 2048);
    assert.equal(space.map(0, 64 * F), 'ok');
    const delta = deltaOf(table[0]);
    assert.equal(s.space.map(0, 8 * F), 'ok');
    s.run.pages.placed(s.run.pages.take()?.page ?? 0);
    assert.equal(space.map(64 * F, 32 * F), 'ok');
    assert.equal(deltaOf(table[64]), delta);
    space.unmap(16 * F, 12 * F);
    space.settle();
    assert.equal(space.map(22 * F, 6 * F), 'ok');
    assert.equal(deltaOf(table[22]), delta);
    assert.equal(space.map(700 * F, 8 * F), 'ok');
    s.run.pages.placed(s.run.pages.take()?.page ?? 0);
    assert.equal(space.map(708 * F, 8 * F), 'ok');
    assert.equal(deltaOf(table[700]), deltaOf(table[708]));
    s.run.close();
});

test('a window\'s views begin at it, the same ones for good, indexed by the guest address; none for'
    + ' a reader of the table', async()=>{
    const s = await windowed();
    const { space, run } = s;
    assert.equal(space.windowViews?.u8.length, 0, 'nothing mapped');
    assert.equal(space.map(3 * F, F), 'ok');
    const views = /** @type {NonNullable<typeof space.windowViews>} */ (space.windowViews);
    views.i32[(3 * F + 8) / 4] = 0x3f800000;
    assert.equal(s.reads(3 * F + 11), 0x3f);
    assert.deepEqual([views.u8[3 * F + 11], views.f32[(3 * F + 8) / 4],
        views.view.getInt32(3 * F + 8, true)], [0x3f, 1, 0x3f800000]);
    for (const view of Object.values(views))
    {
        assert.equal(view.byteOffset, space.window?.at);
        // The home and what the memory grew by past it, a step at the most.
        assert.ok(view.byteLength >= 4 * F && view.byteLength <= 68 * F, `${view.byteLength}`);
    }
    assert.equal(space.windowViews, views);
    run.close();
    const table = await windowed({ more: { table: true } });
    assert.equal(table.space.windowViews, null);
    table.run.close();
});

test('lends counted from a window: read in place, stashed by a claim, copied and viewed'
    + ' by the guest address, a place below the window beside them; and no number made of a place',
async()=>{
    const s = await windowed({ hot: 2048 * MIB, count: 4096, window: 256 * MIB });
    const { run, space } = s;
    const window = /** @type {{ at: number, bytes: number }} */ (space.window);
    assert.equal(window.at, 128 * MIB);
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
    const home = (/** @type {number} */ frame)=>frameAt(table, frame) === s.home + frame * F;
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
    assert.ok(frameAt(table, 3) !== s.home + 3 * F && frameAt(table, 4) === s.home + 4 * F);
    assert.equal(new Uint8Array(run.memory.buffer)[frameAt(table, 3)], 0, 'a page of its own');
    assert.equal(new Uint8Array(run.memory.buffer)[frameAt(child.table, 9)], 42);
    assert.equal(space.audit().wrong, 0);
    // Let go of by the other: the next map has the home.
    assert.equal(theirs.release(), true);
    space.unmap(3 * F, F);
    space.settle();
    assert.equal(space.map(3 * F, F), 'ok');
    assert.equal(frameAt(table, 3), s.home + 3 * F);
    assert.equal(flags[3 * 16] & AWAY, 0);
    run.close();
});

test('two thousand shares, releases, private copies, maps and unmaps in a window with flags: each'
    + ' frame reads its own bytes, by the constant where its flag is clear', async()=>{
    const s = await windowed({ hot: 16 * MIB, flagged: true, count: 192 });
    const { run, space, table } = s;
    run.pages.reach(run.pages.first + run.pages.count);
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
            const at = flagged ? frameAt(table, one) : s.home + one * F;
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
    const s = await windowed({ hot: 64 * MIB, flagged: true, count: 760 });
    const { run, space } = s;
    const flags = new Uint8Array(run.memory.buffer, s.options.flags.at, 760 * 16);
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

test('most: the frames past it have no home, and lie anywhere by the table', async()=>{
    const s = await windowed({ flagged: true, more: { most: 48 * MIB } });
    const { run, space } = s;
    assert.deepEqual(space.window, { at: 12 * MIB, bytes: 48 * MIB });
    assert.equal(space.map(47 * MIB, 32 * F), 'ok');
    assert.equal(frameAt(s.table, 767), s.home + 767 * F);
    const top = new Int32Array(run.memory.buffer)[space.windowTopAt / 4];
    assert.ok(top === 768, 'the last with a home');
    assert.equal(s.state(), 0);
    assert.throws(()=>space.raiseTop(-1), RangeError);
    assert.equal(space.raiseTop(2 ** 31), true);
    const plain = s.make(false, 64);
    assert.equal(plain.space.raiseTop(MIB), false);
    assert.equal(space.audit().wrong, 0);
    run.close();
});

test('lends counted from a window follow its top as it grows, on either side', async()=>{
    const s = await windowed();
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

test('frames moved out of a run\'s way lie away from their homes, their readers told, and are home'
    + ' again once the run is given back', async()=>{
    const s = await windowed({ flagged: true });
    const { run, space, table } = s;
    const flags = new Uint8Array(run.memory.buffer, s.options.flags.at, 2048 * 16);
    const homes = 64 * MIB / F;
    assert.equal(space.map(0, homes * F), 'ok');
    s.others();
    for (let frame = 0; frame < homes; frame++)
    {
        frame % 3 === 0 ? space.unmap(frame * F, F) : s.writes(frame * F + 9, 1 + frame % 250);
    }
    space.settle();
    const unserve = serveWhileWaiting(()=>space.settle());
    const at = run.place(200 * F);
    new Uint8Array(run.memory.buffer, at, 200 * F).fill(0xee);
    const { movedAside } = /** @type {any} */ (space.figures());
    const awayNow = ()=>Array.from({ length: homes }, (_, frame)=>frame).filter(frame=>
        frame % 3 !== 0 && frameAt(table, frame) !== s.home + frame * F);
    const away = awayNow();
    assert.ok(movedAside > 100 && away.length === movedAside, `${away.length} of ${movedAside}`);
    assert.equal(s.state(), 1);
    assert.ok(away.every(frame=>(flags[frame * 16] & AWAY) !== 0));
    const holds = ()=>Array.from({ length: homes }, (_, frame)=>frame % 3 === 0
        || new Uint8Array(run.memory.buffer)[frameAt(table, frame) + 9] === 1 + frame % 250);
    assert.ok(holds().every(Boolean));
    // While the run stands on their homes they stay away.
    for (let turn = 0; turn < 10; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
        space.settle();
    }
    assert.ok(awayNow().length >= 100);
    run.give(at);
    for (let turn = 0; turn < 1000 && awayNow().length > 0; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
        space.settle();
    }
    assert.deepEqual(awayNow(), []);
    assert.ok(away.every(frame=>(flags[frame * 16] & AWAY) === 0));
    assert.ok(holds().every(Boolean));
    unserve();
    run.close();
});

test('a home the cache has a body on: the body moves, and the frame is at home as the map answers;'
    + ' one being read keeps it, and the frame goes home once it is read', async()=>{
    const s = await windowed({ hot: 48 * MIB, flagged: true });
    const { run, space, table } = s;
    const flags = new Uint8Array(run.memory.buffer, s.options.flags.at, 2048 * 16);
    const keeper = await run.openKeeper({ segmentBytes: MIB, disk: null });
    const reader = run.reader({ ...keeper.calls });
    let count = 0;
    /** The body that lies on frame `frame`'s home, -1 for none. @param {number} frame */
    const over = frame=>{
        for (let n = 0; n < count; n++)
        {
            const found = reader.with(`b/${n}`, (/** @type {Uint8Array} */ b)=>
                b.byteOffset < s.home + (frame + 1) * F
                    && b.byteOffset + b.length > s.home + frame * F);
            if (found)
            {
                return n;
            }
        }
        return -1;
    };
    // Bodies fill all but a few pages, the homes past the program's part and then within it.
    while (run.pages.free() > 40)
    {
        reader.put(`b/${count}`, bodyOf(40_000 + 9 * count, count));
        count++;
    }
    const frames = Array.from({ length: 500 }, (_, k)=>k).filter(frame=>over(frame) >= 0);
    assert.ok(frames.length > 100);
    const first = frames[0];
    assert.equal(space.map(first * F, F), 'ok');
    assert.equal(frameAt(table, first), s.home + first * F);
    assert.equal(s.state(), 0);
    assert.ok(space.figures().homeWaits >= 1 && keeper.figures().moved >= 1);
    const next = frames.find(frame=>frame > first + 2 && over(frame) >= 0) ?? -1;
    const n = over(next);
    reader.with(`b/${n}`, (/** @type {Uint8Array} */ b)=>{
        let said = space.map(next * F, F);
        for (let asks = 0; said === 'later' && asks < 50; asks++)
        {
            space.settle();
            said = space.map(next * F, F);
        }
        assert.equal(said, 'ok');
        assert.deepEqual(b.slice(), bodyOf(b.length, n));
    });
    assert.deepEqual([s.state(), flags[next * 16] & AWAY], [1, AWAY]);
    const all = new Uint8Array(run.memory.buffer);
    all[frameAt(table, next) + 9] = 77;
    for (let asks = 0; asks < 200 && frameAt(table, next) !== s.home + next * F; asks++)
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
        space.settle();
    }
    assert.deepEqual([frameAt(table, next), flags[next * 16] & AWAY], [s.home + next * F, 0]);
    assert.equal(s.reads(next * F + 9), 77);
    assert.equal(space.figures().wentHome, 1);
    assert.equal(space.becomeWhole(), true);
    assert.deepEqual(reader.with(`b/${n}`, (/** @type {Uint8Array} */ b)=>b.slice()),
        bodyOf(40_000 + 9 * n, n));
    assert.equal(space.audit().wrong, 0);
    await keeper.close();
    run.close();
});

test('a cache filled before the program is there, and the run\'s own ranges: the first homes are'
    + ' free as it starts, and its maps wait for none', async()=>{
    const run = await createMemory({ memory: { hot: 512 * MIB, window: 2 ** 31 }, threads: 8 });
    const keeper = await run.openKeeper({ disk: null });
    const reader = run.reader({ ...keeper.calls });
    for (let n = 0; n < 90; n++)
    {
        assert.equal(reader.put(`b/${n}`, new Uint8Array(MIB)), true);
        n % 9 === 0 && run.place(2 * MIB);
    }
    // A host's tables for a process, one long range: below the homes all the same.
    assert.ok(run.place(40 * MIB) < 64 * MIB);
    const count = 8192;
    const nullFrame = run.place(F);
    const table = new Uint32Array(run.memory.buffer, run.place(count * 4), count);
    for (let frame = 0; frame < count; frame++)
    {
        mapFrame(table, nullFrame, frame, -1);
    }
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
        slots: 8, identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
        at: run.place(framesBytes({ count, pageCount: run.pages.count })), window: true });
    for (let frame = 0; frame < 752; frame += 16)
    {
        assert.equal(space.map(frame * F, 16 * F), 'ok');
    }
    assert.equal(new Int32Array(run.memory.buffer)[space.windowStateAt / 4], 0);
    assert.equal(space.figures().homeWaits, 0);
    await keeper.close();
    run.close();
});

test('a map of many frames that waits for a reader of a home is no run asked of the spaces: none is'
    + ' chosen over the homes it waits for', async()=>{
    const s = await windowed({ flagged: true });
    const { run, space } = s;
    assert.equal(space.map(0, F), 'ok');
    // A page of the run's own on a home: its frame lies elsewhere, once the readers know.
    const held = run.pages.takeHome(run.pages.homesAt + 20);
    assert.ok(held !== null);
    run.pages.placed(held.page);
    const other = openQuiet({ memory: run.memory, at: s.quiet.at, slots: 8,
        identity: run.identity.identities.join() });
    const slot = other.join();
    other.enter(slot);
    let asks = 0;
    const started = performance.now();
    const said = run.pages.withRoom(16, ()=>{
        asks === 3 && other.leave(slot);
        asks++;
        space.settle();
        const answer = space.map(16 * F, 16 * F);
        assert.equal(run.pages.run(), null, 'no run asked');
        return answer === 'later' ? null : answer;
    }, ()=>'no pages');
    assert.equal(said, 'ok');
    assert.ok(performance.now() - started < 900);
    assert.equal(s.state(), 1);
    run.close();
});

test('a frame one thread laid astray goes home by another\'s settle, once its home is free',
    async()=>{
        const s = await windowed({ flagged: true });
        const { run, space, table } = s;
        const held = run.pages.takeHome(run.pages.homesAt + 5);
        assert.ok(held !== null);
        run.pages.placed(held.page);
        const again = openFrames({ pages: run.pages, space: space.place });
        assert.equal(space.map(4 * F, 3 * F), 'ok');
        assert.notEqual(frameAt(table, 5), s.home + 5 * F);
        new Uint8Array(run.memory.buffer)[frameAt(table, 5) + 3] = 9;
        run.pages.give(held.page);
        for (let asks = 0; asks < 100 && frameAt(table, 5) !== s.home + 5 * F; asks++)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
            again.settle();
        }
        assert.equal(frameAt(table, 5), s.home + 5 * F);
        assert.equal(s.reads(5 * F + 3), 9);
        assert.equal(again.becomeWhole(), true);
        assert.equal(space.audit().wrong, 0);
        again.close();
        run.close();
    });

test('what a run holds for good, lends and keeps in its cache lies in no home of a program that'
    + ' grows to half the RAM: no map waits, no body moves as it comes', async()=>{
    const s = await windowed({ hot: 512 * MIB, window: 2 ** 31, count: 6144, flagged: true });
    const { run, space } = s;
    const keeper = await run.openKeeper({ disk: null });
    const reader = run.reader({ ...keeper.calls });
    run.place(85 * MIB);
    for (let n = 0; n < 12; n++)
    {
        assert.ok(reader.hold(`held/${n}`, n % 2 === 0 ? 2 * MIB : 200_000));
        n % 3 === 0 && run.place(MIB);
    }
    let put = 0;
    /** @type {number[]} */
    const lends = [];
    for (let frame = 0; frame < 4096; frame += 32)
    {
        reader.put(`b/${put++}`, new Uint8Array(300_000));
        reader.put(`b/${put++}`, new Uint8Array(20_000));
        lends.push(/** @type {{ hold: number }} */ (reader.lend(`b/${put - 1}`)).hold);
        // Read some turns on, as a page's upload is.
        lends.length > 6 && reader.unlend(/** @type {number} */ (lends.shift()));
        const { moved } = keeper.figures();
        assert.equal(space.map(frame * F, 32 * F), 'ok', `frame ${frame}`);
        assert.equal(keeper.figures().moved, moved, `none moved as frame ${frame} came`);
        // The homes ahead are emptied by the keeper's own looks.
        keeper.sweep();
    }
    const { away, homeWaits } = space.figures();
    assert.deepEqual(away, { frames: 0, cache: 0, placed: 0, taken: 0, free: 0, names: {} });
    assert.deepEqual([homeWaits, s.state()], [0, 0]);
    run.close();
});

test('a home another keeps, placed or never said what for, refuses no map: its frame lies elsewhere'
    + ' at once, the figures say by whom, and goes home as it comes free', async()=>{
    const s = await windowed({ flagged: true });
    const { run, space } = s;
    const placed = run.pages.takeHome(run.pages.homesAt + 3);
    assert.ok(placed !== null);
    run.pages.placed(placed.page, 1, run.pages.named('ring'));
    // By another thread's opening of the account, which never says what it took it for.
    const other = openPages({ memory: run.memory, at: run.pages.at, first: run.pages.first,
        count: run.pages.count, spaces: run.pages.spaces, room: run.pages.room,
        identity: run.identities.join(),
        homes: { at: run.pages.homesAt, count: run.pages.homes } });
    const kept = other.takeAt(run.pages.homesAt + 9, 1);
    assert.ok(kept !== null);
    const started = performance.now();
    for (let turn = 0; turn < 20 && space.map(0, 16 * F) !== 'ok'; turn++)
    {
        space.settle();
    }
    assert.ok(performance.now() - started < 500);
    const { away } = space.figures();
    assert.deepEqual(away, { frames: 0, cache: 0, placed: 1, taken: 1, free: 0,
        names: { ring: 1 } });
    run.pages.give(placed.page);
    other.give(kept.page);
    for (let turn = 0; turn < 100 && !space.becomeWhole(); turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
        space.settle();
    }
    assert.equal(s.whole(), 16);
    run.close();
});

test('what never moves goes below the homes of a program that is on, the cache\'s bodies leaving'
    + ' for it', async()=>{
    const s = await windowed({ hot: 512 * MIB, window: 2 ** 31, count: 6144, flagged: true });
    const { run, space } = s;
    const keeper = await run.openKeeper({ disk: null });
    const reader = run.reader({ ...keeper.calls });
    for (let n = 0; n < 150; n++)
    {
        assert.ok(reader.put(`b/${n}`, new Uint8Array(MIB)));
    }
    assert.equal(space.map(0, 64 * F), 'ok');
    assert.ok(run.place(50 * MIB) < 64 * MIB, 'a host\'s tables');
    assert.ok(keeper.figures().moved > 0);
    assert.equal(reader.look('b/149'), 'hot');
    assert.equal(s.whole(), 64);
    run.close();
});

test('what never moves and has no room below the homes lies on the last of them: a program is at'
    + ' home up to it, and what is kept from home past it is said by the name that holds it',
async()=>{
    const s = await windowed({ hot: 512 * MIB, window: 2 ** 31, count: 8192, flagged: true });
    const { run, space } = s;
    const { homes, homesAt } = run.pages;
    for (let left = homesAt * F + 8 * MIB; left > 0; left -= 8 * MIB)
    {
        run.place(8 * MIB, { name: 'tables' });
    }
    let last = 0;
    while (last < homes && run.pages.holderOf(homesAt + last).by === 'free')
    {
        last++;
    }
    assert.ok(last < homes && last >= homes - 400, `the lowest on the home of frame ${last}`);
    // The words of the space's own frames lie next below as it maps them.
    const end = last - last % 16 - 32;
    for (let frame = 0; frame < end; frame += 16)
    {
        assert.equal(space.map(frame * F, 16 * F), 'ok');
    }
    assert.equal(s.whole(), end);
    assert.deepEqual(space.figures().away?.names, {});
    const held = Array.from({ length: homes - last }, (_, k)=>last + k)
        .find(frame=>run.pages.holderOf(homesAt + frame).name === 'tables');
    assert.equal(space.map(Number(held) * F, F), 'ok');
    assert.deepEqual(space.figures().away?.names, { tables: 1 });
    run.close();
});

test('a place that does not wait has no body leave for it: it lies past the program', async()=>{
    const s = await windowed({ hot: 512 * MIB, window: 2 ** 31, count: 6144, flagged: true });
    const { run, space } = s;
    const keeper = await run.openKeeper({ disk: null });
    const reader = run.reader({ ...keeper.calls });
    for (let n = 0; n < 150; n++)
    {
        assert.ok(reader.put(`b/${n}`, new Uint8Array(MIB)));
    }
    assert.equal(space.map(0, 64 * F), 'ok');
    const at = run.place(60 * MIB, { wait: false });
    assert.equal(keeper.figures().moved, 0, 'no wait for the keeper');
    assert.ok(at / F >= run.pages.homesEnd(), 'past what the program has of the homes');
    run.give(at);
    run.close();
});

test('a wait for one page of a frame\'s own, which no page that comes free is, ends though frames'
    + ' come back and go out all the while', async()=>{
    const { run, space } = await windowed({ hot: 32 * MIB, window: 16 * MIB, count: 1024,
        flagged: true });
    let frames = 0;
    while (run.pages.free() > 0 && frames < 1024)
    {
        assert.equal(space.map(frames++ * F, F), 'ok');
    }
    let asks = 0;
    const began = performance.now();
    assert.throws(()=>run.pages.withRoom(1, ()=>{
        assert.ok(performance.now() - began < 20_000, `no refusal in ${asks} asks`);
        // What it gets is not the page it wants.
        const got = run.pages.take();
        got !== null && run.pages.give(got.page);
        if (++asks % 3 === 0)
        {
            for (let frame = 0; frame < frames && run.pages.free() > 0; frame++)
            {
                space.fault(frame);
            }
        }
        return null;
    }, ()=>'no page'), /no page; 1 page asked/);
    const took = performance.now() - began;
    assert.ok(took < 8000, `${Math.round(took)} ms, ${asks} asks`);
});

test('a home that is free and kept for another\'s run is a busy one: a fault, a pin of many, a map'
    + ' and a fill are answered in a moment, and every frame is whole after', async()=>{
    for (const table of [false, true])
    {
        for (const what of /** @type {const} */ (['fault', 'pin', 'map', 'fill']))
        {
            const s = await windowed({ flagged: true });
            const { run, space, home, writes } = s;
            assert.equal(space.map(0, 64 * F), 'ok');
            if (table)
            {
                // Its readers go by the table already: a frame may lie away from its home at once.
                const one = space.share(40 * F, 2 * F);
                space.share(44 * F, 2 * F,
                    /** @type {NonNullable<typeof one>} */ (one));
            }
            for (let frame = 0; frame < 32; frame++)
            {
                writes(frame * F + 7, frame + 1);
            }
            what === 'map' && space.unmap(0, 32 * F);
            what === 'fill' && space.unmap(0, 32 * F) && space.source(0, 32 * F, {
                writable: ()=>true, fill: (_, bytes)=>{
                    bytes.fill(9);
                    return true;
                } });
            (what === 'fault' || what === 'pin') && run.pages.withRoom(1, ()=>{
                // The window is given up for the frames to go.
                space.evictNow(0, 32 * F);
                space.settle();
                return space.figures().onDisk > 0 ? { page: 0 } : null;
            }, ()=>'none out');
            space.settle();
            const ask = run.pages.askRun(16);
            assert.ok(ask !== 0);
            run.pages.chooseRun(ask, home / F);
            const act = { fault: ()=>space.fault(0), pin: ()=>space.pin(0, 4 * F),
                map: ()=>space.map(0, 4 * F), fill: ()=>space.fault(1) }[what];
            const began = performance.now();
            const answer = act();
            assert.ok(performance.now() - began < 1000, `${what}, ${table}: ${answer}`);
            assert.ok(answer === 'ok' || answer === 'later', `${what}, ${table}: ${answer}`);
            answer === 'ok' && what === 'pin' && space.release(0, 4 * F);
            run.pages.dropRun();
            for (let turn = 0; turn < 50 && act() !== 'ok'; turn++)
            {
                space.settle();
                await new Promise(resolve=>setTimeout(resolve, 1));
            }
            assert.equal(space.audit().wrong, 0, `${what}, ${table}`);
            assert.equal(space.figures().restoring, 0, `${what}, ${table}`);
            what !== 'map' && assert.equal(new Uint8Array(run.memory.buffer)[frameAt(s.table,
                what === 'fill' ? 1 : 0) + 7],
            what === 'fill' ? 9 : 1, `${what}, ${table}`);
            run.close();
        }
    }
});

test('room that is said to be there and never had ends a fault and a map in `later`, not round and'
    + ' round; and what throws on the way leaves the frame where it was', async()=>{
    const { run, space } = await windowed({ flagged: true, asks: false });
    assert.equal(space.map(0, 8 * F), 'ok');
    assert.equal(space.evictNow(0, F), 1);
    space.settle();
    /** @param {() => unknown} act */
    const hadByOthers = act=>/** @type {const} */ (['takeGiven', 'takeAt', 'takeRun', 'takeInWord',
        'take']).reduce((/** @type {() => unknown} */ within, name)=>()=>replacing(run.pages, name,
        ()=>null, within), act)();
    assert.ok(run.pages.free() > 100);
    assert.equal(hadByOthers(()=>space.fault(0)), 'later');
    assert.equal(hadByOthers(()=>space.map(16 * F, 2 * F)), 'later');
    assert.equal(space.figures().restoring, 0);
    // Room made throws, with no page had: as a hook of the wait may.
    assert.throws(()=>hadByOthers(()=>replacing(run.pages, 'free', ()=>{
        throw new Error('thrown');
    }, ()=>space.fault(0))), /thrown/);
    assert.equal(space.figures().restoring, 0);
    assert.equal(space.fault(0), 'ok');
    assert.equal(space.map(16 * F, 2 * F), 'ok');
    assert.equal(space.audit().wrong, 0);
    run.close();
});

test('a roll-back that throws midway is made whole by the next call: no frame is left being read,'
    + ' no page lost', async()=>{
    for (const at of /** @type {const} */ (['give', 'takerOf']))
    {
        const { run, space } = await windowed({ flagged: true, asks: false });
        assert.equal(space.map(0, 8 * F), 'ok');
        assert.equal(space.evictNow(0, 4 * F), 4);
        space.settle();
        const free = run.pages.free();
        const { take } = run.pages;
        let takes = 0;
        let thrown = 0;
        const broken = ()=>{
            if (thrown++ === 0)
            {
                throw new RangeError('out of stack');
            }
            return assert.fail('once');
        };
        // One page of four is had, and giving it back throws.
        /** @param {() => unknown} act */
        const short = act=>/** @type {const} */ (['takeGiven', 'takeAt', 'takeRun', 'takeInWord'])
            .reduce((/** @type {() => unknown} */ within, name)=>()=>replacing(run.pages, name,
                ()=>null, within), act)();
        assert.throws(()=>short(()=>replacing(run.pages, 'take',
            (/** @type {any} */ into)=>(takes++ === 0 ? take(into) : null), ()=>replacing(run.pages, at, broken,
                ()=>space.pin(0, 4 * F)))), /out of stack/);
        assert.equal(thrown, 1);
        space.settle();
        assert.equal(space.figures().restoring, 0, at);
        assert.equal(run.pages.free(), free, at);
        assert.equal(space.pin(0, 4 * F), 'ok');
        space.release(0, 4 * F);
        assert.equal(space.audit().wrong, 0);
        run.close();
    }
});

test('a file\'s frames whose homes are kept for another\'s run are filled elsewhere: the'
    + ' cache\'s body named or not, a space with homes is lent none of its pages', async()=>{
    for (const named of [true, false])
    {
        const s = await windowed({ flagged: true });
        const { run, home } = s;
        const keeper = await run.openKeeper({ segmentBytes: MIB, disk: null });
        const cache = run.reader({ ...keeper.calls });
        const file = new Uint8Array(4 * F);
        file.forEach((_, at)=>{
            file[at] = 1 + (at >>> 16);
        });
        assert.equal(cache.put('file', file), true);
        const space = openFrames({ ...s.options, cache });
        assert.equal(space.source(0, 4 * F, { writable: ()=>false, fill: (frame, bytes)=>{
            bytes.set(file.subarray(frame * F, (frame + 1) * F));
            return true;
        }, ...named ? { body: (/** @type {number} */ frame)=>({ name: 'file', offset: frame * F }) }
            : {} }), 'ok');
        const ask = run.pages.askRun(16);
        assert.ok(ask !== 0);
        run.pages.chooseRun(ask, home / F);
        const began = performance.now();
        assert.equal(space.pin(0, 4 * F), 'ok');
        assert.ok(performance.now() - began < 1000, `${named}`);
        assert.equal(space.figures().lentNow, 0);
        const bytes = new Uint8Array(run.memory.buffer);
        for (let frame = 0; frame < 4; frame++)
        {
            assert.equal(bytes[frameAt(s.table, frame) + 9], frame + 1, `frame ${frame}, ${named}`);
        }
        space.release(0, 4 * F);
        run.pages.dropRun();
        assert.equal(space.audit().wrong, 0);
        run.close();
    }
});

test('a frame astray goes home though a run is asked of the spaces, but not into that run',
    async()=>{
        const s = await windowed({ flagged: true });
        const { run, space, home } = s;
        const page = home / F;
        const held = [3, 40].map(frame=>run.pages.takeHome(page + frame));
        held.forEach(one=>run.pages.placed(/** @type {{ page: number }} */ (one).page));
        for (let turn = 0; turn < 50 && space.map(0, 64 * F) !== 'ok'; turn++)
        {
            space.settle();
        }
        assert.equal(space.figures().away?.placed, 2);
        // One that nobody waits for stands a while: chosen over the home of the second.
        const ask = run.pages.askRun(16);
        assert.ok(ask !== 0);
        run.pages.chooseRun(ask, page + 32);
        held.forEach(one=>run.pages.give(/** @type {{ page: number }} */ (one).page));
        const settled = async()=>{
            for (const until = performance.now() + 300; performance.now() < until;)
            {
                space.settle();
                await new Promise(resolve=>setTimeout(resolve, 2));
            }
        };
        await settled();
        assert.ok(run.pages.runAsks(ask), 'the run stands yet');
        assert.equal(frameAt(s.table, 3), home + 3 * F);
        assert.notEqual(frameAt(s.table, 40), home + 40 * F);
        run.pages.dropRun();
        await settled();
        assert.equal(frameAt(s.table, 40), home + 40 * F);
        assert.equal(space.audit().wrong, 0);
        run.close();
    });

test('a run made in a full RAM lies on the homes of no frame the program has, where others\' frames'
    + ' can leave instead', async()=>{
    const s = await windowed({ hot: 64 * MIB, window: 2 ** 31, count: 4096, flagged: true });
    const { run, space, make } = s;
    assert.equal(space.map(0, 400 * F), 'ok');
    const other = make(false, 1024);
    // Below the homes there is no more room for what never moves.
    let table = run.place(4 * F);
    while (table / F < run.pages.homesAt)
    {
        table = run.place(4 * F);
    }
    run.give(table);
    let frames = 0;
    while (run.pages.free() > 0)
    {
        assert.equal(other.space.map(frames++ * F, F), 'ok');
    }
    assert.ok(frames > 100, `${frames} of another program's`);
    const unserve = serveWhileWaiting(()=>{
        space.settle();
        other.space.settle();
    });
    const at = run.place(64 * F);
    const first = at / F - run.pages.homesAt;
    assert.ok(first < -63 || first >= 400, `on the homes of frames ${first} and on`);
    for (let turn = 0; turn < 100; turn++)
    {
        space.settle();
        await new Promise(resolve=>setTimeout(resolve, 3));
    }
    assert.equal(space.figures().away?.placed, 0);
    assert.equal(space.audit().wrong + other.space.audit().wrong, 0);
    unserve();
    run.close();
});

test('a page of a space\'s frame words says so by its name', async()=>{
    const { run, space } = await windowed({});
    assert.equal(space.map(0, F), 'ok');
    const { pages } = run;
    const names = Array.from({ length: pages.count }, (_, k)=>pages.holderOf(pages.first + k))
        .filter(one=>one.by === 'placed').map(one=>one.name);
    assert.equal(names.filter(name=>name === 'states').length, 1, names.join(' '));
    run.close();
});

test('what never moves goes below the homes for as long as the cache has bodies there, though the'
    + ' lowest of its pages is one it cannot move', async()=>{
    const { run } = await windowed({ hot: 512 * MIB, window: 2 ** 31, count: 4096 });
    const keeper = await run.openKeeper({ disk: memoryDisk(), diskBytes: 1024 * MIB });
    await keeper.ready();
    const reader = run.reader(keeper.calls);
    let bodies = 0;
    const put = (/** @type {number} */ count)=>{
        for (const end = bodies + count; bodies < end; bodies++)
        {
            assert.equal(reader.put(`b/${bodies}`, new Uint8Array(64_000)), true);
        }
    };
    // Two thirds of what lies below them, and what comes after.
    const below = run.pages.homesAt - run.pages.first;
    put(Math.floor(below * 2 / 3));
    let homes = 0;
    for (let n = 0; n < Math.floor(below * 0.45); n++)
    {
        homes += run.place(F) < run.pages.homesAt * F ? 0 : 1;
        n % 20 === 0 && put(20);
    }
    const cache = Array.from({ length: below }, (_, k)=>
        run.pages.holderOf(run.pages.first + k).by).filter(by=>by === 'cache').length;
    assert.ok(cache > below / 10, `${cache} pages of the cache below still`);
    assert.ok(homes < below / 100, `${homes} in homes`);
    run.close();
});

test('a turn that empties a page for the frame that waits for it puts none of the bodies from'
    + ' further on there', async()=>{
    const { run } = await windowed({ flagged: true });
    const { pages } = run;
    const { homesAt } = pages;
    /** What the turn is asked: a place, and the homes ahead. */
    let asked = 0;
    let ahead = 0;
    const arena = pageArena(run.memory, pages);
    const keeper = await openKeeper({ budget: 64 * MIB, segmentBytes: MIB, disk: memoryDisk(),
        memory: { ...arena, forCache: undefined, placeWanted: ()=>asked, placeAt: ()=>homesAt * F,
            placeBytes: ()=>asked * F, placeCleared: ()=>{
                asked = 0;
            }, homesAhead: ()=>{
                const found = ahead === 0 ? null : { at: (homesAt + 16) * F, bytes: ahead * F };
                ahead = 0;
                return found;
            } } });
    await keeper.ready();
    const reader = createReader({ shared: keeper.shared, keeper: keeper.calls });
    // Free are the first homes alone, so the bodies lie there and have nowhere else to go.
    for (let page = pages.first; page < pages.first + pages.count; page++)
    {
        if (page < homesAt || page >= homesAt + 48)
        {
            pages.takeAt(page, 1) !== null && pages.placed(page);
        }
    }
    let put = 0;
    while (put < 200 && pages.free() > 0)
    {
        assert.ok(reader.put(`b/${put++}`, new Uint8Array(60_000)));
    }
    const held = (/** @type {number} */ from, /** @type {number} */ length)=>Array.from({ length },
        (_, k)=>pages.taken(from + k)).filter(Boolean).length;
    assert.equal(held(homesAt, 48), 48);
    asked = 8;
    ahead = 16;
    keeper.sweep();
    assert.equal(asked, 0, 'answered');
    assert.equal(held(homesAt, 8), 0, 'empty as the turn ends');
    // And the homes ahead at the next turn, their word not lost.
    keeper.sweep();
    assert.equal(ahead, 0);
    keeper.close();
    run.close();
});

test('room below the homes that is not to be had is looked for seldom, in a RAM that is full',
    async()=>{
        const s = await windowed({ hot: 512 * MIB, window: 2 ** 31, count: 8192, flagged: true });
        const { run, space } = s;
        const { pages } = run;
        const keeper = await run.openKeeper({ disk: null });
        const reader = run.reader({ ...keeper.calls });
        assert.equal(space.map(0, 300 * MIB), 'ok');
        for (let n = 0; n < 4000 && pages.free() > 8; n++)
        {
            reader.put(`b/${n}`, new Uint8Array(100_000));
        }
        let looks = 0;
        for (let asked = 0; asked < 256; asked++)
        {
            looks += pages.lowShort() === null ? 0 : 1;
        }
        // Each look goes over every page below: at every turn of the keeper, 8 ms of it.
        assert.ok(looks > 0 && looks <= 12, `${looks} looks of 256`);
        space.close({ end: true });
        keeper.close();
        run.close();
    });

test('a program that stops growing leaves few pages touched and free ahead of it, though the cache'
    + ' moved on all the while', async()=>{
    const s = await windowed({ hot: 512 * MIB, window: 2 ** 31, count: 8192, flagged: true });
    const { run, space } = s;
    const keeper = await run.openKeeper({ disk: null });
    const reader = run.reader({ ...keeper.calls });
    run.place(20 * MIB);
    const step = 2 * MIB;
    let bodies = 0;
    let at = 0;
    for (let turn = 0; turn < 160; turn++)
    {
        // Most of it at once, the rest little by little.
        const wanted = turn < 12 ? (turn + 1) * 16 * MIB : Math.min(268, 192 + turn / 2) * MIB;
        for (; at + step <= wanted; at += step)
        {
            for (let got = space.map(at, step); got !== 'ok'; got = space.map(at, step))
            {
                assert.equal(got, 'later');
                keeper.sweep();
                space.settle();
            }
        }
        // Bodies that come and go, 24 MB of them at a time.
        for (let k = 0; k < (turn < 12 ? 40 : 12); k++, bodies++)
        {
            reader.put(`b/${bodies}`, new Uint8Array(30_000 + bodies * 7919 % 60_000));
            keeper.drop(`b/${bodies - 400}`);
        }
        keeper.sweep();
        space.settle();
        await new Promise(resolve=>setImmediate(resolve));
    }
    const left = run.pages.figures().touchedFree;
    // The 16 MiB ahead of the program and the holes the cache left: 50 of them lay so.
    assert.ok(left <= 30 * 16, `${left} pages touched and free`);
    keeper.close();
    run.close();
});

test('bodies held by thousands beside a program\'s homes lie in few segments, as they come and as'
    + ' others leave', async()=>{
    const s = await windowed({ hot: 512 * MIB, window: 2 ** 31, count: 8192, flagged: true });
    const { run, space } = s;
    const keeper = await run.openKeeper({ disk: null });
    const reader = run.reader({ ...keeper.calls });
    // Little room below the homes, as a program's tables leave it.
    run.place(20 * MIB);
    assert.equal(space.map(0, 200 * MIB), 'ok');
    const sizes = [90, 700, 1500, 1900, 2000, 9000, 30_000];
    let held = 0;
    const hold = ()=>reader.hold(`h/${held}`, sizes[held++ % sizes.length]) !== null;
    for (let n = 0; n < 6000; n++)
    {
        assert.ok(hold());
        n % 20 === 0 && reader.put(`b/${n}`, new Uint8Array(60_000));
    }
    const full = keeper.figures().segments;
    for (let n = 0; n < 6000; n++)
    {
        keeper.drop(`h/${n}`);
        assert.ok(hold());
        n % 100 === 0 && keeper.sweep();
    }
    const { segments } = keeper.figures();
    // 40 MiB of them in segments of up to 16: each page that grew one was one more, by hundreds.
    assert.ok(full <= 40 && segments <= 60, `${full} segments, then ${segments}`);
    keeper.close();
    run.close();
});

test('homes ahead asked for at every turn leave the room below its turns', async()=>{
    const { run } = await windowed({ flagged: true });
    const { pages } = run;
    let ahead = 0;
    let low = 0;
    const keeper = await openKeeper({ budget: 64 * MIB, segmentBytes: MIB, disk: memoryDisk(),
        memory: { ...pageArena(run.memory, pages), forCache: undefined, homesAhead: ()=>{
            ahead++;
            return { at: (pages.homesAt + 16) * F, bytes: F };
        }, lowShort: ()=>{
            low++;
            return { at: (pages.homesAt - 8) * F, bytes: F };
        } } });
    await keeper.ready();
    for (let turn = 0; turn < 8; turn++)
    {
        keeper.sweep();
    }
    assert.ok(low >= 4 && ahead >= 4, `${low} turns below, ${ahead} ahead`);
    keeper.close();
    run.close();
});

test('the page of a chunk\'s states lies in no home, the room below the homes full of bodies',
    async()=>{
        const s = await windowed({ hot: 512 * MIB, window: 2 ** 31, count: 6144, flagged: true });
        const { run, space } = s;
        const { pages } = run;
        const keeper = await run.openKeeper({ disk: null });
        const reader = run.reader({ ...keeper.calls });
        for (let n = 0; n < 2600; n++)
        {
            assert.ok(reader.put(`b/${n}`, new Uint8Array(100_000)));
        }
        // What is left below goes to small loans, till one has a page past the homes.
        while (true)
        {
            const loan = pages.takeRun(1, 1, 'stays-here');
            assert.ok(loan !== null);
            pages.placed(loan.page);
            if (loan.page >= pages.homesAt)
            {
                break;
            }
        }
        assert.equal(space.map(4100 * F, F), 'ok');
        const states = Array.from({ length: pages.count }, (_, k)=>pages.first + k).filter(page=>
            pages.holderOf(page).name === 'states');
        assert.ok(states.length > 0);
        assert.deepEqual(states.filter(page=>page >= pages.homesAt), []);
        run.close();
    });

test('the memory grows with what the program and the cache hold, not to the end of the RAM as a'
    + ' segment is begun', async()=>{
    const s = await windowed({ hot: 1024 * MIB, window: 2 ** 31, count: 14336, flagged: true });
    const { run, space } = s;
    const keeper = await run.openKeeper({ disk: null });
    const reader = run.reader({ ...keeper.calls });
    const length = ()=>run.memory.buffer.byteLength / MIB;
    const body = new Uint8Array(120_000);
    let put = 0;
    for (let mib = 0; mib < 300; mib += 4)
    {
        for (let n = 0; n < 28; n++)
        {
            const was = length();
            assert.ok(reader.put(`b/${put++}`, body));
            assert.ok(length() - was <= 80, `${was} to ${length()} MiB by a body, at ${mib}`);
        }
        assert.equal(space.map(mib * MIB, 4 * MIB), 'ok');
        keeper.sweep();
        const held = (run.pages.count - run.pages.free()) / 16;
        assert.ok(length() <= held + 160, `${length()} MiB for ${held} held, at ${mib}`);
    }
    assert.equal(space.figures().homeWaits, 0);
    run.close();
});
