/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run's spans and its runs: hundreds of large places in one run (the runs'
 * records are a page each, no cap); spans of a run of their own, lent, held on
 * by a borrower past their holder's gone; and one repair for a thread said gone
 * that holds spans in the small ranges, in spans `run.spans` placed, and in
 * spans opened by hand - with a borrower and a lender gone mid-lend - and for
 * one that died holding the small ranges' lock.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { createMemory, openMemory } from './memory.js';
import { createSpansMemory, openSpans, spansBytes } from './spans.js';

const MIB = 1 << 20;

/** The directory in a run's head, as its maker wrote it. @param {WebAssembly.Memory} memory */
const directoryOf = memory=>{
    const head = new Int32Array(memory.buffer, 0, 16);
    return JSON.parse(new TextDecoder().decode(new Uint8Array(memory.buffer)
        .slice(64, 64 + head[3])));
};

test('more than 256 large places in one run, given back, every page free again', async()=>{
    const run = await createMemory({ memory: { hot: 256 * MIB } });
    const free = run.figures().pages.free;
    const places = [];
    for (let n = 0; n < 600; n++)
    {
        places.push(run.place(300 * 1024));
    }
    assert.equal(run.figures().places.runs, 600);
    assert.equal(new Set(places).size, 600);
    for (const at of places)
    {
        run.give(at);
    }
    assert.deepEqual([run.figures().places.runs, run.figures().pages.free], [0, free]);
    run.close();
});

test('spans of a run of their own: placed and given by two threads, opened on the other from'
    + ' their place, given back with the run where they are the giver\'s alone', async()=>{
    const run = await createMemory({ memory: { hot: 64 * MIB } });
    const other = openMemory(run.memory);
    const free = run.figures().pages.free;
    const spans = run.spans(4 * MIB);
    assert.equal(run.figures().places.spans, 1);
    const theirs = other.spansAt(spans.memory.at);
    const one = spans.place(MIB);
    const two = theirs.place(MIB);
    assert.equal(spans.ownerOf(two), other.identity.id);
    assert.throws(()=>run.give(spans.memory.at), /hold spans of identity \d+: given back by them/);
    theirs.give(two);
    spans.place(512);
    run.give(spans.memory.at);
    assert.equal(spans.holds(one), true, 'a view kept reads its words, as any range given back');
    assert.deepEqual([run.figures().places.spans, run.figures().pages.free], [0, free]);
    assert.throws(()=>other.spansAt(spans.memory.at), /no spans placed at/);
    other.close();
    run.close();
});

test('one repair for a thread said gone: its spans in the small ranges, in spans run.spans placed'
    + ' and in spans opened by hand given back, a span lent to it returned, a span it lent kept by'
    + ' its borrower and the run held on for it', async()=>{
    const run = await createMemory({ memory: { hot: 64 * MIB }, threads: 8 });
    const gone = openMemory(run.memory);
    const borrower = openMemory(run.memory);
    const before = run.figures();
    // Spans placed through the memory, and spans opened by hand in a range of it.
    const placed = gone.spans(2 * MIB);
    const range = run.place(spansBytes({ bytes: MIB }));
    const byHand = openSpans(createSpansMemory({ bytes: MIB, memory: run.memory, at: range }),
        { identity: run.identity });
    const theirsByHand = openSpans(byHand.memory, { identity: gone.identity });
    // Its own in all three.
    const small = gone.place(1000);
    const inPlaced = placed.place(64 * 1024);
    const inHand = theirsByHand.place(64 * 1024);
    // Lent to it: run's span in the hand-opened spans.
    const lentToIt = byHand.place(4096);
    byHand.lend(lentToIt, gone.identity.id);
    // Lent by it, to a borrower that lives on.
    const lentByIt = placed.place(8192);
    placed.lend(lentByIt, borrower.identity.id);
    run.identities.gone(gone.identity.id);
    const after = run.figures();
    assert.equal(after.places.small.used, before.places.small.used, 'its small range back');
    const view = borrower.spansAt(placed.memory.at);
    assert.equal(view.holds(inPlaced), false, 'its span in run.spans back');
    assert.equal(byHand.holds(inHand), false, 'its span in the spans opened by hand back');
    assert.equal(byHand.holds(small), false);
    assert.deepEqual([byHand.ownerOf(lentToIt), byHand.lenderOf(lentToIt)],
        [run.identity.id, 0], 'the span lent to it returned to its lender');
    assert.deepEqual([view.ownerOf(lentByIt), view.lenderOf(lentByIt)],
        [borrower.identity.id, 0], 'the span it lent kept by its borrower');
    assert.equal(after.places.spans, 1, 'the run held on: a live thread holds a span of it');
    // The borrower gone too: nothing holds the run, given back at its gone.
    run.identities.gone(borrower.identity.id);
    assert.equal(run.figures().places.spans, 0);
    byHand.close();
    run.give(range);
    assert.equal(run.figures().pages.free, before.pages.free, 'every page back');
    run.close();
});

test('a thread gone holding the small ranges\' lock inside a place: the next place repairs it',
    async()=>{
        const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
        const dead = openMemory(run.memory);
        dead.place(600);
        const used = run.figures().places.small.used;
        const lock = new Int32Array(run.memory.buffer, directoryOf(run.memory).small.at, 16);
        // What a thread stopped inside a place leaves: the small ranges' lock its own.
        lock[3] = dead.identity.id;
        run.identities.fence(dead.identity.id);
        const at = run.place(100);
        assert.equal(lock[3], 0, 'the lock free');
        assert.equal(run.figures().places.small.used, used - 1024 + 512, 'its range given back'
            + ' by the repair on the way, this one placed');
        run.give(at);
        run.close();
    });
