/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A link opened by its place (`linkMemoryAt`): its shape read back from the
 * memory, each side open once at a time, its bells where they were handed to it, and a place where
 * no link lies, or one whose bells lie in another memory, refused.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { createDoorbell } from './bell.js';
import { WrongLayout } from './bytes.js';
import { createLinkMemory, linkBytes, linkMemoryAt, openLink } from './link.js';
import { createRingMemory, ringBytes } from './ring.js';

const AT = 4096;

test('a link made in a memory is opened by its place alone: the ends read back are the ends'
    + ' made, and the two sides call each other', async()=>{
    const shape = { capacity: 8192, words: 8, slots: 4, stash: 8192, gather: 20000 };
    const memory = new WebAssembly.Memory({ initial: 4, maximum: 64, shared: true });
    const made = createLinkMemory({ ...shape, memory, at: AT });
    const found = linkMemoryAt(memory, AT);
    for (const side of /** @type {const} */ (['a', 'b']))
    {
        const one = made[side];
        const two = found[side];
        assert.equal(two.side, one.side);
        assert.equal(two.memory, memory);
        assert.deepEqual([two.out.data.byteOffset, two.out.data.length, two.in.data.byteOffset],
            [one.out.data.byteOffset, one.out.data.length, one.in.data.byteOffset], side);
        assert.deepEqual([two.out.bell.index, two.out.roomBell?.index, two.in.bell.index],
            [one.out.bell.index, one.out.roomBell?.index, one.in.bell.index], `${side}'s bells`);
        assert.deepEqual([two.words.byteOffset, two.words.length],
            [one.words.byteOffset, one.words.length], `${side}'s words`);
        assert.deepEqual(two.lendOut, one.lendOut);
        assert.deepEqual(two.lendIn, one.lendIn);
        assert.deepEqual(two.gatherIn, one.gatherIn);
    }
    const a = openLink(found.a, { a: { plus: (/** @type {number} */ n)=>n + 1 } });
    const b = openLink(found.b,
        { b: { twice: (/** @type {number} */ n)=>2 * n,
            length: (/** @type {string} */ text)=>text.length } });
    const serving = [a.serve(), b.serve()];
    try
    {
        assert.equal(await b.call('a', 'plus', [41]), 42);
        assert.equal(await a.call('b', 'twice', [21]), 42);
        // A record longer than the ring's longest, gathered in the place read back.
        const long = 'x'.repeat(15000);
        assert.equal(await a.call('b', 'length', [long]), 15000);
        assert.throws(()=>openLink(linkMemoryAt(memory, AT).a), /side a is open already/,
            'a second opening of a side is refused while the first holds it');
    }
    finally
    {
        a.close();
        b.close();
        await Promise.allSettled(serving);
    }
});

test('one thread opens side a through one posted copy of the memory and side b through another:'
    + ' a blocking call of either serves the other in place, found by the side\'s number', ()=>{
    const memory = new WebAssembly.Memory({ initial: 4, maximum: 64, shared: true });
    createLinkMemory({ capacity: 4096, stash: 4096, memory, at: AT });
    // A copy as a message carries it: another object over the same memory.
    const [one, two] = [structuredClone(memory), structuredClone(memory)];
    assert.notEqual(one, two);
    const a = openLink(linkMemoryAt(one, AT).a, { a: { plus: (/** @type {number} */ n)=>n + 1 } });
    const b = openLink(linkMemoryAt(two, AT).b, { b: { twice: (/** @type {number} */ n)=>2 * n } });
    try
    {
        assert.equal(b.ask('a', 'plus', [41], 2000), 42);
        assert.equal(a.ask('b', 'twice', [21], 2000), 42);
    }
    finally
    {
        a.close();
        b.close();
    }
});

test('links whose sides are handed one bell are opened by their places: a thread asleep on that'
    + ' bell is woken by either', async()=>{
    const bytes = linkBytes({ capacity: 4096, stash: 4096 });
    const first = 65536 * 3;
    const memory = new WebAssembly.Memory({ initial: 4 + Math.ceil(2 * bytes / 65536), maximum: 64,
        shared: true });
    const bell = createDoorbell({ memory, at: first - 64 });
    const places = [first, first + bytes];
    places.forEach((at, k)=>createLinkMemory({ capacity: 4096, stash: 4096, memory, at,
        ...k === 0 ? { bellA: bell } : { bellB: bell } }));
    // As another thread has it: another object over the same memory.
    const theirs = structuredClone(memory);
    const here = [linkMemoryAt(memory, places[0]).a, linkMemoryAt(memory, places[1]).b]
        .map(end=>openLink(end, { here: { add: (/** @type {number} */ n)=>n + 1 } }));
    const there = [linkMemoryAt(theirs, places[0]).b, linkMemoryAt(theirs, places[1]).a]
        .map(end=>openLink(end));
    assert.deepEqual(here.map(link=>link.bell.memory.index), [bell.index, bell.index]);
    assert.notEqual(there[0].bell.memory.index, there[1].bell.memory.index,
        'the sides handed none have their own');
    for (const k of [0, 1])
    {
        const seen = here[0].bell.seen();
        const asleep = here[0].bell.waitAsync(seen, 5000);
        const answer = there[k].call('here', 'add', [41], 5000);
        assert.equal(await asleep, 'woke', `a record of link ${k} rings the one bell`);
        here.forEach(link=>link.pump());
        there[k].pump();
        assert.equal(await answer, 42);
    }
    [...here, ...there].forEach(link=>link.close());
});

test('a place with no link, or one whose bells lie elsewhere, is refused by name', ()=>{
    const memory = new SharedArrayBuffer(2 * linkBytes({ capacity: 4096 }) + AT);
    assert.throws(()=>linkMemoryAt(memory, AT), WrongLayout, 'zeros: no ring there');
    assert.throws(()=>linkMemoryAt(memory, 30), /a place of 30/);
    createRingMemory({ capacity: 4096, memory, at: AT });
    assert.throws(()=>linkMemoryAt(memory, AT), /not a link/, 'a ring alone is no link');
    // A link handed bells of another memory: they lie where no place of this one says.
    const bells = new SharedArrayBuffer(128);
    createLinkMemory({ capacity: 4096, memory, at: AT, bellA: createDoorbell({ memory: bells }),
        bellB: createDoorbell({ memory: bells, at: 64 }) });
    assert.throws(()=>linkMemoryAt(memory, AT), /bells of another memory/);
    createLinkMemory({ capacity: 4096, memory, at: AT });
    assert.equal(linkMemoryAt(memory, AT).a.out.data.length, 4096);
    // One whose range runs past the memory.
    const short = new SharedArrayBuffer(AT + ringBytes({ capacity: 4096 }) * 2 + 4096);
    new Uint8Array(short).set(new Uint8Array(memory, AT, short.byteLength - AT), AT);
    assert.throws(()=>linkMemoryAt(short, AT), WrongLayout);
});
