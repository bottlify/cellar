/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The cache's hit in the crate (`rust/src/cache.rs`) held to the one in JavaScript: a body entered
 * and left leaves the same words, a name is found where JavaScript finds it, and a thread reads
 * bodies while the keeper writes them anew, drops them and packs their names.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { randomOf } from './buddy-work.fixture.js';
import { plainEntering } from './cache-plain.js';
import { cacheOf } from './cache.fixture.js';
import { DONE } from './cache-codes.js';
import { memoryDisk } from './disk.fixture.js';
import { enteringOf } from './entering.js';
import { gateOver } from './kernel-ring.fixture.js';
import { PAGE_BYTES } from './pages.js';
import { HOT, RETIRED, R_LENGTH, R_OFFSET, R_STATE, reserveFlags, stateWord, viewIndex, wordPlace }
    from './shared.js';

/** Kept on the disk as it cools, not let go of. */
const ONLY_COPY = reserveFlags({ onlyCopy: true });

/** Bytes that are `n` each. @param {number} n @param {number} length */
const bodyOf = (n, length)=>new Uint8Array(length).fill(n);

/** A cache with a disk its bodies can go to. */
const cacheOnDisk = async()=>{
    const cache = await cacheOf({ budget: 1 << 20, disk: memoryDisk() });
    await cache.keeper.ready();
    return cache;
};

/** The memory grown by a page of the test's own. @param {WebAssembly.Memory} memory */
const pageOf = memory=>memory.grow(1) * PAGE_BYTES;

test('a body is entered and left by either side alike: the same answer and the same words, for'
    + ' records hot, on the disk, written anew while read and another name\'s', async()=>{
    const { keeper, reader, step } = await cacheOnDisk();
    const { shared } = keeper;
    const index = viewIndex(shared);
    const sides = [plainEntering(index), enteringOf(shared, index)];
    const random = randomOf(11);
    /** @type {Map<number, number>} */
    const answers = new Map();
    let retired = 0;
    for (let round = 0; round < 1500; round++)
    {
        const name = `body/${random(40)}`;
        switch (random(5))
        {
            case 0: case 1: case 2:
                reader.put(name, bodyOf(round & 255, 1 + random(3000)), ONLY_COPY);
                break;
            case 3: keeper.coolNow(name); break;
            default: reader.drop(name);
        }
        random(20) === 0 && step(1);
        const asked = `body/${random(40)}`;
        const id = index.find(asked);
        if (id < 0)
        {
            continue;
        }
        const words = index.cover(id);
        const nameAt = index.matched() + (random(10) === 0 ? 2 : 0);
        const epoch = index.epoch() - (random(10) === 0 ? 2 : 0);
        // A record its name left, this thread its last reader, now and then.
        const state = index.at(id) + R_STATE;
        const leaves = random(8) === 0 && words[state] === stateWord(HOT);
        const before = words.slice();
        /** @type {{ said: number, entered: Int32Array, left: Int32Array }[]} */
        const seen = [];
        for (const side of sides)
        {
            words.set(before);
            const said = side.enter(id, nameAt, asked.length, epoch);
            const entered = words.slice();
            if (said === DONE)
            {
                if (leaves)
                {
                    words[state] = stateWord(RETIRED, 1);
                }
                side.leave(id);
            }
            seen.push({ said, entered, left: words.slice() });
        }
        words.set(before);
        const [plain, crate] = seen;
        retired += leaves && plain.said === DONE ? 1 : 0;
        answers.set(plain.said, (answers.get(plain.said) ?? 0) + 1);
        assert.equal(crate.said, plain.said, `${round}: ${asked}`);
        for (const what of /** @type {const} */ (['entered', 'left']))
        {
            assert.ok(Buffer.compare(new Uint8Array(crate[what].buffer),
                new Uint8Array(plain[what].buffer)) === 0, `${round}: ${asked} ${what}`);
        }
    }
    assert.ok([0, 1, 2, 4].every(said=>(answers.get(said) ?? 0) > 50) && retired > 20,
        `${JSON.stringify([...answers])}, ${retired} retired`);
});

test('a name is found by its units in the memory where JavaScript finds it, at odd places and'
    + ' even, and one that is not there is none', async()=>{
    const { keeper, reader } = await cacheOnDisk();
    const { memory, root } = keeper.shared;
    const names = Array.from({ length: 300 }, (_, n)=>`${'x'.repeat(n % 7)}/имя/${n}`);
    names.forEach((name, n)=>assert.ok(reader.put(name, bodyOf(n & 255, 1 + n), ONLY_COPY)));
    assert.equal(keeper.coolNow(names[5]), true);
    reader.drop(names[6]);
    const at = pageOf(memory);
    const gate = gateOver(memory);
    const units = new Uint16Array(memory.buffer, at, 128);
    const out = (at + 1024) / 4;
    const words = new Int32Array(memory.buffer);
    const index = viewIndex(keeper.shared);
    /** @param {string} name */
    const look = name=>{
        units.set([...name].map(unit=>unit.charCodeAt(0)));
        return gate.gate_body(root / 4, at / 4, name.length, out, 1);
    };
    names.forEach((name, n)=>{
        const said = look(name);
        if (n === 5 || n === 6)
        {
            assert.equal(said, n === 5 ? -2 : -3, 'on the disk; dropped');
            return;
        }
        assert.equal(said, n & 255, name);
        const id = index.find(name);
        const base = index.at(id);
        assert.deepEqual([...words.subarray(out, out + 3)],
            [wordPlace(words[base + R_OFFSET]) / 512, words[base + R_LENGTH], id]);
    });
    assert.equal(look('not/there'), -1);
    assert.equal(look(''), -1);
    assert.equal(gate.gate_body(at / 4, at / 4, 1, out, 1), -9, 'no index');
});

test('a thread reads bodies by the crate while this one writes them anew, cools, drops and packs'
    + ' them: each it reads is the name\'s it asked for, and none is left entered', async()=>{
    const { keeper, reader, step } = await cacheOnDisk();
    const { memory, root } = keeper.shared;
    const NAMES = 24;
    const WORDS = 8;
    const name = (/** @type {number} */ n)=>`thread/${String(n).padStart(2, '0')}`;
    const at = pageOf(memory);
    for (let n = 0; n < NAMES; n++)
    {
        new Uint16Array(memory.buffer, at + n * WORDS * 4, name(n).length)
            .set([...name(n)].map(unit=>unit.charCodeAt(0)));
        reader.put(name(n), bodyOf(n, 700));
    }
    const stop = (at + 4096) / 4;
    const words = new Int32Array(memory.buffer);
    const worker = new Worker(new URL('./kernel-cache.worker.fixture.js', import.meta.url),
        { workerData: { memory, root, at, names: NAMES, words: WORDS, length: name(0).length,
            stop } });
    const end = { read: -1 };
    const ended = new Promise((resolve, reject)=>{
        worker.once('message', said=>{
            end.read = said;
            resolve(said);
        }).once('error', reject);
    });
    const random = randomOf(7);
    let changes = 0;
    const until = performance.now() + 20_000;
    while (end.read === -1 && performance.now() < until)
    {
        for (let k = 0; k < 50; k++, changes++)
        {
            const n = random(NAMES);
            random(12) === 0 ? reader.drop(name(n)) : random(6) === 0 ? keeper.coolNow(name(n))
                : reader.put(name(n), bodyOf(n, 1 + random(2000)), ONLY_COPY);
            // Names that come and go: the table grows and the names are packed.
            reader.put(`other/${changes}`, bodyOf(1, 16));
        }
        step(1);
        if (changes > 20_000)
        {
            Atomics.store(words, stop, 1);
        }
        await new Promise(resolve=>setImmediate(resolve));
    }
    await ended;
    await worker.terminate();
    assert.ok(end.read > 1000, `${end.read} read over ${changes} changes`);
    const index = viewIndex(keeper.shared);
    assert.ok(index.epoch() > 0, 'the names were packed meanwhile');
    for (let n = 0; n < NAMES; n++)
    {
        const id = index.find(name(n));
        assert.ok(id < 0 || (index.cover(id)[index.at(id) + R_STATE] & 0xffffff) === 0, name(n));
    }
});
