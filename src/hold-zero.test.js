/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Memory held and asked for zero (`hold(name, length, { zero: true })`): every byte is, whoever
 * had its pages before, and a page nobody ever had is not written for it, so it costs its process
 * nothing till its holder writes there.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from './test.fixture.js';
import { cacheOf } from './cache.fixture.js';
import { createMemory } from './memory.js';

const MIB = 1 << 20;
const PAGE = 65536;
const SMAPS = '/proc/self/smaps_rollup';

const bottle = async(options = {})=>{
    const run = await createMemory({ memory: { hot: 64 * MIB }, threads: 4 });
    const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, disk: null, ...options });
    return { run, keeper, reader: run.reader({ ...keeper.calls }) };
};
/** @param {Uint8Array | null} view @param {string} said */
const zeroIn = (view, said)=>{
    assert.ok(view !== null, said);
    assert.equal(view.findIndex(byte=>byte !== 0), -1, said);
    return view;
};
const resident = ()=>Number(/^Rss:\s+(\d+)/m.exec(readFileSync(SMAPS, 'utf8'))?.[1]) / 1024;

/** @param {number[]} of */
const median = of=>of.sort((a, b)=>a - b)[Math.floor(of.length / 2)];

test('memory held for zero that nobody had costs no resident page till it is written',
    { skip: !existsSync(SMAPS) && 'no smaps_rollup here' }, async()=>{
        const lengths = [4 * MIB, 2 * MIB, 3 * MIB, 6 * MIB];
        /** @type {{ held: number[], written: number[] }[]} */
        const cost = lengths.map(()=>({ held: [], written: [] }));
        /** @type {number[]} */
        const first = [];
        const runs = [];
        // What else the process takes meanwhile is counted too, near a MiB at times: the median of
        // five. Each run stands to the end, or its memory let go of would be counted off.
        for (let round = 0; round < 5; round++)
        {
            const { run, reader } = await bottle();
            runs.push(run);
            const before = resident();
            assert.ok(reader.hold('first', 4 * MIB, { zero: true }) !== null);
            first.push(resident() - before);
            // The segment, its lists and the code that places, there already.
            reader.hold('warm', PAGE, { zero: true });
            // In a segment beside others, in one it begins, and in one of its own.
            for (const [k, length] of lengths.entries())
            {
                const without = resident();
                const held = reader.hold(`held/${length}`, length, { zero: true });
                const after = resident();
                assert.ok(held !== null);
                cost[k].held.push(after - without);
                held.fill(1);
                cost[k].written.push(resident() - after);
            }
        }
        for (const [k, { held, written }] of cost.entries())
        {
            const mib = lengths[k] / MIB;
            assert.ok(median(held) < 0.8, `${held} MiB for ${mib}`);
            assert.ok(median(written) > mib * 0.8, 'the measure sees what is written');
        }
        // The first of a run: its segment is taken for it.
        assert.ok(median(first) < 2, `${first} MiB for the first, of 4 held`);
        runs.forEach(run=>run.close());
    });

test('memory held for zero over pages others had: every byte is zero', async()=>{
    const { run, keeper, reader } = await bottle();
    /** @type {[number, number][]} */
    const lengths = [[3 * MIB, 3 * MIB], [100, 5000], [PAGE, PAGE], [70_000, 200_000],
        [5 * MIB, 100], [9 * MIB, 12 * MIB], [20 * MIB, 18 * MIB]];
    for (const [first, then] of lengths)
    {
        for (const zero of [false, true])
        {
            const said = `${first} then ${then}, the first ${zero ? '' : 'not '}asked for zero`;
            const one = reader.hold('a', first, { zero });
            assert.ok(one !== null, said);
            zero && zeroIn(one, said);
            one.fill(0xee);
            reader.abandon('a');
            zeroIn(reader.hold('b', then, { zero: true }), said).fill(0xdd);
            reader.abandon('b');
        }
    }
    // Pages given back to the run, another's meanwhile, and taken again.
    const big = reader.hold('a', 6 * MIB, { zero: true });
    big?.fill(0xcc);
    const small = reader.hold('stays', PAGE, { zero: true });
    small?.fill(0xbb);
    reader.abandon('a');
    keeper.sweep();
    const taken = [];
    run.pages.want(run.pages.count);
    run.pages.waitRoom(run.pages.roomSeen(), 0);
    for (let one = run.pages.take(); one !== null; one = run.pages.take())
    {
        new Uint8Array(run.memory.buffer, one.page * PAGE, PAGE).fill(0xaa);
        taken.push(one.page);
    }
    taken.forEach(page=>run.pages.give(page));
    zeroIn(reader.hold('c', 6 * MIB, { zero: true }), 'pages of others between');
    assert.ok(small?.every(byte=>byte === 0xbb), 'what is held beside it is as it was');
    run.close();
});

test('pages clean and never written, given back and another\'s meanwhile, are not taken for clean',
    async()=>{
        const { run, keeper, reader } = await bottle();
        for (let round = 0; round < 6; round++)
        {
            const stays = reader.hold(`stays/${round}`, PAGE, { zero: true });
            stays?.fill(0xbb);
            // A gap before the block of 4 MiB, and one held and never written.
            zeroIn(reader.hold('a', 4 * MIB, { zero: true }), `round ${round}`);
            reader.abandon('a');
            keeper.sweep();
            run.pages.want(run.pages.count);
            run.pages.waitRoom(run.pages.roomSeen(), 0);
            const taken = [];
            for (let one = run.pages.take(); one !== null; one = run.pages.take())
            {
                new Uint8Array(run.memory.buffer, one.page * PAGE, PAGE).fill(0xaa);
                taken.push(one.page);
            }
            taken.forEach(page=>run.pages.give(page));
            zeroIn(reader.hold('b', 4 * MIB, { zero: true }), `round ${round}, again`);
            reader.abandon('b');
        }
        run.close();
    });

test('a keeper over an arena that says nothing of zero clears all it is asked to', async()=>{
    const { reader } = await cacheOf({ segmentBytes: MIB, budget: 8 * MIB });
    for (let round = 0; round < 3; round++)
    {
        zeroIn(reader.hold('a', 300_000, { zero: true }), `round ${round}`).fill(0xee);
        reader.abandon('a');
    }
});
