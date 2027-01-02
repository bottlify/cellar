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
import { FRAME_BYTES, FRAME_CHECK, FRAME_TRIMMED, deltaOf, frameAt, frameBits, isUnmapped,
    mapFrame } from './frame-table.js';
import { serveWhileWaiting } from './bell.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';
import { memoryDisk } from './disk.fixture.js';
import { createMemory } from './memory.js';
import { TOLD_BYTES, framesBytes, openFrames } from './frames.js';
import { gateOver } from './kernel-ring.fixture.js';
import { openPages } from './pages.js';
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
    assert.deepEqual(space.window, { at: 24 * MIB, bytes: 64 * MIB });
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
    assert.deepEqual(third.space.window, { at: 24 * MIB, bytes: 64 * MIB });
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
    assert.deepEqual(space.window, { at: 4 * MIB, bytes: 12 * MIB });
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

test('a window kept from being whole by a few frames paged out reads them back where it is told'
    + ' to and the RAM has room to spare', async()=>{
    const s = await windowed({ flagged: true });
    const { run, space } = s;
    assert.equal(space.map(0, 32 * F), 'ok');
    for (let frame = 0; frame < 32; frame++)
    {
        s.writes(frame * F + 5, frame + 1);
    }
    /** @type {number[]} */
    const taken = [];
    /** @param {number} left */
    const leave = left=>{
        while (run.pages.free() > left)
        {
            taken.push(/** @type {any} */ (run.pages.take()).page);
        }
    };
    leave(0);
    // Its readers are told by the first want of RAM.
    for (let turn = 0; turn < 50 && s.state() === 0; turn++)
    {
        space.map(40 * F, F);
    }
    const flags = new Uint8Array(run.memory.buffer, s.options.flags.at, 64 * 16);
    const away = ()=>[3, 4].filter(frame=>(flags[frame * 16] & AWAY) !== 0).length;
    for (let turn = 0; turn < 50 && s.disk.size < 2; turn++)
    {
        space.evictNow(3 * F, 2 * F);
        space.settle();
    }
    space.unmap(40 * F, F);
    space.settle();
    // One went for the want of RAM itself, maybe.
    const out = s.disk.size;
    assert.deepEqual([s.state(), away(), out === 2 || out === 3], [1, 2, true]);
    leave(100);
    assert.equal(space.becomeWhole({ bring: 8 }), false, 'no room to spare');
    taken.splice(0).forEach(page=>run.pages.give(page));
    assert.equal(space.becomeWhole(), false, 'not told to');
    assert.equal(space.becomeWhole({ bring: out - 1 }), false, 'more than it may');
    assert.deepEqual([s.state(), away()], [1, 2]);
    assert.equal(space.becomeWhole({ bring: 8 }), true);
    assert.deepEqual([s.state(), s.whole()], [0, 32]);
    assert.deepEqual([s.reads(3 * F + 5), s.reads(4 * F + 5)], [4, 5]);
    run.close();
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
    assert.deepEqual(space.window, { at: 24 * MIB, bytes: 48 * MIB });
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
    + ' one being read is waited for, and read on for 50 ms the frame lies elsewhere till then',
async()=>{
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
    // Read a moment: every map of its home is answered later, and the window stays whole.
    const soon = frames.find(frame=>frame > first + 2 && over(frame) >= 0) ?? -1;
    reader.with(`b/${over(soon)}`, ()=>{
        assert.equal(space.map(soon * F, F), 'later');
    });
    assert.equal(space.map(soon * F, F), 'ok');
    assert.deepEqual([frameAt(table, soon), s.state()], [s.home + soon * F, 0]);
    const next = frames.find(frame=>frame > soon + 2 && over(frame) >= 0) ?? -1;
    const n = over(next);
    reader.with(`b/${n}`, (/** @type {Uint8Array} */ b)=>{
        let said = space.map(next * F, F);
        const asked = performance.now();
        while (said === 'later' && performance.now() - asked < 5000)
        {
            space.settle();
            said = space.map(next * F, F);
        }
        assert.equal(said, 'ok');
        const ms = performance.now() - asked;
        assert.ok(ms > 40 && ms < 500, `its home waited for ${ms} ms`);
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

test('a home in memory held in the cache is waited for no longer than one ask: it never moves',
    async()=>{
        const s = await windowed({ hot: 48 * MIB, flagged: true });
        const { run, space, table } = s;
        const keeper = await run.openKeeper({ segmentBytes: MIB, disk: null });
        const reader = run.reader({ ...keeper.calls });
        /** @type {Uint8Array[]} */
        const held = [];
        for (let one = reader.hold('h/0', 700_000); one !== null && run.pages.free() > 60;
            one = reader.hold(`h/${held.length}`, 700_000))
        {
            held.push(one);
        }
        const frame = Array.from({ length: 700 }, (_, k)=>k).find(k=>held.some(one=>
            one.byteOffset <= s.home + k * F
                && one.byteOffset + one.length >= s.home + (k + 1) * F)) ?? -1;
        assert.ok(frame >= 0);
        space.map(0, F);
        const on = keeper.onHomes(1000).filter(one=>one.at <= s.home + frame * F
            && one.at + one.length >= s.home + (frame + 1) * F);
        assert.deepEqual(on.map(({ by, length, readers })=>[by, length, readers]),
            [['held', 700_000, 0]]);
        assert.match(on[0].name, /^h\/\d+$/);
        const asked = performance.now();
        let said = space.map(frame * F, F);
        for (let asks = 1; said === 'later' && asks < 3; asks++)
        {
            space.settle();
            said = space.map(frame * F, F);
        }
        assert.equal(said, 'ok');
        const ms = performance.now() - asked;
        assert.ok(ms < 40, `${ms} ms`);
        assert.notEqual(frameAt(table, frame), s.home + frame * F);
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
    assert.ok(run.place(85 * MIB) < 128 * MIB);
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
    + ' grows to half the RAM: no map waits, nothing moves', async()=>{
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
    for (let frame = 0; frame < 4096; frame += 32)
    {
        reader.put(`b/${put++}`, new Uint8Array(300_000));
        reader.put(`b/${put++}`, new Uint8Array(20_000));
        assert.notEqual(reader.lend(`b/${put - 1}`), null);
        assert.equal(space.map(frame * F, 32 * F), 'ok', `frame ${frame}`);
    }
    const { away, homeWaits } = space.figures();
    assert.deepEqual(away, { frames: 0, cache: 0, placed: 0, taken: 0, free: 0, names: {} });
    assert.deepEqual([homeWaits, keeper.figures().moved, s.state()], [0, 0, 0]);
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
    assert.ok(run.place(60 * MIB) < 128 * MIB, 'a host\'s tables');
    assert.ok(keeper.figures().moved > 0);
    assert.equal(reader.look('b/149'), 'hot');
    assert.equal(s.whole(), 64);
    run.close();
});

test('the index\'s next records lie below a program\'s homes, asked for before memory held has'
    + ' filled what is there', async()=>{
    const s = await windowed({ hot: 256 * MIB, window: 2 ** 31, count: 3072, flagged: true });
    const keeper = await s.run.openKeeper({ disk: null });
    const reader = s.run.reader({ ...keeper.calls });
    assert.equal(s.space.map(0, 64 * F), 'ok');
    /** The pages of the cache's among the homes. */
    const among = ()=>Array.from({ length: s.run.pages.homes }, (_, k)=>s.run.pages.holderOf(
        s.run.pages.homesAt + k)).filter(({ by })=>by === 'cache').length;
    let held = 0;
    // 2,600 records, which fill most of their first range, and half of what is there.
    for (; held < 2600; held++)
    {
        assert.ok(reader.hold(`held/${held}`, 8000));
    }
    assert.equal(among(), 0);
    // The rest of it in one piece each, so the index grows by none of them.
    const left = s.run.pages.homesAt - s.run.pages.first;
    for (let n = 0; n < left && among() === 0; n++)
    {
        assert.ok(reader.hold(`long/${n}`, 4 * F));
    }
    const were = among();
    assert.ok(were > 0, 'what is there is full');
    const control = keeper.figures().controlBytes;
    for (; held < 3300; held++)
    {
        assert.ok(reader.put(`b/${held}`, new Uint8Array(8)));
    }
    // Its names and its table grow by less than a range of records takes.
    const grown = keeper.figures().controlBytes - control;
    assert.ok(grown < 4 * F, `the records had their room, ${grown} more taken`);
    s.run.close();
});

test('memory held in the cache goes below a program\'s homes though bodies fill what is there: they'
    + ' leave for it, and the program comes to nothing that stays', async()=>{
    const s = await windowed({ hot: 512 * MIB, window: 2 ** 31, count: 6144, flagged: true });
    const { run, space } = s;
    const keeper = await run.openKeeper({ disk: null });
    const reader = run.reader({ ...keeper.calls });
    assert.equal(space.map(0, 64 * F), 'ok');
    for (let n = 0; n < 130; n++)
    {
        assert.ok(reader.put(`b/${n}`, new Uint8Array(MIB).fill(n)));
    }
    // More than was ever left there for it, long ones and short.
    let bytes = 0;
    for (let n = 0; bytes < 80 * MIB; n++)
    {
        const length = [704 * 1024, 100_000, 3860 * 1024, 9000][n % 4];
        const one = reader.hold(`held/${n}`, length, { zero: n % 2 === 0 });
        assert.ok(one !== null && one.byteOffset + length <= s.home,
            `held/${n} at ${one && (one.byteOffset - s.home) / MIB} MiB, after ${bytes}`);
        one.fill(7);
        bytes += length;
    }
    for (let n = 0; n < 130; n++)
    {
        assert.ok(reader.with(`b/${n}`, (/** @type {Uint8Array} */ b)=>
            b.every(byte=>byte === n)), `b/${n}`);
    }
    // A program that grows till the bodies have nowhere to be but the RAM's last room.
    for (let frame = 64; frame < 3500; frame += 32)
    {
        let said = space.map(frame * F, 32 * F);
        for (let asks = 0; said === 'later' && asks < 100; asks++)
        {
            space.settle();
            said = space.map(frame * F, 32 * F);
        }
        assert.equal(said, 'ok', `frame ${frame}`);
    }
    assert.deepEqual([s.state(), s.whole()], [0, 3520]);
    const { moved, movedBytes, clearedLow } = /** @type {any} */ (keeper.figures());
    assert.ok(clearedLow > 0 && moved > 0 && movedBytes <= 130 * MIB,
        JSON.stringify({ moved, movedBytes, clearedLow }));
    run.close();
});

test('a frame whose home has memory held for good: the cache is asked for it ever more rarely,'
    + ' looks through what it holds only as that changes, and the frame is home once it is let go',
async()=>{
    const s = await windowed({ flagged: true });
    const { run, space } = s;
    const keeper = await run.openKeeper({ disk: null });
    const reader = run.reader({ ...keeper.calls });
    assert.equal(space.map(0, 4 * F), 'ok');
    // No page beside the homes: what is held lies at some.
    /** @type {number[]} */
    const beside = [];
    for (let one = run.pages.take(); one !== null; one = run.pages.take())
    {
        run.pages.placed(one.page);
        beside.push(one.page);
        if (one.page * F >= s.home && one.page * F < s.home + 64 * MIB)
        {
            run.pages.give(/** @type {number} */ (beside.pop()));
            break;
        }
    }
    /** @type {Uint8Array | null} */
    let held = null;
    let name = '';
    for (let n = 0; held === null || held.byteOffset < s.home; n++)
    {
        name = `held/for good ${n}`;
        held = reader.hold(name, MIB);
        assert.ok(held !== null && n < 64, 'at a home');
    }
    for (let n = 0; n < 40; n++)
    {
        reader.hold(`held/${n}`, 3000 + n * 500);
    }
    // Room for frames elsewhere.
    beside.splice(0, 8).forEach(page=>run.pages.give(page));
    const frame = Math.floor((held.byteOffset - s.home) / F) + 2;
    for (let asks = 0; asks < 200 && space.map(frame * F, 2 * F) !== 'ok'; asks++)
    {
        space.settle();
        await new Promise(resolve=>setTimeout(resolve, 2));
    }
    const astray = ()=>[frame, frame + 1].filter(one=>frameAt(s.table, one) !== s.home + one * F);
    assert.equal(astray().length, 2, 'two frames astray');
    const figures = ()=>/** @type {any} */ (keeper.figures());
    const before = figures();
    let now = performance.now();
    /** `slices` of 5 ms each, by a clock of the test's, till `done`.
     * @param {number} slices @param {() => boolean} [done] */
    const run5ms = (slices, done = ()=>false)=>replacing(performance, 'now', ()=>now, async()=>{
        for (let slice = 0; slice < slices && !done(); slice++)
        {
            now += 5;
            space.settle();
            slice % 16 === 0 && await new Promise(resolve=>setImmediate(resolve));
        }
    });
    await run5ms(4000);
    const after = figures();
    const asked = after.placesAsked - before.placesAsked;
    assert.ok(asked >= 2 && asked <= 2 * (8 + 20_000 / 2000), `asked ${asked} times in 20 s`);
    assert.equal(after.placesStayed - before.placesStayed, asked);
    assert.ok(after.heldWeighed - before.heldWeighed <= 2,
        `weighed ${after.heldWeighed - before.heldWeighed} times`);
    reader.abandon(name);
    await run5ms(1000, ()=>astray().length === 0);
    assert.deepEqual(astray(), [], 'home');
    run.close();
});

test('hundreds of frames away from homes of memory held, the RAM full: none is asked for and no'
    + ' body is let go of; with room one is asked for at a time; let go of, all are home',
async()=>{
    const s = await windowed({ hot: 160 * MIB, flagged: true });
    const { run, space } = s;
    const keeper = await run.openKeeper({ disk: null });
    const reader = run.reader({ ...keeper.calls });
    assert.equal(space.map(0, 4 * F), 'ok');
    for (let n = 0; n < 8; n++)
    {
        assert.ok(reader.put(`code/${n}`, new Uint8Array(MIB).fill(n)));
    }
    // What is held for good first where no home is, then at homes: those of 320 frames and more.
    /** @type {{ name: string, at: number }[]} */
    const held = [];
    /** @type {number[]} */
    const others = [];
    for (let one = run.pages.take(); one !== null; one = run.pages.take())
    {
        run.pages.placed(one.page);
        others.push(one.page);
        if (one.page * F >= s.home && one.page * F < s.home + 64 * MIB)
        {
            run.pages.give(/** @type {number} */ (others.pop()));
            break;
        }
    }
    for (let n = 0; held.length < 20; n++)
    {
        const one = reader.hold(`uniforms/${n}`, MIB);
        assert.ok(one !== null);
        one.byteOffset >= s.home && held.push({ name: `uniforms/${n}`, at: one.byteOffset });
    }
    const figures = ()=>/** @type {any} */ (keeper.figures());
    assert.ok(figures().held.uniforms.placedBytes >= 20 * MIB, JSON.stringify(figures().held));
    others.splice(0, 320).forEach(page=>run.pages.give(page));
    const frames = held.flatMap(({ at })=>Array.from({ length: 16 }, (_, k)=>
        Math.floor((at - s.home) / F) + k));
    for (const frame of frames)
    {
        for (let asks = 0; asks < 200 && space.map(frame * F, F) !== 'ok'; asks++)
        {
            space.settle();
        }
    }
    const away = ()=>frames.filter(frame=>frameAt(s.table, frame) !== s.home + frame * F).length;
    assert.ok(away() >= 300, `${away()} astray`);
    let now = performance.now();
    /** @param {number} seconds @param {() => boolean} [done] */
    const plays = (seconds, done = ()=>false)=>replacing(performance, 'now', ()=>now, async()=>{
        for (let slice = 0; slice < seconds * 200 && !done(); slice++)
        {
            now += 5;
            space.settle();
            slice % 16 === 0 && await new Promise(resolve=>setImmediate(resolve));
        }
    });
    // Full: as the program fills it.
    for (let one = run.pages.take(); one !== null; one = run.pages.take())
    {
        run.pages.placed(one.page);
        others.push(one.page);
    }
    let before = figures();
    await plays(20);
    assert.equal(figures().placesAsked - before.placesAsked, 0, 'full: none asked for');
    others.splice(0, 100).forEach(page=>run.pages.give(page));
    before = figures();
    await plays(20);
    const asked = figures().placesAsked - before.placesAsked;
    assert.ok(asked >= 2 && asked <= 8 + 20_000 / 2000, `asked ${asked} times in 20 s`);
    assert.equal(figures().cooledForPlace, 0);
    for (let n = 0; n < 8; n++)
    {
        assert.equal(reader.look(`code/${n}`), 'hot');
    }
    held.forEach(({ name })=>reader.abandon(name));
    await plays(60, ()=>away() === 0);
    assert.equal(away(), 0, 'home');
    for (const name of Object.keys(figures().held))
    {
        const { holds, mostBytes } = figures().held[name];
        assert.ok(holds >= 0 && mostBytes >= 20 * MIB, `${name}: ${holds}, ${mostBytes}`);
    }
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
            ()=>(takes++ === 0 ? take() : null), ()=>replacing(run.pages, at, broken,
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
    put(1300);
    let homes = 0;
    for (let n = 0; n < 900; n++)
    {
        homes += run.place(F) < run.pages.homesAt * F ? 0 : 1;
        n % 20 === 0 && put(20);
    }
    const cache = Array.from({ length: run.pages.homesAt - run.pages.first }, (_, k)=>
        run.pages.holderOf(run.pages.first + k).by).filter(by=>by === 'cache').length;
    assert.ok(cache > 200, `${cache} pages of the cache below still`);
    assert.ok(homes < 20, `${homes} of 900 in homes`);
    run.close();
});

/**
 * `work` with the window called whole by another opening just as the page a frame goes astray on
 * is taken: after the thread that takes it was told it may, before the frame is laid there.
 *
 * @template T @param {Awaited<ReturnType<typeof windowed>>} s @param {() => T} work
 */
const madeWholeMidway = (s, work)=>{
    const other = openFrames(s.options);
    const take = s.run.pages.take;
    let asked = 0;
    let whole = false;
    const answer = replacing(s.run.pages, 'take', ()=>{
        const page = take();
        whole = asked++ === 0 ? other.becomeWhole() : whole;
        return page;
    }, work);
    return { answer, asked, whole };
};

/**
 * That no plain access of the space reads another's page: with the state 0 each frame lies at its
 * home, and with 1 each that does not is flagged.
 *
 * @param {Awaited<ReturnType<typeof windowed>>} s @param {number} frames
 */
const rightFor = (s, frames)=>{
    const flags = new Uint8Array(s.run.memory.buffer, s.options.flags.at, 2048 * 16);
    for (let frame = 0; frame < frames; frame++)
    {
        if (!isUnmapped(s.table, frame, s.nullFrame)
            && frameAt(s.table, frame) !== s.home + frame * F)
        {
            assert.equal(s.state(), 1, `frame ${frame} is elsewhere and the window read plainly`);
            assert.ok((flags[frame * 16] & AWAY) !== 0, `frame ${frame} is elsewhere, unflagged`);
        }
    }
    assert.equal(s.space.audit().wrong, 0);
};

test('a frame mapped away from its home as the window is called whole: its readers are told again',
    async()=>{
        const s = await windowed({ flagged: true });
        const { run, space } = s;
        assert.equal(space.map(0, 3 * F), 'ok');
        // The home of the next is another's for good.
        const held = run.pages.takeHome(run.pages.homesAt + 3);
        assert.ok(held !== null);
        run.pages.placed(held.page);
        const { answer, asked, whole } = madeWholeMidway(s, ()=>space.map(3 * F, F));
        assert.ok(asked > 0 && whole, 'it was called whole in between');
        assert.equal(answer, 'ok');
        rightFor(s, 4);
        run.close();
    });

test('a page made its frame\'s own away from its home as the window is called whole: its readers'
    + ' are told again', async()=>{
    const s = await windowed({ flagged: true });
    const { run, space } = s;
    assert.equal(space.map(0, 4 * F), 'ok');
    s.writes(2 * F, 42);
    const mine = /** @type {NonNullable<ReturnType<typeof space.share>>} */ (
        space.share(2 * F, F));
    const { answer, asked, whole } = madeWholeMidway(s, ()=>mine.makePrivate());
    assert.ok(asked > 0 && whole, 'it was called whole in between');
    assert.equal(answer, true);
    assert.equal(new Uint8Array(run.memory.buffer)[frameAt(s.table, 2)], 42);
    rightFor(s, 4);
    run.close();
});

test('a page joined at a second address as the window is called whole: its readers are told again',
    async()=>{
        const s = await windowed({ flagged: true });
        const { run, space, quiet } = s;
        assert.equal(space.map(0, 8 * F), 'ok');
        const first = /** @type {NonNullable<ReturnType<typeof space.share>>} */ (
            space.share(2 * F, F));
        const other = openFrames(s.options);
        const passed = quiet.passed;
        let asked = false;
        let whole = false;
        // The last thing asked before the frames are joined: whether the readers know.
        const second = replacing(quiet, 'passed', (/** @type {number} */ ticket)=>{
            const said = passed(ticket);
            if (said && !asked)
            {
                asked = true;
                whole = other.becomeWhole();
            }
            return said;
        }, ()=>space.share(6 * F, F, first));
        assert.ok(whole, 'it was called whole in between');
        assert.ok(second !== null);
        rightFor(s, 8);
        run.close();
    });

test('a frame of the window the clock trimmed, said used by the crate: its pages\' flags as `fault`'
    + ' leaves them, at home or astray', async()=>{
    const s = await windowed({ hot: 16 * MIB, count: 192, flagged: true });
    const { run, space, table } = s;
    const told = run.place(TOLD_BYTES);
    space.tell(told);
    const gate = gateOver(run.memory);
    const all = new Uint8Array(run.memory.buffer);
    const maps = (/** @type {number} */ frame)=>{
        for (let asks = 0; space.map(frame * F, F) === 'later' && asks < 1000; asks++)
        {
            space.settle();
        }
    };
    for (let frame = 0; frame < 90; frame++)
    {
        maps(frame);
    }
    // Others have the rest: from here on its frames go, and come back where there is room.
    s.others();
    const random = numbers();
    const seen = { home: 0, astray: 0 };
    for (let step = 0; step < 400; step++)
    {
        const first = random(170);
        random(5) === 0 ? space.unmap(first * F, F) : maps(first);
        space.trim(1 + random(60));
        for (let tries = 0; tries < 3; tries++)
        {
            const frame = random(170);
            if ((frameBits(table, frame) & FRAME_TRIMMED) === 0)
            {
                continue;
            }
            const before = all.slice();
            assert.equal(gate.gate_touch(told / 4, frame * F), 1);
            const after = all.slice();
            all.set(before);
            assert.equal(space.fault(frame), 'ok');
            assert.equal(Buffer.compare(all, after), 0, `${step}: ${frame}`);
            frameAt(table, frame) === s.home + frame * F ? seen.home++ : seen.astray++;
        }
        space.settle();
    }
    assert.ok(seen.home > 20 && seen.astray > 20, JSON.stringify(seen));
    run.close();
});

test('small bodies held share pages with no room beside a program\'s homes, and give them back',
    async()=>{
        // Each was refused every segment that lay on the homes, and given one more there: a page of
        // its own, and a 64-bit game had 37 MiB of bodies in 708 MiB of the RAM.
        const s = await windowed();
        const { run, space } = s;
        const keeper = await run.openKeeper({ disk: null });
        const reader = run.reader({ ...keeper.calls });
        assert.equal(space.map(0, 4 * F), 'ok');
        const homes = { from: s.home / F, to: (s.home + 64 * MIB) / F };
        /** @type {number[]} */
        const inside = [];
        for (let one = run.pages.take(); one !== null; one = run.pages.take())
        {
            run.pages.placed(one.page);
            one.page >= homes.from && one.page < homes.to && inside.push(one.page);
        }
        inside.forEach(page=>run.pages.give(page));
        assert.ok(reader.hold('held/first', 3072), 'the index has its pages by then');
        const before = run.pages.free();
        const next = numbers();
        /** @type {{ name: string, until: number }[]} */
        let live = [];
        for (let n = 0; n < 10_000; n++)
        {
            const name = `held/${n}`;
            assert.ok(reader.hold(name, 3072 + next(1024), { urgent: true }), name);
            live.push({ name, until: n + next(3000) });
            if (n % 100 === 99)
            {
                live.filter(({ until })=>until <= n).forEach(one=>reader.abandon(one.name));
                live = live.filter(({ until })=>until > n);
            }
        }
        // By the pages gone, the segments' room lists among them.
        const { placedBytes } = keeper.figures();
        const taken = (before - run.pages.free()) * F;
        assert.ok(placedBytes * 2 >= taken, `${placedBytes} bytes of bodies in ${taken}`);
        live.forEach(({ name })=>reader.abandon(name));
        keeper.sweep();
        assert.ok(run.pages.free() >= before - 16, `${run.pages.free()} free of ${before}`);
    });

test('small bodies held below a program\'s homes fill one segment before the next', async()=>{
    // A segment counted as on the homes by what it might grow to, so each had one of its own.
    const s = await windowed();
    const keeper = await s.run.openKeeper({ disk: null });
    const reader = s.run.reader({ ...keeper.calls });
    assert.equal(s.space.map(0, 4 * F), 'ok');
    // Others' up to 8 MiB below the homes: less than a segment may grow to.
    /** @type {number[]} */
    const near = [];
    for (let one = s.run.pages.take(); one !== null; one = s.run.pages.take())
    {
        s.run.pages.placed(one.page);
        one.page >= (s.home - 8 * MIB) / F && near.push(one.page);
    }
    near.forEach(page=>s.run.pages.give(page));
    for (let n = 0; n < 200; n++)
    {
        const body = reader.hold(`held/${n}`, 3584);
        assert.ok(body !== null && body.byteOffset < s.home, `held/${n}`);
    }
    const { segments } = keeper.figures();
    assert.ok(segments <= 2, `${segments} segments for 800 KiB`);
});
