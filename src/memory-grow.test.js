/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A place grown in place (`run.grow`) in a 32-bit memory with no reserve: a run
 * over the free pages after it, its bytes kept and the new ones zeros; refused
 * where the pages after it are held, naming by whom; a small range inside its
 * block; and given back whole by a give or its holder's gone.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { createMemory, openMemory } from './memory.js';
import { NoRoom } from './reader.js';
import { LockHeld } from './identity.js';

const MIB = 1 << 20;

test('a run grows in place over the pages after it, in a 32-bit memory with no reserve: its bytes'
    + ' kept, the new ones zeros, every page back at its give', async()=>{
    const run = await createMemory({ memory: { hot: 64 * MIB } });
    assert.deepEqual([run.address, run.reserve], ['i32', 0]);
    const free = run.figures().pages.free;
    // A run given back with bytes in it, so the pages grown over hold old bytes.
    const old = run.place(4 * MIB);
    new Uint8Array(run.memory.buffer).fill(0xee, old, old + 4 * MIB);
    run.give(old);
    const at = run.place(MIB);
    assert.equal(at, old, 'the same pages again');
    new Uint8Array(run.memory.buffer).fill(7, at, at + MIB);
    assert.equal(run.grow(at, 3 * MIB + 5), at, 'grown where it lies');
    const bytes = new Uint8Array(run.memory.buffer);
    assert.ok(bytes.subarray(at, at + MIB).every(byte=>byte === 7), 'its bytes kept');
    assert.ok(bytes.subarray(at + MIB, at + 3 * MIB + 65536).every(byte=>byte === 0),
        'the new ones zeros');
    assert.equal(run.figures().places.runBytes, 3 * MIB + 65536);
    assert.equal(run.grow(at, MIB), at, 'shorter: nothing to do');
    run.give(at);
    assert.equal(run.figures().pages.free, free, 'every page back');
    run.close();
});

test('a run whose next pages are held is refused, NoRoom naming who holds them; only its holder'
    + ' grows it, and a place reaching does not grow', async()=>{
    const run = await createMemory({ memory: { hot: 64 * MIB, reserve: 4 * MIB } });
    const other = openMemory(run.memory);
    const a = run.place(MIB);
    const b = other.place(MIB);
    assert.equal(b, a + MIB, 'the next run, right after');
    assert.throws(()=>run.grow(a, 2 * MIB), e=>e instanceof NoRoom && e.reason === 'after'
        && e.message.startsWith('memory: no room for a place, 2097152 bytes: the room right'
            + ' after it is held')
        && e.message.includes(`page ${(a + MIB) / 65536} is a run of identity`
            + ` ${other.identity.id}'s`));
    assert.equal(run.figures().places.runBytes, 2 * MIB, 'nothing changed');
    assert.throws(()=>other.grow(a, 2 * MIB), /grown only by its holder/);
    const reaching = run.place(MIB, { reaching: true });
    assert.throws(()=>run.grow(reaching, 2 * MIB), /reaching or spans, which does not grow/);
    assert.throws(()=>run.grow(a + 65536, 2 * MIB), /no range placed at/);
    other.give(b);
    assert.equal(run.grow(a, 2 * MIB), a, 'grown once the pages are free');
    run.give(a);
    run.give(reaching);
    other.close();
    run.close();
});

test('a small range grows inside its block over free grains; past it, refused', async()=>{
    const run = await createMemory({ memory: { hot: 16 * MIB } });
    const used = run.figures().places.small.used;
    // Three grains, in a block of four.
    const at = run.place(1500);
    new Uint8Array(run.memory.buffer).fill(9, at, at + 1500);
    assert.equal(run.grow(at, 2048), at);
    const bytes = new Uint8Array(run.memory.buffer);
    assert.ok(bytes.subarray(at, at + 1500).every(byte=>byte === 9), 'its bytes kept');
    assert.ok(bytes.subarray(at + 1536, at + 2048).every(byte=>byte === 0), 'the new grain zeros');
    assert.throws(()=>run.grow(at, 2049), e=>e instanceof NoRoom && e.reason === 'after'
        && /lies in a block of 2048 bytes/.test(e.message));
    run.give(at);
    assert.equal(run.figures().places.small.used, used);
    run.close();
});

test('a run another thread grew is given back whole at its gone', async()=>{
    const run = await createMemory({ memory: { hot: 64 * MIB }, threads: 4 });
    const free = run.figures().pages.free;
    const other = openMemory(run.memory);
    const at = other.place(MIB);
    other.grow(at, 5 * MIB);
    run.identities.gone(other.identity.id);
    assert.equal(run.figures().pages.free, free);
    run.close();
});

test('a grow whose lock is refused gives back the pages it took: none left taken with no record,'
    + ' a place\'s the same', async()=>{
    const run = await createMemory({ memory: { hot: 64 * MIB } });
    const other = openMemory(run.memory);
    const at = run.place(MIB);
    const free = run.figures().pages.free;
    // The places' lock (the memory's head, word 7) held by a live opening that never lets
    // it go: the grow's lock is refused once its bound passes.
    const head = new Int32Array(run.memory.buffer, 0, 16);
    Atomics.store(head, 7, other.identity.id);
    assert.throws(()=>run.grow(at, 2 * MIB), LockHeld);
    assert.equal(run.figures().pages.free, free, 'the pages the grow took given back');
    assert.throws(()=>run.place(MIB), LockHeld);
    assert.equal(run.figures().pages.free, free, 'and a place\'s');
    Atomics.store(head, 7, 0);
    assert.equal(run.figures().places.runBytes, MIB, 'the run as it was');
    run.give(at);
    assert.equal(run.figures().pages.free, free + 16, 'every page back at its give');
    run.close();
});
