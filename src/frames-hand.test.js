/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The clock's hand is a count in a word of the space's head, added to at every
 * page it looks at: a run whose RAM stays full looks at three laps of it for
 * every room refused, and passes 2^31 and 2^32 in time. Every look, past either,
 * is at a page of the RAM - the RAM's own words, never past them - for every
 * call that turns the clock: a map, a fault, a pin, a view, a page-in, a trim and
 * a space giving for another's demand; over a few pages and over enough that a
 * page word before the RAM's would lie before the head. The pass, a trim's count
 * in the head, passes 2^31 as well: frames trimmed before it are older than those
 * trimmed after. A frame's generation counts its evictions, reads and frees, and
 * every value of its word is one: -1, after 2^32 - 1 of them, as well.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { FRAME_BYTES, FRAME_OUT, FRAME_TRIMMED } from './frame-table.js';
import { FIRST_PAGE, NULL_FRAME, SLOTS, closeTable, keeperFile, layoutOf, memoryFor,
    readByte, spaceOf, writeByte } from './frames.fixture.js';
import { openKeeper } from './keeper.js';
import { openPages } from './pages.js';
import { framesBytes, openFrames } from './frames.js';
import { openQuiet } from './quiet.js';
import { openIdentities } from './identity.js';
import { memoryDisk } from './disk.fixture.js';

const F = FRAME_BYTES;
/** The head's word of the trims' pass (frames.js `H_PASS`). */
const PASS = 3;
/** The head's word of the clock's hand (frames.js `H_HAND`). */
const HAND = 4;
/**
 * Where the hand is set: looks before 2^31, and as an int32 its last before 2^32.
 *
 * @type {[number, string][]}
 */
const HANDS = [[2 ** 31 - 3, '2^31'], [-3, '2^32']];
/** A few pages of RAM, and enough that a page word before the RAM's lies before the head. */
const RAMS = [8, 48];

/**
 * A space whose RAM is full of frames written, twice the pages it holds mapped so
 * that the first half went to the page file, its hand then set to `hand`.
 *
 * @param {number} ram @param {number} hand
 */
const fullSpace = async(ram, hand)=>{
    const frames = 4 * ram;
    const s = await spaceOf(frames, ram);
    const held = s.pages.free();
    for (let frame = 0; frame < 2 * held; frame++)
    {
        assert.equal(s.space.map(frame * F, F), 'ok', `frame ${frame} mapped`);
        s.write(frame * F + frame, frame + 1);
    }
    assert.ok(s.space.figures().pagesOut + s.space.figures().evicting >= held,
        'the frames past the RAM went out');
    new Int32Array(s.memory.buffer, layoutOf(frames, ram).stateAt)[HAND] = hand;
    return { ...s, frames, held };
};

/**
 * Every frame mapped in `s` reads what was written to it.
 *
 * @param {Awaited<ReturnType<typeof fullSpace>>} s @param {number} mapped
 */
const allWhole = (s, mapped)=>{
    for (let frame = 0; frame < mapped; frame++)
    {
        assert.equal(s.read(frame * F + frame), frame + 1, `frame ${frame}`);
    }
};

/**
 * The calls that turn the clock, each on a full space: what it answers asserted,
 * every frame read back whole after it.
 *
 * @type {[string, (s: Awaited<ReturnType<typeof fullSpace>>) => void][]}
 */
const CALLS = [
    ['map', s=>{
        const first = 2 * s.held;
        for (let frame = first; frame < s.frames; frame++)
        {
            assert.equal(s.space.map(frame * F, F), 'ok', `frame ${frame} mapped`);
            s.write(frame * F + frame, frame + 1);
        }
        allWhole(s, s.frames);
    }],
    ['fault', s=>{
        // The frames that went out read back, each evicting one.
        for (let frame = 0; frame < s.held; frame++)
        {
            assert.equal(s.read(frame * F + frame), frame + 1, `frame ${frame}`);
        }
        allWhole(s, 2 * s.held);
    }],
    ['pin', s=>{
        for (let frame = 0; frame < s.held; frame++)
        {
            assert.equal(s.space.pin(frame * F, F), 'ok', `frame ${frame} pinned`);
            s.space.release(frame * F, F);
        }
        allWhole(s, 2 * s.held);
    }],
    ['view', s=>{
        for (let frame = 0; frame < s.held; frame++)
        {
            const pieces = s.space.view(frame * F, F);
            assert.ok(Array.isArray(pieces), `frame ${frame} viewed: ${pieces}`);
            assert.equal(pieces[0][frame], frame + 1);
            s.space.release(frame * F, F);
        }
        allWhole(s, 2 * s.held);
    }],
    ['pageIn', s=>{
        for (let frame = 0; frame < s.held; frame++)
        {
            assert.equal(s.space.pageIn(frame * F, F), 'ok', `frame ${frame} paged in`);
        }
        allWhole(s, 2 * s.held);
    }],
    ['trim', s=>{
        // A lap of the account from wherever the hand is: every resident frame trimmed.
        s.space.trim(s.pages.count);
        const resident = s.space.figures().resident;
        let trimmed = 0;
        for (let frame = 0; frame < 2 * s.held; frame++)
        {
            trimmed += (s.table[frame] & FRAME_TRIMMED) !== 0 ? 1 : 0;
        }
        assert.equal(trimmed, resident, 'each resident frame trimmed once round');
        allWhole(s, 2 * s.held);
    }]
];

for (const [hand, past] of HANDS)
{
    for (const ram of RAMS)
    {
        for (const [call, run] of CALLS)
        {
            test(`a ${call} on a full RAM of ${ram} pages, the clock's hand passing ${past}:`
                + ' it looks at the RAM\'s pages and evicts there', async()=>{
                const s = await fullSpace(ram, hand);
                const looked = s.space.figures().looked;
                run(s);
                assert.ok(s.space.figures().looked > looked, 'the clock turned');
            });
        }
    }
}

for (const [hand, past] of HANDS)
{
    test(`a space over its share gives for another's demand, its clock's hand passing ${past}`,
        async()=>{
            // Two spaces on 50 pages: a share of 25 each; a holds all it can, b wants.
            const frames = 64;
            const ram = 50;
            const keeper = await openKeeper({ budget: 8 << 20, segmentBytes: 1 << 16,
                disk: memoryDisk() });
            await keeper.ready();
            const memory = memoryFor(frames, ram);
            const { identitiesAt, quietAt } = layoutOf(frames, ram);
            const identities = openIdentities({ memory, at: identitiesAt, count: SLOTS,
                boundMs: 5 });
            const metaBytes = Math.ceil(frames * 4 / 64) * 64 + framesBytes({ count: frames,
                pageCount: ram });
            const metaPages = Math.ceil(metaBytes / F);
            const opened = ['a/', 'b/'].map(prefix=>{
                const identity = identities.join();
                const pages = openPages({ memory, at: 0, first: FIRST_PAGE, count: ram,
                    identity });
                const quiet = openQuiet({ memory, at: quietAt, slots: SLOTS, identity });
                const run = /** @type {{ page: number }} */ (pages.takeRun(metaPages));
                pages.placed(run.page, metaPages);
                const table = new Uint32Array(memory.buffer, run.page * F, frames);
                const at = run.page * F + Math.ceil(frames * 4 / 64) * 64;
                const space = openFrames({ memory, table, at, nullFrame: NULL_FRAME, pages,
                    quiet, pageFile: keeperFile(keeper), prefix });
                closeTable(table);
                return { pages, table, space, at };
            });
            const [a, b] = opened;
            let mapped = 0;
            while (a.pages.free() > 1)
            {
                assert.equal(a.space.map(mapped * F, F), 'ok');
                writeByte(memory, a.table, a.space, mapped * F + mapped, mapped + 1);
                mapped++;
            }
            // The demand a space short of pages leaves where it waits for others to give.
            b.pages.want(4);
            new Int32Array(memory.buffer, a.at)[HAND] = hand;
            a.space.settle();
            assert.ok(a.space.figures().gaveForDemand > 0, 'a gave for b');
            assert.equal(b.space.map(0, 4 * F), 'ok', 'b maps what a gave');
            for (let frame = 0; frame < mapped; frame++)
            {
                assert.equal(readByte(memory, a.table, a.space, frame * F + frame), frame + 1,
                    `a's frame ${frame}`);
            }
        });
}

test('frames trimmed in the pass before the pass word reads negative are older than those'
    + ' trimmed after: evictCold takes them first', async()=>{
    const s = await spaceOf(8, 8);
    assert.equal(s.space.map(0, 4 * F), 'ok');
    for (let frame = 0; frame < 4; frame++)
    {
        s.write(frame * F, frame + 1);
    }
    // Frames 0 and 1 trimmed in pass 2^31 - 1, frames 2 and 3 in the next, which the
    // word holds as -2^31; the hand passes the state page first.
    new Int32Array(s.memory.buffer, layoutOf(8, 8).stateAt)[PASS] = 2 ** 31 - 2;
    assert.equal(s.space.trim(3), 2);
    assert.equal(s.space.trim(2), 2);
    // A pass more, so frames 2 and 3 are cold as well.
    s.space.trim(0);
    assert.equal(s.space.evictCold(2), 2);
    assert.deepEqual([0, 1, 2, 3].map(frame=>(s.table[frame] & FRAME_OUT) !== 0),
        [true, true, false, false], 'the two trimmed first went');
    for (let frame = 0; frame < 4; frame++)
    {
        assert.equal(s.read(frame * F), frame + 1);
    }
});

test('a frame on the disk whose generation word reads -1 is read back as any: a fault maps it,'
    + ' its bytes whole', async()=>{
    const s = await spaceOf(8, 8);
    assert.equal(s.space.map(0, 2 * F), 'ok');
    s.write(5, 7);
    s.write(F + 5, 8);
    // The account's first page is the space's state page: four words a frame, the
    // generation the second; frame 0's as it reads after 2^32 - 1 of them, before its
    // copy is written under it.
    new Int32Array(s.memory.buffer, FIRST_PAGE * F)[1] = -1;
    assert.equal(s.space.evictNow(0, 2 * F), 2);
    s.space.settle();
    assert.equal(s.space.figures().onDisk, 2);
    assert.equal(s.space.fault(0), 'ok');
    assert.equal(s.space.figures().restoring, 0, 'not left being read');
    assert.equal(s.space.figures().onDisk, 1, 'frame 0 read back, frame 1 still out');
    assert.equal(s.read(5), 7);
    assert.equal(s.read(F + 5), 8);
    assert.equal(s.space.evictNow(0, F), 1, 'and evicted again');
    s.space.settle();
    assert.equal(s.read(5), 7);
});

test('the counts in figures() go on past 2^31: looked, which grows as the hand does, is never'
    + ' said negative', async()=>{
    const s = await spaceOf(8, 8);
    assert.equal(s.space.map(0, 4 * F), 'ok');
    // The head's word of looked: the one a trim of 3 moves by 3, the hand's aside.
    const head = new Int32Array(s.memory.buffer, layoutOf(8, 8).stateAt, 128);
    const before = Array.from(head);
    s.space.trim(3);
    const moved = before.flatMap((word, at)=>(head[at] - word === 3 && at !== HAND ? [at] : []));
    assert.equal(moved.length, 1, `one word moved by the trim's looks: ${moved}`);
    assert.equal(head[moved[0]], s.space.figures().looked);
    head[moved[0]] = 2 ** 31 - 2;
    s.space.trim(3);
    assert.equal(s.space.figures().looked, 2 ** 31 + 1);
});
