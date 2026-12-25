/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a shared segment takes as it grows for a body: the pages the body lies in. A body lies at
 * a power of two, and the pages in the gap before it stay the run's until a body wants them.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { bodyOf } from './cache.fixture.js';
import { createMemory } from './memory.js';

const KIB = 1024;
const MIB = 1024 * KIB;
const PAGE = 64 * KIB;
const SCREEN = 640 * 480 * 4;

/** @param {number} [hot] @param {import('./keeper.js').KeeperOptions} [options] */
const cacheOver = async(hot = 64 * MIB, options = {})=>{
    const run = await createMemory({ memory: { hot }, threads: 2 });
    const free = run.pages.free();
    const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, disk: null, coldAfterMs: 1e6,
        ...options });
    return { run, keeper, reader: run.reader({ ...keeper.calls }), free };
};
/** The segments' bytes are the pages placed as theirs, each once. @param {any} c */
const accounted = ({ run, keeper })=>{
    const f = keeper.figures();
    let placed = 0;
    for (let page = run.pages.first; page < run.pages.first + run.pages.count; page++)
    {
        placed += run.pages.holderOf(page).by === 'cache' ? PAGE : 0;
    }
    assert.equal(placed, f.segmentBytes + f.indexBytes, 'the account and the pages held');
    assert.equal(keeper.freeInsideBytes() + keeper.freeEndBytes() + keeper.holeBytes(),
        f.segmentBytes - f.placedBytes);
};

test('bodies larger than a page, each at its power of two, take the pages they lie in alone',
    async()=>{
        const { run, keeper, reader, free } = await cacheOver();
        for (let n = 0; n < 10; n++)
        {
            assert.ok(reader.put(`screen/${n}`, bodyOf(SCREEN, n)));
        }
        const { segmentBytes } = keeper.figures();
        assert.ok(segmentBytes <= 10 * (SCREEN + PAGE), `${segmentBytes / MIB} MiB for 11.7`);
        for (let n = 0; n < 10; n++)
        {
            assert.deepEqual(reader.with(`screen/${n}`, view=>view.slice()), bodyOf(SCREEN, n));
        }
        keeper.close();
        assert.equal(run.pages.free(), free, 'every page back, none twice');
        run.close();
    });

test('small bodies put after lie in the gaps, their pages taken as they come', async()=>{
    const { run, keeper, reader } = await cacheOver();
    reader.put('small', bodyOf(100, 1));
    reader.put('screen/0', bodyOf(SCREEN, 1));
    reader.put('screen/1', bodyOf(SCREEN, 2));
    const before = keeper.figures();
    for (let n = 0; n < 16; n++)
    {
        assert.ok(reader.put(`page/${n}`, bodyOf(PAGE, n)));
    }
    const after = keeper.figures();
    assert.equal(after.segments, before.segments, 'in the segment there is');
    assert.ok(after.segmentBytes - before.segmentBytes <= 16 * PAGE);
    for (let n = 0; n < 16; n++)
    {
        assert.deepEqual(reader.with(`page/${n}`, view=>view.slice()), bodyOf(PAGE, n));
    }
    run.close();
});

test('a page of another\'s in the gap stops no body past it, and none is placed on it', async()=>{
    const { run, keeper, reader } = await cacheOver();
    reader.put('small', bodyOf(100, 1));
    const first = /** @type {number} */ (reader.with('small', view=>view.byteOffset)) / PAGE;
    const its = Math.floor(first) + 5;
    assert.ok(run.pages.takeAt(its, 1), 'free yet');
    new Uint8Array(run.memory.buffer, its * PAGE, PAGE).fill(0xab);
    assert.ok(reader.put('large', bodyOf(3 * MIB, 2)));
    assert.equal(keeper.figures().segments, 1);
    for (let n = 0; n < 70; n++)
    {
        assert.ok(reader.put(`page/${n}`, bodyOf(PAGE, n)));
    }
    assert.ok(new Uint8Array(run.memory.buffer, its * PAGE, PAGE).every(b=>b === 0xab));
    for (let n = 0; n < 70; n++)
    {
        assert.deepEqual(reader.with(`page/${n}`, view=>view.slice()), bodyOf(PAGE, n));
    }
    run.close();
});

test('a segment stopped at a page of another\'s takes a body whose block lies past it',
    async()=>{
        const { run, keeper, reader } = await cacheOver();
        reader.put('small', bodyOf(100, 1));
        const base = /** @type {number} */ (reader.with('small', view=>view.byteOffset));
        const its = base / PAGE;
        // Where a body of two pages would lie.
        assert.ok(run.pages.takeAt(its + 2, 1));
        reader.put('stopped', bodyOf(2 * PAGE, 2));
        assert.equal(keeper.figures().segments, 2);
        reader.put('past', bodyOf(4 * PAGE, 3));
        assert.equal(reader.with('past', view=>view.byteOffset), base + 4 * PAGE);
        run.close();
    });

test('a body stopped past its gap is known to be by one look, a page of another\'s in the gap too',
    async()=>{
        const { run, keeper, reader } = await cacheOver();
        reader.put('small', bodyOf(100, 1));
        const its = /** @type {number} */ (reader.with('small', view=>view.byteOffset)) / PAGE;
        // The gap is of 32 pages, the body in the 17 after.
        assert.ok(run.pages.takeAt(its + 2, 1) && run.pages.takeAt(its + 40, 1));
        reader.put('again/0', bodyOf(MIB + PAGE, 4));
        const failed = keeper.figures().segmentFailures;
        assert.ok(failed > 0);
        reader.put('again/1', bodyOf(MIB + PAGE, 5));
        assert.equal(keeper.figures().segmentFailures, failed);
        run.close();
    });

test('a budget with room for a body\'s pages alone, its gap one page: it grows the segment',
    async()=>{
        const { run, keeper, reader } = await cacheOver(64 * MIB, { budget: 6 * PAGE });
        // Each in a block of four pages.
        assert.ok(reader.put('one', bodyOf(3 * PAGE, 1)));
        assert.ok(reader.put('two', bodyOf(3 * PAGE, 2)));
        assert.deepEqual([keeper.figures().hot, keeper.figures().segments], [2, 1]);
        run.close();
    });

test('a segment stopped farther on still takes a body where its reach ends', async()=>{
    const { run, keeper, reader } = await cacheOver();
    reader.put('small', bodyOf(100, 1));
    const base = /** @type {number} */ (reader.with('small', view=>view.byteOffset));
    reader.put('two', bodyOf(2 * PAGE, 2));
    assert.ok(run.pages.takeAt(base / PAGE + 9, 1));
    reader.put('stopped', bodyOf(8 * PAGE, 3));
    assert.equal(keeper.figures().segments, 2);
    reader.put('next', bodyOf(4 * PAGE, 4));
    assert.equal(reader.with('next', view=>view.byteOffset), base + 4 * PAGE);
    run.close();
});

test('a budget with room for a body and not for the gap before it holds the body', async()=>{
    const { run, keeper, reader } = await cacheOver(64 * MIB, { budget: 4 * MIB + 3 * PAGE });
    assert.ok(reader.put('small', bodyOf(100, 1)));
    assert.ok(reader.put('large', bodyOf(3 * MIB, 2)));
    assert.deepEqual([keeper.figures().gone, keeper.figures().hot], [0, 2], 'both');
    assert.equal(keeper.figures().segments, 1);
    run.close();
});

test('bodies of 1 to 4 MiB beside small ones, put, held and let go in any order, pages taken and'
    + ' given by another: every byte whole, the budget the pages held, all of them back',
async()=>{
    const tally = { met: 0, wanted: 0 };
    for (let seed = 1; seed <= 10; seed++)
    {
        let s = seed;
        const next = (/** @type {number} */ n)=>(s = Math.imul(s, 48271) >>> 1) % n;
        let clock = 0;
        const c = await cacheOver(48 * MIB, { now: ()=>clock, releaseAfterMs: 20 });
        const { run, keeper, reader, free } = c;
        /** By name, what its bytes begin and end with. @type {Map<string, [number, number, boolean]>} */
        const there = new Map();
        /** @type {Map<number, number>} */
        const others = new Map();
        for (let step = 0; step < 250; step++)
        {
            const roll = next(100);
            clock += next(8);
            const length = next(3) === 0 ? 1 + next(100_000) : MIB + next(3 * MIB);
            if (roll < 45)
            {
                const held = roll < 20;
                const name = `${held ? 'held' : 'body'}/${step}`;
                const view = held ? reader.hold(name, length) : reader.reserve(name, length);
                if (view !== null)
                {
                    view.fill(step & 0xff);
                    held || reader.commit(name);
                    there.set(name, [length, step & 0xff, held]);
                }
            }
            else if (roll < 75 && there.size > 0)
            {
                const name = [...there.keys()][next(there.size)];
                const entry = /** @type {[number, number, boolean]} */ (there.get(name));
                entry[2] ? reader.abandon(name) : keeper.drop(name);
                there.delete(name);
            }
            else if (roll < 88)
            {
                for (let n = next(60); n > 0; n--)
                {
                    const one = run.pages.take();
                    if (one !== null)
                    {
                        assert.ok(!others.has(one.page));
                        others.set(one.page, step & 0xff);
                        new Uint8Array(run.memory.buffer, one.page * PAGE, PAGE).fill(step & 0xff);
                    }
                }
            }
            else if (roll < 95)
            {
                for (const page of [...others.keys()].slice(0, next(80)))
                {
                    run.pages.give(page);
                    others.delete(page);
                }
            }
            else
            {
                next(2) === 0 ? keeper.sweep() : keeper.makeRoom((1 + next(40)) * PAGE);
            }
            accounted(c);
            for (const [name, [size, value, held]] of there)
            {
                if (held)
                {
                    continue;
                }
                const whole = reader.with(name, view=>view.length === size && view[0] === value
                    && view[size >>> 1] === value && view[size - 1] === value);
                // Gone for room, with no disk to go to.
                whole === undefined ? there.delete(name)
                    : assert.ok(whole, `${seed}:${step} ${name}`);
            }
            for (const [page, value] of others)
            {
                const view = new Uint8Array(run.memory.buffer, page * PAGE, PAGE);
                assert.ok(view[0] === value && view[PAGE - 1] === value,
                    `${seed}:${step}, ${page}`);
            }
        }
        const f = keeper.figures();
        tally.met += f.recallMet;
        tally.wanted += f.recalled;
        keeper.close();
        assert.equal(run.pages.free() + others.size, free, `${seed}: every page back`);
        run.close();
    }
    assert.ok(tally.wanted > 0 && tally.met > 0, JSON.stringify(tally));
});
