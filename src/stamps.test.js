/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { STAMPS_CLOCK_WORD, createStampsTable, openStampsTable, stampsTableBytes }
    from './stamps.js';
import { WrongLayout } from './bytes.js';

const KIB = 1024;
const MIB = 1024 * KIB;

/** Stamps over `pages` pages in a buffer of their own, placed at 128. @param {number} pages */
const plain = pages=>{
    const memory = new SharedArrayBuffer(128 + stampsTableBytes({ pages }));
    return openStampsTable(createStampsTable({ pages, memory, at: 128 }));
};

/** What a watcher's take lists. @param {{ pages: number, take: (into: number[]) => number }} watcher */
const taken = watcher=>{
    const into = new Array(watcher.pages).fill(-1);
    return into.slice(0, watcher.take(into));
};

test('a mark stamps every page it touches, across page and block edges; a take lists each once',
    ()=>{
        const stamps = plain(1024);
        const all = stamps.watch(0, 1024 * 4 * KIB);
        assert.equal(all.pages, 1024);
        assert.deepEqual(taken(all), [], 'nothing marked');
        stamps.mark(4095, 2);
        assert.deepEqual(taken(all), [0, 1], 'two bytes over a page edge');
        assert.deepEqual(taken(all), [], 'listed once');
        stamps.mark(64 * KIB - 1, 1);
        stamps.mark(64 * KIB, 1);
        assert.deepEqual(taken(all), [15, 16], 'a block\'s last page and the next one\'s first');
        stamps.mark(60 * KIB, 136 * KIB);
        assert.deepEqual(taken(all), Array.from({ length: 34 }, (_, i)=>15 + i),
            'one mark over three blocks');
        stamps.mark(8 * KIB, 0);
        assert.deepEqual(taken(all), [], 'a mark of no bytes stamps nothing');
        stamps.mark(1023 * 4 * KIB, 4 * KIB);
        assert.deepEqual(taken(all), [1023], 'the last page');
        const part = stamps.watch(20 * KIB, 50 * KIB);
        assert.equal(part.pages, 13, 'pages 5 to 17');
        stamps.mark(0, 4 * MIB);
        assert.deepEqual(taken(part), Array.from({ length: 13 }, (_, i)=>5 + i),
            'only the pages it watches');
        assert.throws(()=>stamps.mark(4 * MIB - 1, 2), /past the 1024 pages they cover/);
        assert.throws(()=>stamps.mark(-1, 1), RangeError);
        assert.throws(()=>stamps.watch(0, 0), /a watch of no bytes/);
        assert.throws(()=>part.take(new Array(12)), /up to 13 pages into 12/);
    });

test('over tops and regions: seeded marks and watchers of any span list what a model of them does',
    ()=>{
        // 2^15 pages: two 64 MiB regions, 32 tops of 4 MiB, a mark or watch over any of them.
        const pages = 2 ** 15;
        const stamps = plain(pages);
        let state = 0x2545f491;
        const next = ()=>{
            state ^= state << 13;
            state ^= state >>> 17;
            state ^= state << 5;
            return state >>> 0;
        };
        /** A span of pages from a byte: a page now and then, a reach over edges else. */
        const span = ()=>{
            const address = next() % (pages * 4 * KIB);
            const most = [1, 4 * KIB, 70 * KIB, 5 * MIB, 70 * MIB][next() % 5];
            return { address, length: 1 + next() % Math.min(most, pages * 4 * KIB - address) };
        };
        const watchers = Array.from({ length: 6 }, ()=>{
            const { address, length } = span();
            const watcher = stamps.watch(address, length);
            const first = Math.floor(address / (4 * KIB));
            taken(watcher);
            return { watcher, first, last: Math.floor((address + length - 1) / (4 * KIB)),
                marked: new Set() };
        });
        for (let round = 0; round < 400; round++)
        {
            for (let k = next() % 4; k > 0; k--)
            {
                const { address, length } = span();
                stamps.mark(address, length);
                for (const one of watchers)
                {
                    const from = Math.max(one.first, Math.floor(address / (4 * KIB)));
                    const to = Math.min(one.last, Math.floor((address + length - 1) / (4 * KIB)));
                    for (let page = from; page <= to; page++)
                    {
                        one.marked.add(page);
                    }
                }
            }
            const one = watchers[next() % watchers.length];
            assert.deepEqual(taken(one.watcher), [...one.marked].sort((a, b)=>a - b),
                `round ${round}`);
            one.marked.clear();
        }
    });

test('two watchers at different points: each lists what was marked since its own last take', ()=>{
    const stamps = plain(64);
    const one = stamps.watch(0, 64 * 4 * KIB);
    stamps.mark(0, 1);
    const two = stamps.watch(0, 64 * 4 * KIB);
    stamps.mark(5 * 4 * KIB, 1);
    assert.deepEqual(taken(one), [0, 5]);
    stamps.mark(40 * 4 * KIB, 1);
    // `two` was made after page 0's mark, at the clock that mark stamped: a mark just
    // before a watch may be listed by its first take, never one after it missed.
    const first = taken(two);
    assert.deepEqual(first.filter(page=>page !== 0), [5, 40]);
    assert.deepEqual(taken(one), [40]);
    assert.deepEqual(taken(two), []);
    stamps.mark(5 * 4 * KIB, 1);
    assert.deepEqual(taken(two), [5]);
    assert.deepEqual(taken(one), [5]);
    // A watcher opened on another opening of the same memory sees the same stamps.
    const again = openStampsTable(stamps.memory).watch(0, 64 * 4 * KIB);
    stamps.mark(63 * 4 * KIB, 1);
    assert.deepEqual(taken(again), [63]);
});

test('across the clock\'s wrap and its window: nothing marked is missed, nothing old is listed',
    ()=>{
        const memory = new SharedArrayBuffer(stampsTableBytes({ pages: 64 }));
        const stamps = openStampsTable(createStampsTable({ pages: 64, memory, at: 0 }));
        const clock = new Int32Array(memory, 0, 16);
        const range = 64 * 4 * KIB;
        // A clock moved by hand as takes would have moved it, with nothing marked between.
        Atomics.store(clock, STAMPS_CLOCK_WORD, 2 ** 31);
        const old = stamps.watch(0, range);
        // Near 2^32: the takes below move the clock through 0, which it skips.
        Atomics.store(clock, STAMPS_CLOCK_WORD, -3);
        const watcher = stamps.watch(0, range);
        const seen = [];
        for (let k = 0; k < 6; k++)
        {
            stamps.mark((k % 4) * 4 * KIB, 1);
            seen.push(taken(watcher));
        }
        assert.deepEqual(seen, [[0], [1], [2], [3], [0], [1]], 'one page a take, through 0');
        assert.notEqual(Atomics.load(clock, STAMPS_CLOCK_WORD), 0);
        assert.deepEqual(taken(watcher), []);
        // A watcher whose last look is a window behind: every page, nothing lost.
        assert.equal(taken(old).length, 64);
        assert.deepEqual(taken(old), []);
        // Onto a multiple of 2^29: stamps more than 2^29 behind raised to it, so none
        // is ever read as new past half the clock's turn.
        stamps.mark(10 * 4 * KIB, 1);
        Atomics.store(clock, STAMPS_CLOCK_WORD, 2 ** 29 - 1);
        const late = stamps.watch(0, range);
        stamps.mark(20 * 4 * KIB, 1);
        assert.deepEqual(taken(late), [20], 'the take that raised them lists only the new');
        Atomics.store(clock, STAMPS_CLOCK_WORD, 2 ** 29 + 2 ** 28);
        assert.deepEqual(taken(late), [], 'raised stamps stay old as the clock moves on');
        Atomics.store(clock, STAMPS_CLOCK_WORD, 2 ** 30 - 1);
        stamps.mark(30 * 4 * KIB, 1);
        assert.deepEqual(taken(late), [30], 'the next window\'s take: the new alone');
        Atomics.store(clock, STAMPS_CLOCK_WORD, 2 ** 30 + 2 ** 29 - 1);
        assert.deepEqual(taken(late), [], 'stamps 2^30 behind, raised twice, still old');
        assert.equal(taken(watcher).length, 64, 'a watcher a window behind lists all');
    });

test('a watcher asleep through whole clock turns lists its range once, even at the same tick',
    ()=>{
        const memory = new SharedArrayBuffer(stampsTableBytes({ pages: 4 }));
        const stamps = openStampsTable(createStampsTable({ pages: 4, memory, at: 0 }));
        const clock = new Int32Array(memory, 0, 16);
        const other = openStampsTable(stamps.memory).watch(0, 4 * 4096);
        for (const turns of [1, 2])
        {
            const start = Atomics.load(clock, STAMPS_CLOCK_WORD);
            const asleep = stamps.watch(4096, 2 * 4096);
            stamps.mark(8192, 1);
            // Skip only the plain ticks between window maintenance calls.
            for (let edge = 1; edge <= 8 * turns; edge++)
            {
                Atomics.store(clock, STAMPS_CLOCK_WORD, edge * 2 ** 29 - 1);
                taken(other);
            }
            Atomics.store(clock, STAMPS_CLOCK_WORD, start);
            assert.deepEqual(taken(asleep), [1, 2]);
            assert.deepEqual(taken(asleep), []);
            stamps.mark(4096, 1);
            assert.deepEqual(taken(asleep), [1]);
        }
    });

test('a take that moves the clock onto a window\'s edge keeps a stamp a racing take and mark'
    + ' put past it', ()=>{
    const memory = new SharedArrayBuffer(stampsTableBytes({ pages: 64 }));
    const stamps = openStampsTable(createStampsTable({ pages: 64, memory, at: 0 }));
    const clock = new Int32Array(memory, 0, 16);
    Atomics.store(clock, STAMPS_CLOCK_WORD, 2 ** 29 - 1);
    const edge = stamps.watch(0, 64 * 4 * KIB);
    const racing = stamps.watch(0, 64 * 4 * KIB);
    // The interleaving forced: right after the edge take's add moves the clock onto
    // 2^29, before it raises the old stamps, another watcher takes and a page is
    // marked at 2^29 + 1.
    const add = Atomics.add;
    let raced = false;
    /** @type {any} */ (Atomics).add = (/** @type {Int32Array} */ words, /** @type {number} */ index)=>{
        const was = add(words, index, 1);
        if (!raced && was === 2 ** 29 - 1)
        {
            raced = true;
            assert.deepEqual(taken(racing), []);
            stamps.mark(7 * 4 * KIB, 1);
        }
        return was;
    };
    try
    {
        assert.deepEqual(taken(edge), [7], 'the edge take looks after the mark');
    }
    finally
    {
        Atomics.add = add;
    }
    assert.ok(raced, 'the race was forced');
    assert.equal(Atomics.load(clock, STAMPS_CLOCK_WORD), 2 ** 29 + 1);
    assert.deepEqual(taken(racing), [7], 'the mark past the edge take\'s clock is kept');
});

test('a clock with no window count cannot be opened by a watcher', ()=>{
    const memory = new SharedArrayBuffer(stampsTableBytes({ pages: 8 }));
    const range = createStampsTable({ memory, at: 0, pages: 8 });
    const head = new Int32Array(memory);
    head[0] = 0x53544d02;
    assert.throws(()=>openStampsTable(range), WrongLayout);
    assert.equal(head[0], 0x53544d02);
});
