/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Records a program's code writes, read where they lie by another thread (`rust/src/tape.rs`): each
 * read whole and once, in its writer's order, its room zeros before it is taken again, whoever was
 * past a place past it for good; and the reader ended in the middle, its next going on from there.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { gateOver } from './kernel-ring.fixture.js';
import { newMemory } from './memory64.js';

/** The words of the tests' tape (`gate.rs`): its head, the reader's, its bytes, slack, and counts. */
const HEAD = 0, READ = 1, BASE = 2, SLEEPS = 3, BYTES = 5, SLACK = 6, TAKEN = 7, FIRST = 16;
/** More than the longest record, of 40 words. */
const LONGEST = 164;
/** Where it lies, in words. */
const AT = 1024;

/** @param {number} bytes @param {boolean} wide */
const taped = (bytes, wide)=>{
    const { memory } = newMemory({ bytes: 65536 * 4, most: 65536 * (wide ? 65536 + 4 : 4) });
    const all = new Int32Array(memory.buffer);
    const words = all.subarray(AT, AT + FIRST + bytes / 4 + 64);
    words[BYTES] = bytes;
    words[SLACK] = LONGEST;
    /** @type {Worker[]} */
    const workers = [];
    return { memory, words, gate: gateOver(memory),
        /** @param {any} work */
        thread: work=>{
            const worker = new Worker(new URL('./kernel-tape.worker.fixture.js', import.meta.url),
                { workerData: { memory, at: AT, ahead: 0, stop: 0, ...work } });
            workers.push(worker);
            return new Promise((resolve, reject)=>{
                worker.once('message', said=>(said >= 0 ? resolve(said)
                    : reject(new Error(`the ${work.role}: ${said}`))));
                worker.once('error', reject);
            });
        },
        end: ()=>Promise.all(workers.map(worker=>worker.terminate())) };
};

for (const wide of [false, true])
{
    for (const [bytes, ahead] of [[512, 0], [4096, 5], [160 * 1024, 100]])
    {
        test(`three threads write a tape of ${bytes} bytes and one reads it, saying so after each `
            + `${ahead + 1}, an address of ${wide ? 64 : 32} bits`, { timeout: 60_000 }, async()=>{
            const { words, thread, end } = taped(bytes, wide);
            const count = 20_000;
            const wrote = Promise.all([0, 1, 2].map(who=>thread({ role: 'writer', who, count })));
            // Ended in the middle twice, with records read and not said so: another goes on.
            const readers = async()=>{
                let read = 0;
                for (const stop of [7_000, 11_000, 0])
                {
                    read += await thread({ role: 'reader', count: 3 * count, ahead, stop });
                }
                return read;
            };
            let late;
            try
            {
                const [read] = await Promise.race([Promise.all([readers(), wrote]),
                    new Promise((_, reject)=>{
                        late = setTimeout(reject, 20_000, new Error(`stood: ${words[TAKEN]} read`));
                    })]);
                assert.equal(read, 3 * count);
            }
            finally
            {
                clearTimeout(late);
                await end();
            }
            assert.equal(words[TAKEN], 3 * count);
            assert.equal(words[READ] - words[BASE], words[HEAD], 'all of it read');
            assert.equal(words[SLEEPS], 0);
            assert.ok(words[BASE] > 0 && words[BASE] % 4 === 0, `it starts at ${words[BASE]}`);
        });
    }
}

for (const wide of [false, true])
{
    for (const [bytes, lags] of [[1024, 0], [4096, 2000], [64 * 1024, 20_000]])
    {
        test(`a tape of ${bytes} bytes read far behind, ${lags} looks a run: its writers go on in`
            + ` the next round as far as it was read, an address of ${wide ? 64 : 32} bits`,
        { timeout: 60_000 }, async()=>{
            const { words, thread, end } = taped(bytes, wide);
            const count = 20_000;
            const all = { count: 3 * count, bytes, lags };
            let late;
            try
            {
                const [, stood, read] = await Promise.race([Promise.all([
                    Promise.all([0, 1, 2].map(who=>thread({ role: 'far writer', who, count,
                        bytes }))),
                    thread({ role: 'hand', ...all }), thread({ role: 'far reader', ...all })]),
                new Promise((_, reject)=>{
                    late = setTimeout(reject, 20_000, new Error(`stood: ${words.slice(0, 14)}`));
                })]);
                assert.equal(read, 3 * count);
                assert.ok(stood > 0 || lags === 0, 'the reader was waited for');
            }
            finally
            {
                clearTimeout(late);
                await end();
            }
            assert.equal(words[READ] - words[BASE], words[HEAD], 'all of it read');
            assert.ok(words.subarray(FIRST, FIRST + bytes / 4).every(one=>one === 0), 'and zeros');
        });
    }
}

test('a place is passed once the reader says so, and for good, over every start over', ()=>{
    const { words, gate } = taped(512, false);
    // As many bytes as a word counts, and on from 0.
    words[BASE] = words[READ] = -1200;
    /** @type {number[]} */
    const places = [];
    const passed = (/** @type {number} */ n)=>gate.gate_tape_place(AT, places[n], 1) === 1;
    for (let n = 0; n < 300; n++)
    {
        // The shortest record, as a writer leaves it.
        const first = FIRST + words[HEAD] / 4;
        assert.equal(words[first + 1], 0, 'its room is zeros');
        words[first] = n;
        words[first + 1] = 8;
        words[HEAD] += 8;
        places.push(gate.gate_tape_place(AT, 0, 0));
        assert.equal(passed(n), false, `${n} is not read`);
        assert.equal(gate.gate_tape_reader(AT, n + 1, 0, 0), 1);
        for (let k = 0; k <= n; k++)
        {
            assert.equal(passed(k), true, `${k} is read, by ${n}`);
        }
    }
    assert.equal(words[READ], 300 * 8 - 1200);
    // One of long ago, though the count went half round since and so past it again.
    for (const ago of [2 ** 31 - 8, 2 ** 31, 2 ** 31 + 8, 2 ** 32 - 520])
    {
        assert.equal(gate.gate_tape_place(AT, words[READ] - ago | 0, 1), 1, `${ago} bytes ago`);
    }
});

test('a place asked while the tape starts over is counted from where it starts', async()=>{
    const { words, thread, end } = taped(512, false);
    // Between the two: the head is back, and what it counts from is not said yet.
    words[BASE] = 400 | 1;
    words[READ] = 800;
    const wrote = thread({ role: 'writer', who: 0, count: 1 });
    try
    {
        while (Atomics.load(words, HEAD) === 0)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        await new Promise(resolve=>setTimeout(resolve, 30));
        assert.equal(words[FIRST + 1], 0, 'it waits for that, and its record with it');
        Atomics.store(words, BASE, 800);
        assert.equal(await thread({ role: 'reader', count: 1 }), 1);
        assert.ok(await wrote >= 0);
    }
    finally
    {
        await end();
    }
});

test('a head that went back or a length no writer wrote is broken, and nothing is read', ()=>{
    for (const [head, length] of [[-4, 8], [516, 8], [64, 6], [64, 4], [64, 68], [64, -8]])
    {
        const { words, gate } = taped(512, false);
        words[HEAD] = head;
        words[FIRST + 1] = length;
        assert.equal(gate.gate_tape_reader(AT, 1, 0, 0), -1, `head ${head}, length ${length}`);
        assert.equal(words[READ], 0);
    }
});
