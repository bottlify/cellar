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
import { openIdentities } from './identity.js';
import { newMemory } from './memory64.js';
import { PAGE_BYTES, openPages, pageArena } from './pages.js';
import { HOT, H_NAMES_EPOCH, RETIRED, R_LENGTH, R_OFFSET, R_STATE, reserveFlags, stateWord,
    viewIndex, wordPlace } from './shared.js';

/** Kept on the disk as it cools, not let go of. */
const ONLY_COPY = reserveFlags({ onlyCopy: true });

/** Bytes that are `n` each. @param {number} n @param {number} length */
const bodyOf = (n, length)=>new Uint8Array(length).fill(n);

/**
 * A cache with a disk its bodies can go to: `from` the word its memory is compared from, `own` the
 * byte of a page that is the test's. Or of a memory64, every page the cache has past 4 GiB.
 *
 * @param {boolean} wide
 */
const cacheOnDisk = async wide=>{
    const options = { budget: 1 << 20, disk: memoryDisk() };
    if (!wide)
    {
        const cache = await cacheOf(options);
        await cache.keeper.ready();
        return { ...cache, from: 0, own: cache.keeper.shared.memory.grow(1) * PAGE_BYTES };
    }
    const first = 65536 + 2;
    const count = 64;
    const { memory } = newMemory({ bytes: (first + count) * PAGE_BYTES,
        most: (first + count) * PAGE_BYTES });
    const pages = openPages({ memory, at: 0, first, count, identity: openIdentities({ memory,
        at: PAGE_BYTES / 2, count: 4 }).join() });
    const cache = await cacheOf({ ...options, memory: pageArena(memory, pages) });
    await cache.keeper.ready();
    return { ...cache, from: first * PAGE_BYTES / 4, own: PAGE_BYTES };
};

for (const wide of [false, true])
{
    const where = wide ? ', past 4 GiB of a memory64' : '';
    test('a body is entered and left by either side alike: the same answer and the same words, for'
    + ` records hot, on the disk, written anew while read and another name's${where}`, async()=>{
        const { keeper, reader, step, from } = await cacheOnDisk(wide);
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
            const all = index.cover(id);
            const words = all.subarray(from);
            const nameAt = index.matched() + (random(10) === 0 ? 2 : 0);
            const epoch = index.epoch() - (random(10) === 0 ? 2 : 0);
            // A record its name left, this thread its last reader, now and then.
            const state = index.at(id) + R_STATE - from;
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
    + ` even, and one that is not there is none${where}`, async()=>{
        const { keeper, reader, own: at } = await cacheOnDisk(wide);
        const { memory, root } = keeper.shared;
        const names = Array.from({ length: 300 }, (_, n)=>`${'x'.repeat(n % 7)}/имя/${n}`);
        names.forEach((name, n)=>assert.ok(reader.put(name, bodyOf(n & 255, 1 + n), ONLY_COPY)));
        assert.equal(keeper.coolNow(names[5]), true);
        reader.drop(names[6]);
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

    test('a thread reads bodies by the crate while this one writes them anew, cools, drops and'
    + ` packs them: each it reads is its name's own, none left inside${where}`, async()=>{
        const { keeper, reader, step, own: at } = await cacheOnDisk(wide);
        const { memory, root } = keeper.shared;
        // The first of them stay as they were put, and none of these is ever missed: each lies past
        // a long name that goes later, so that the names packed then move it.
        const STEADY = 12;
        const NAMES = 32;
        const WORDS = 8;
        const gap = (/** @type {number} */ n)=>`gap/${n}/${'wide'.repeat(200)}`;
        const name = (/** @type {number} */ n)=>`thread/${String(n).padStart(2, '0')}`;
        for (let n = 0; n < NAMES; n++)
        {
            new Uint16Array(memory.buffer, at + n * WORDS * 4, name(n).length)
                .set([...name(n)].map(unit=>unit.charCodeAt(0)));
            n < STEADY && reader.put(gap(n), bodyOf(1, 16));
            reader.put(name(n), bodyOf(n, 700), ONLY_COPY);
        }
        const stop = (at + 4096) / 4;
        const words = new Int32Array(memory.buffer);
        const worker = new Worker(new URL('./kernel-cache.worker.fixture.js', import.meta.url),
            { workerData: { memory, root, at, names: NAMES, words: WORDS, length: name(0).length,
                steady: STEADY, stop } });
        const end = { read: -1 };
        const ended = new Promise((resolve, reject)=>{
            worker.once('message', said=>{
                end.read = said;
                resolve(said);
            }).once('error', reject);
        });
        const random = randomOf(7);
        let changes = 0;
        let gone = 0;
        const until = performance.now() + 20_000;
        while (end.read === -1 && performance.now() < until)
        {
            for (let k = 0; k < 50; k++, changes++)
            {
                const n = STEADY + random(NAMES - STEADY);
                random(12) === 0 ? reader.drop(name(n)) : random(6) === 0 ? keeper.coolNow(name(n))
                    : reader.put(name(n), bodyOf(n, 1 + random(2000)), ONLY_COPY);
                // Names that come and go: the table grows and the names are packed.
                reader.put(`other/${changes}/${'long'.repeat(40)}`, bodyOf(1, 16));
                reader.drop(`other/${changes - 20}/${'long'.repeat(40)}`);
            }
            step(1);
            if (changes > 1500 * (gone + 1) && gone < STEADY)
            {
                reader.drop(gap(gone++));
            }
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
        assert.ok(index.epoch() > 20, `the names were packed ${index.epoch() / 2} times meanwhile`);
        for (let n = 0; n < NAMES; n++)
        {
            const id = index.find(name(n));
            const readers = id < 0 ? 0 : index.cover(id)[index.at(id) + R_STATE] & 0xffffff;
            assert.equal(readers, 0, name(n));
        }
    });

    test(`a name looked up while the names are packed is looked up again, not missed${where}`,
        async()=>{
            const { keeper, reader, own: at } = await cacheOnDisk(wide);
            const { memory, root } = keeper.shared;
            // So long that a look at it takes longer than the packing made here.
            const long = 'n'.repeat(30_000);
            assert.ok(reader.put(long, bodyOf(0, 16)));
            new Uint16Array(memory.buffer, at, long.length).fill(long.charCodeAt(0));
            const index = viewIndex(keeper.shared);
            const last = index.nameAt(index.find(long)) + long.length - 1;
            const all = new Int32Array(memory.buffer);
            const stop = at / 4 + PAGE_BYTES / 4 - 1;
            const worker = new Worker(new URL('./kernel-cache.worker.fixture.js', import.meta.url),
                { workerData: { memory, root, at, names: 1, words: 1, length: long.length,
                    steady: 1, looks: 20, stop } });
            const ended = new Promise((resolve, reject)=>
                worker.once('message', resolve).once('error', reject));
            await new Promise(resolve=>worker.once('online', resolve));
            const until = performance.now() + 1500;
            let packs = 0;
            while (performance.now() < until)
            {
                // As the keeper packs them: the epoch odd, the name not where it was, then there.
                Atomics.add(index.header, H_NAMES_EPOCH, 1);
                index.names[last] = 0;
                for (const from = performance.now(); performance.now() - from < 0.02;)
                {
                    // Long enough for a look under way to come to the name's end.
                }
                index.names[last] = long.charCodeAt(0);
                Atomics.add(index.header, H_NAMES_EPOCH, 1);
                for (const from = performance.now(); performance.now() - from < 0.05;)
                {
                    // And for another to begin.
                }
                packs++;
            }
            Atomics.store(all, stop, 1);
            assert.ok(/** @type {number} */ (await ended) >= 0 && packs > 1000,
                `${await ended} over ${packs} packings`);
            await worker.terminate();
        });
}
