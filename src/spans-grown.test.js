/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Spans that grow (`run.spans(bytes, { most })`): one step of them taken at first, another as no
 * step has room, up to `most`; given back once empty a while, but for the first. Any thread places
 * in any step, and what one thread placed outlives the thread that took the step.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { createMemory, openMemory } from './memory.js';

const KIB = 1024;
const MIB = 1 << 20;
const F = 65536;

const grown = async(options = {}, hot = 64 * MIB)=>{
    const run = await createMemory({ memory: { hot }, threads: 4 });
    const free = run.pages.free();
    const spans = run.spans(MIB, { most: 16 * MIB, ...options });
    /** The pages the spans hold now. */
    const pages = ()=>free - run.pages.free();
    return { run, spans, free, pages };
};
const zeros = (/** @type {any} */ run, /** @type {number} */ at, /** @type {number} */ bytes)=>
    new Uint8Array(run.memory.buffer, at, bytes).every(byte=>byte === 0);

test('one step is taken as they are made, another as the last is nearly full, to the most asked:'
    + ' then a place is refused as ever', async()=>{
    const { run, spans, pages } = await grown({ most: 4 * MIB });
    assert.ok(pages() <= 17, `${pages()} pages at first`);
    assert.equal(spans.bytes, 4 * MIB);
    const places = new Set();
    let first = 0;
    for (;;)
    {
        const at = spans.placeIfRoom(64 * KIB);
        if (at < 0)
        {
            break;
        }
        assert.ok(zeros(run, at, 64 * KIB) && !places.has(at));
        new Uint8Array(run.memory.buffer, at, 64 * KIB).fill(0xee);
        places.add(at);
        first = places.size === 8 ? pages() : first;
    }
    assert.ok(first <= 17, 'half of the first step used takes no other');
    assert.equal(places.size, 64, 'all four steps full');
    assert.ok(pages() <= 4 * 17);
    assert.throws(()=>spans.place(64 * KIB), { name: 'NoRoom' });
    assert.equal(spans.figures().usedBytes, 4 * MIB);
    places.forEach(at=>spans.give(at));
    assert.equal(spans.figures().usedBytes, 0);
    assert.throws(()=>spans.give([...places][0]), RangeError);
    run.close();
});

test('the next step is had ahead, before the last is full: a place that finds it full already has'
    + ' the next', async()=>{
    const { spans, pages, run } = await grown();
    const one = pages();
    for (let n = 0; n < 12; n++)
    {
        spans.place(64 * KIB);
    }
    assert.equal(pages(), one);
    spans.place(64 * KIB);
    assert.ok(pages() > one, 'under a quarter left');
    const two = pages();
    for (let n = 0; n < 8; n++)
    {
        spans.place(64 * KIB);
    }
    assert.equal(pages(), two, 'and no more than one ahead');
    run.close();
});

test('a span larger than a step has one of its own, as long as it is; it is given back with it',
    async()=>{
        const { run, spans, pages } = await grown();
        const before = pages();
        const large = spans.place(3 * MIB + 5);
        assert.ok(zeros(run, large, 3 * MIB + 5));
        assert.ok(pages() - before <= 50, `${pages() - before} pages for 3 MiB`);
        assert.equal(spans.placeIfRoom(17 * MIB), -1);
        spans.give(large);
        assert.equal(spans.figures().usedBytes, 0);
        run.close();
    });

test('a step empty a while is given back, not at once and never the first; one used again stays',
    async()=>{
        let now = 1_000_000;
        const real = Date.now;
        Date.now = ()=>now;
        try
        {
            const { run, spans, pages } = await grown();
            const one = pages();
            const all = Array.from({ length: 40 }, ()=>spans.place(64 * KIB));
            const most = pages();
            all.forEach(at=>spans.give(at));
            spans.give(spans.place(64 * KIB));
            assert.equal(pages(), most, 'none at once');
            now += 2000;
            spans.give(spans.place(64 * KIB));
            assert.equal(pages(), most, 'nor within seconds');
            now += 4000;
            const kept = spans.place(64 * KIB);
            assert.equal(pages(), one, 'all but the first');
            // At once, with no call between to mend a list that named one given back.
            assert.equal(spans.figures().steps, 1);
            spans.give(kept);
            now += 60_000;
            spans.give(spans.place(64 * KIB));
            assert.equal(pages(), one);
            /** A look `ms` later, with nothing placed or given. @param {number} ms */
            const look = ms=>{
                now += ms;
                spans.giveIfPlaced(-1);
            };
            // Empty as well, the first stays, look after look.
            look(1000);
            look(4000);
            look(4000);
            assert.deepEqual([pages(), spans.figures().steps], [one, 1]);
            // Empty, used and empty again: its time begins anew.
            const twenty = ()=>Array.from({ length: 20 }, ()=>spans.place(64 * KIB));
            twenty().forEach(at=>spans.give(at));
            look(1000);
            const used = twenty();
            const withStep = pages();
            look(1000);
            used.forEach(at=>spans.give(at));
            look(1000);
            look(1500);
            assert.equal(pages(), withStep, 'empty since 1.5 s, not 3.5');
            look(2000);
            assert.equal(pages(), one);
            // One in use past the time stays, however long the others were empty.
            const again = Array.from({ length: 40 }, ()=>spans.place(64 * KIB));
            const last = /** @type {number} */ (again.pop());
            again.forEach(at=>spans.give(at));
            // Seen empty at the next look, given back at one some seconds on.
            now += 10_000;
            spans.give(spans.place(64 * KIB));
            now += 4000;
            spans.give(spans.place(64 * KIB));
            assert.ok(pages() > one && pages() < most);
            assert.ok(zeros(run, last, 64 * KIB));
            spans.give(last);
            run.close();
        }
        finally
        {
            Date.now = real;
        }
    });

test('no page for another step: the spans are full, and have a step again once there is',
    async()=>{
        const { run, spans } = await grown({}, 16 * MIB);
        const rest = [];
        for (let one = run.pages.take(); one !== null; one = run.pages.take())
        {
            run.pages.placed(one.page);
            rest.push(one.page);
        }
        let placed = 0;
        while (spans.placeIfRoom(64 * KIB) >= 0)
        {
            placed++;
        }
        assert.equal(placed, 16);
        assert.throws(()=>spans.place(64 * KIB), { name: 'NoRoom' });
        rest.forEach(page=>{
            run.pages.retake(page);
            run.pages.give(page);
        });
        assert.ok(spans.place(64 * KIB) > 0);
        run.close();
    });

test('another thread\'s opening places in every step and takes steps of its own; what it holds'
    + ' outlives the first thread, and all goes with the last', async()=>{
    const { run, spans, free } = await grown();
    const other = openMemory(run.memory);
    const theirs = other.spansAt(spans.memory.at);
    assert.equal(theirs.bytes, 16 * MIB);
    const mine = Array.from({ length: 20 }, ()=>spans.place(64 * KIB));
    const held = Array.from({ length: 40 }, ()=>theirs.place(64 * KIB));
    held.forEach((at, n)=>new Uint8Array(run.memory.buffer, at, 64 * KIB).fill(n + 1));
    assert.equal(new Set([...mine, ...held]).size, 60);
    assert.deepEqual([...spans.owners()].sort(), [run.identity.id, other.identity.id].sort());
    assert.throws(()=>run.give(spans.memory.at), RangeError, 'another holds spans of them');
    // A step is theirs to give back, not a caller's who reads whose its page is.
    const step = run.pages.first + run.pages.holderOf(Math.floor(held[39] / F)).id - 2;
    assert.throws(()=>run.give(step * F), /a step of spans/);
    // The first thread gone: its spans go, the other's stay where they are.
    other.identities.gone(run.identity.id);
    assert.deepEqual([...theirs.owners()], [other.identity.id]);
    held.forEach((at, n)=>assert.ok(new Uint8Array(other.memory.buffer, at, 64 * KIB)
        .every(byte=>byte === n + 1)));
    const more = Array.from({ length: 30 }, ()=>theirs.place(64 * KIB));
    [...held, ...more].forEach(at=>theirs.give(at));
    other.give(spans.memory.at);
    assert.equal(other.pages.free(), free);
    other.close();
});

test('a span lent, grown and taken back lies in whichever step it was placed', async()=>{
    const { run, spans } = await grown();
    const other = openMemory(run.memory);
    const theirs = other.spansAt(spans.memory.at);
    const places = Array.from({ length: 30 }, ()=>spans.place(40 * KIB));
    const at = places[29];
    assert.equal(spans.grow(at, 60 * KIB), at);
    spans.lend(at, other.identity.id);
    assert.ok([...theirs.owners()].includes(other.identity.id));
    spans.takeBack(at);
    assert.deepEqual([...spans.owners()], [run.identity.id]);
    assert.throws(()=>spans.grow(at, 2 * MIB), { name: 'NoRoom' });
    other.close();
    run.close();
});

test('spans grown bear their name in every step', async()=>{
    const { run, spans } = await grown({ name: 'sound' });
    const places = Array.from({ length: 40 }, ()=>spans.place(64 * KIB));
    assert.ok(places.every(at=>run.pages.holderOf(Math.floor(at / F)).name === 'sound'));
    run.close();
});

test('a full run, a thread that may not wait: a place that needs a step is refused at once, and the'
    + ' step is made for it meanwhile and kept', async()=>{
    const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
    const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, disk: null });
    const reader = run.reader({ ...keeper.calls });
    const spans = run.spans(MIB, { most: 16 * MIB });
    let n = 0;
    while (run.pages.free() > 2 && reader.put(`body/${n}`, new Uint8Array(16_000)))
    {
        n++;
    }
    const wait = Atomics.wait;
    Atomics.wait = ()=>{
        throw new TypeError('Atomics.wait cannot be called in this context');
    };
    try
    {
        let placed = 0;
        while (spans.placeIfRoom(64 * KIB) >= 0)
        {
            placed++;
        }
        assert.equal(placed, 16, 'the first step');
        // The keeper's turn of the event loop: it answers the ask left standing.
        // Asked again till it has: on a busy machine that is no 20 ms.
        for (const until = performance.now() + 5000; spans.placeIfRoom(64 * KIB) < 0;)
        {
            assert.ok(performance.now() < until, 'no step made in 5 s');
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        for (let more = 1; more < 12; more++)
        {
            assert.ok(spans.placeIfRoom(64 * KIB) > 0, `${more} in the step made`);
        }
    }
    finally
    {
        Atomics.wait = wait;
    }
    run.close();
});

test('a place, a give and a look at a span of the second step make the clock\'s two numbers alone',
    async()=>{
        const { run, spans } = await grown();
        for (let k = 0; k < 20; k++)
        {
            spans.place(64 * KIB);
        }
        assert.ok(spans.figures().steps >= 2);
        const made = await bytesPerCall(()=>{
            const at = spans.placeIfRoom(16 * KIB);
            spans.holds(at);
            spans.ownerOf(at);
            spans.give(at);
        }, { calls: 40_000 });
        // `Date.now` answers a number of 16 bytes, read once a place and once a give.
        assert.ok(made < 33, `${made} bytes a call: ${allocatedWhere()}`);
        run.close();
    });

test('with `step`, a page at first, each run as long as all before it up to the longest, and every'
    + ' run filled to its last page', async()=>{
    const other = await createMemory({ memory: { hot: 64 * MIB }, threads: 4 });
    const free = other.pages.free();
    const had = ()=>free - other.pages.free();
    const grows = other.spans(1, { most: 8 * MIB, step: 4 * F });
    assert.equal(had(), 1);
    assert.equal(grows.figures().bytes, 63_488);
    // What another thread opens reads how they grow as well.
    const same = other.spansAt(grows.memory.at ?? 0);
    const places = [];
    const seen = [had()];
    for (let n = 0; n < 300; n++)
    {
        places.push((n % 2 === 0 ? grows : same).place(4096));
        had() !== seen[seen.length - 1] && seen.push(had());
    }
    assert.deepEqual(seen.slice(0, 5), [1, 2, 4, 8, 12]);
    const { steps, bytes } = grows.figures();
    assert.ok(bytes / (had() * F) > 0.96, `${bytes} bytes in ${had()} pages, ${steps} steps`);
    assert.equal(new Set(places).size, 300);
    // One longer than a step has a run of its own, filled too.
    const before = had();
    grows.place(MIB);
    assert.ok(had() - before <= 17 + 4, `${had() - before} pages for 1 MiB`);
    // To the most asked and not past it.
    while (grows.placeIfRoom(4096) >= 0);
    assert.ok(grows.figures().bytes <= 8 * MIB && grows.figures().bytes > 8 * MIB - F);
    assert.throws(()=>other.spans(1, { step: F }), RangeError);
    assert.throws(()=>other.spans(1, { most: MIB, step: F + 1 }), RangeError);
    other.close();
});

test('a step where another lay before, of as many pages laid out otherwise, gives nothing twice',
    async()=>{
        let now = 1_000_000;
        const real = Date.now;
        Date.now = ()=>now;
        try
        {
            const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
            const spans = run.spans(256 * KIB, { most: 16 * MIB });
            spans.place(200 * KIB);
            // A step of its own, five pages, its lists for 512 KiB; then given back.
            const large = spans.place(256 * KIB + 512);
            const page = Math.floor(large / F);
            spans.give(large);
            for (let looks = 0; looks < 6; looks++)
            {
                now += 2000;
                spans.giveIfPlaced(-1);
            }
            assert.equal(spans.figures().steps, 1);
            // Steps of 256 KiB, five pages each, one of them there.
            const bytes = ()=>new Uint8Array(run.memory.buffer);
            const placed = Array.from({ length: 400 }, (_, k)=>{
                const at = spans.place(5000);
                bytes().fill(k % 250 + 1, at, at + 5000);
                return at;
            });
            assert.ok(placed.some(at=>Math.floor(at / F) === page), 'one lies where the first did');
            assert.equal(new Set(placed).size, placed.length);
            placed.forEach((at, k)=>assert.ok(bytes().subarray(at, at + 5000)
                .every(byte=>byte === k % 250 + 1), `span ${k} written over`));
            placed.forEach(at=>spans.give(at));
            run.close();
        }
        finally
        {
            Date.now = real;
        }
    });
