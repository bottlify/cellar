/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A ring's side in the crate (`rust/src/ring.rs`) held to the one in JavaScript: the same words
 * after every step, and two threads with a side each, asleep till the other rings.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { sourceDigest } from '../scripts/build-rust.mjs';
import { randomOf } from './buddy-work.fixture.js';
import { SOURCE_SHA256 } from './kernel-gate.fixture.js';
import { gateOver } from './kernel-ring.fixture.js';
import { newMemory } from './memory64.js';
import { READ_WORD, WRITTEN_WORD, createRingMemory, openByteRing, openRing, ringMemoryAt }
    from './ring.js';
import { createDoorbell } from './bell.js';

const PAGE = 65536;
const AT = 1024;
const OUT = 128;
const [NOT_NOW, CLOSED, TOO_LONG, IN_PARTS, NO_RING] = [-1, -2, -3, -4, -9];

/** @param {boolean} wide */
const memoryOf = wide=>newMemory({ bytes: PAGE, most: wide ? 2 ** 32 + PAGE : PAGE }).memory;

/** @param {WebAssembly.Memory} memory @param {object} [more] */
const ringIn = (memory, more)=>createRingMemory({ capacity: 512, memory, at: AT, ...more });

test('the tests\' module is built of the sources in the tree', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(), 'node scripts/build-rust.mjs');
});

for (const [wide, align] of /** @type {[boolean, 4 | 8][]} */ ([[false, 4], [false, 8],
    [true, 4], [true, 8]]))
{
    test(`either side of a ring leaves the same words after each step, ${wide ? 64 : 32}-bit`
        + ` addresses, bodies at multiples of ${align}`, ()=>{
        for (let seed = 1; seed <= 20; seed++)
        {
            const random = randomOf(seed);
            const sides = [0, 1].map(()=>{
                const memory = memoryOf(wide);
                const roomBell = createDoorbell({ memory, at: 256 });
                const made = ringIn(memory, { align, roomBell });
                // Near the count's wrap, which a run comes to after gigabytes.
                made.control[WRITTEN_WORD] = made.control[READ_WORD] = 2 ** 30 - 256;
                return { memory, words: new Int32Array(memory.buffer),
                    bytes: new Uint8Array(memory.buffer), ring: openRing(made) };
            });
            const [plain, crate] = sides;
            const gate = gateOver(crate.memory);
            let [refused, wrote] = [0, 0];
            for (let step = 0; step < 3000; step++)
            {
                const said = `${seed}/${step}`;
                if (random(20) === 0)
                {
                    const wants = random(2) === 0;
                    sides.forEach(({ ring })=>ring.wantRoom(wants));
                }
                if (random(2) === 0)
                {
                    const asked = random(plain.ring.maxRecord + 1);
                    const length = random(3) === 0 ? random(asked + 1) : asked;
                    const at = plain.ring.reserve(asked);
                    if (at >= 0)
                    {
                        plain.ring.bytes.set(Uint8Array.from({ length }, (_, n)=>step + n), at);
                        plain.ring.commit(length);
                    }
                    assert.equal(gate.gate_write(AT / 4, asked, length, step), at, said);
                    at < 0 ? refused++ : wrote++;
                }
                else
                {
                    const lets = random(4) > 0;
                    const seen = plain.ring.peekAt();
                    assert.equal(gate.gate_read(AT / 4, OUT, lets ? 1 : 0),
                        seen === null ? NOT_NOW : seen.length, said);
                    if (seen !== null)
                    {
                        assert.equal(crate.words[OUT], seen.at, said);
                        lets && plain.ring.release();
                    }
                }
                crate.words.fill(0, OUT, OUT + 3);
                if (Buffer.compare(plain.bytes, crate.bytes) !== 0)
                {
                    const word = crate.words.findIndex((its, k)=>its !== plain.words[k]);
                    assert.fail(`${said}: word ${word} is ${crate.words[word]}, not ${
                        plain.words[word]}`);
                }
            }
            assert.ok(refused > 50 && wrote > 500, `${refused} refused, ${wrote} written`);
        }
    });
}

test('what the crate refuses: a record too long, a ring closed, one in parts left as it is, and'
    + ' what is no ring of records', ()=>{
    const memory = memoryOf(false);
    const gate = gateOver(memory);
    const words = new Int32Array(memory.buffer);
    assert.equal(gate.gate_ring(AT / 4, OUT), 0, 'zeros');
    const ring = openRing(ringIn(memory));
    assert.equal(gate.gate_ring(AT / 4, OUT), 1);
    assert.equal(words[OUT + 1], ring.maxRecord);
    assert.equal(gate.gate_write(AT / 4, ring.maxRecord + 1, 1, 0), TOO_LONG);
    assert.equal(gate.gate_write(AT / 4, 8, 9, 0), TOO_LONG, 'more than was asked for');
    assert.equal(ring.held(), 0);

    // Longer than the longest: its first part goes as the second is asked for.
    ring.record.reserve(ring.maxRecord - 8);
    ring.record.wrote(ring.maxRecord - 8);
    ring.record.reserve(40);
    assert.ok(ring.held() > 0);
    const before = words.slice();
    assert.equal(gate.gate_read(AT / 4, OUT, 1), IN_PARTS);
    assert.ok(words.every((word, k)=>word === before[k]), 'left for who reads parts');

    const other = memoryOf(false);
    const closing = openRing(ringIn(other));
    const its = gateOver(other);
    assert.ok(its.gate_write(AT / 4, 20, 20, 3) >= 0);
    closing.close();
    assert.equal(its.gate_write(AT / 4, 4, 4, 0), CLOSED);
    assert.equal(its.gate_read(AT / 4, OUT, 1), 20, 'what was written before is read');
    assert.equal(its.gate_read(AT / 4, OUT, 1), NOT_NOW);

    const bytes = memoryOf(false);
    openByteRing(ringIn(bytes, { mode: 'bytes' }));
    assert.equal(gateOver(bytes).gate_read(AT / 4, OUT, 1), NO_RING, 'a stream');
});

for (const [writer, reader] of [['Rust', 'JavaScript'], ['JavaScript', 'Rust'], ['Rust', 'Rust']])
{
    test(`a writer in ${writer} and a reader in ${reader}, threads of their own, each asleep till`
        + ' the other rings: every record whole and in order', async()=>{
        const memory = memoryOf(false);
        ringIn(memory);
        const COUNT = 60_000;
        /** @type {Worker[]} */
        const workers = [];
        const run = (/** @type {string} */ role, /** @type {string} */ side)=>
            new Promise((resolve, reject)=>{
                const worker = new Worker(new URL('./kernel-ring.worker.fixture.js',
                    import.meta.url), { workerData: { role, side, memory, at: AT, count: COUNT } });
                workers.push(worker);
                worker.once('message', resolve).once('error', reject);
            });
        // One whose other side ended by an error would sleep on.
        const [slept, waited] = await Promise.all([run('writer', writer), run('reader', reader)])
            .finally(()=>Promise.all(workers.map(worker=>worker.terminate())));
        assert.ok(slept >= 0 && waited >= 0, `${slept}, ${waited}`);
        assert.ok(slept + waited > 20, `asleep ${slept} and ${waited} times`);
        assert.equal(openRing(ringMemoryAt(memory, AT)).held(), 0);
    });
}
