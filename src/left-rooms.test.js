/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A write into room a body gave back is told by the name whose the room was (`watchLeft`), as it
 * is found: at the next grant of it, before its pages go back, or at a sweep.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { bodyOf, cacheOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { createMemory, openMemory } from './memory.js';

const KIB = 1024;

/** @param {any} [options] */
const watched = async(options = {})=>{
    const told = /** @type {import('./left-rooms.js').LateWrite[]} */ ([]);
    const cache = await cacheOf({ budget: 512 * KIB, disk: null, coldAfterMs: 1e9,
        watchLeft: write=>told.push(write), ...options });
    return { ...cache, told };
};

test('a view kept past its hold and written is told, by whose it was and where', async()=>{
    const { keeper, reader, told, step } = await watched();
    reader.put('other', bodyOf(5000, 1));
    const view = reader.hold('scratch/7/mirror', 8192);
    assert.ok(view);
    view.fill(1);
    reader.abandon('scratch/7/mirror');
    step(10);
    assert.equal(told.length, 0, 'let go of and not written: nothing');
    view.set([5, 6, 7], 4100);
    step(10);
    const { ms, place, ...write } = /** @type {typeof told[0]} */ (told[0]);
    assert.deepEqual(write, { name: 'scratch/7/mirror', at: 4100, length: 3, bytes: [5, 6, 7],
        seen: 'sweep' });
    assert.ok(ms >= 0 && place > 0);
    step(10);
    assert.equal(told.length, 1, 'told once');
    const counts = keeper.figures().watched ?? { given: 0, looked: 0, found: 0 };
    assert.ok(counts.given >= 1 && counts.looked >= 3 && counts.found === 1,
        JSON.stringify(counts));
    // Again, and found as the next body is given the room: before it is that one's.
    view[0] = 9;
    for (let n = 0; n < 20 && told.length === 1; n++)
    {
        assert.ok(reader.hold(`next/${n}`, 8192));
    }
    assert.deepEqual(told.map(one=>[one.name, one.at, one.seen])[1],
        ['scratch/7/mirror', 0, 'grant']);
    keeper.close();
});

test('room given again as zeros is no write of who had it: a view written after is told still',
    async()=>{
        const { keeper, reader, told, step } = await watched();
        const said = ()=>told.map(one=>[one.name, one.at, one.length]);
        reader.put('other', bodyOf(5000, 1));
        for (let n = 0; n < 30; n++)
        {
            const view = reader.hold(`scratch/${n}`, 8192, { zero: true });
            assert.ok(view?.every((/** @type {number} */ byte)=>byte === 0));
            view?.fill(1);
            reader.abandon(`scratch/${n}`);
        }
        step(10);
        assert.deepEqual(said(), []);
        const late = reader.hold('late', 8192, { zero: true });
        reader.abandon('late');
        step(10);
        late?.set([0, 0, 0, 0], 40);
        reader.hold('next', 8192, { zero: true });
        assert.deepEqual(said(), [['late', 40, 4]]);
        keeper.close();
    });

test('nothing is told of a random run whose writers write only what is theirs', async()=>{
    const { keeper, reader, told, step } = await watched({ disk: memoryDisk(), coldAfterMs: 100 });
    let s = 3;
    const next = (/** @type {number} */ n)=>{
        s = Math.imul(s ^ s >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
        s ^= s >>> 13;
        return (s >>> 0) % n;
    };
    const held = new Set();
    for (let k = 0; k < 4000; k++)
    {
        const name = `a/${next(40)}`;
        const roll = next(10);
        if (roll < 4)
        {
            reader.put(name, bodyOf(1 + next(next(8) === 0 ? 90_000 : 9000), k & 255));
        }
        else if (roll < 5)
        {
            const hold = `h/${next(6)}`;
            held.has(hold) ? reader.abandon(hold) : reader.hold(hold, 1 + next(20_000))?.fill(3);
            held.has(hold) ? held.delete(hold) : reader.look(hold) === null && held.add(hold);
        }
        else if (roll < 6)
        {
            reader.drop(name);
        }
        else if (roll < 8)
        {
            reader.with(name, body=>body.length, { wait: true });
        }
        else
        {
            step(next(90));
            k % 40 === 0 && await new Promise(resolve=>setTimeout(resolve, 0));
        }
    }
    assert.deepEqual(told, []);
    assert.ok(keeper.figures().cooled > 50 && keeper.figures().raised > 10);
    keeper.close();
});

test('a page of the run written after it was given back is said as another takes it, on any thread',
    async t=>{
        const said = t.mock.method(console, 'error', ()=>{});
        const run = await createMemory({ memory: { hot: 4 << 20 }, threads: 4, watchLeft: true });
        const other = openMemory(run.memory);
        // Past what lies in the small ranges.
        const BYTES = 5 * 65536;
        const at = run.place(BYTES);
        new Uint8Array(run.memory.buffer, at, BYTES).fill(7);
        run.give(at);
        const took = other.place(BYTES);
        assert.equal(took, at);
        assert.equal(said.mock.callCount(), 0, 'given back whole: nothing');
        assert.ok(new Uint8Array(run.memory.buffer, at, BYTES).every(byte=>byte === 0));
        other.give(took);
        new Int32Array(run.memory.buffer, at + 65536 + 400, 2).set([0, 0x1234]);
        assert.equal(run.place(BYTES), at);
        assert.equal(said.mock.callCount(), 1);
        const text = String(said.mock.calls[0].arguments[0]);
        assert.match(text, new RegExp(`page ${at / 65536 + 1} was written after it was given back:`
            + ` by opening ${other.pages.id} .* at byte 400, to 408 at the last, 2 words: 0 1234 db`
            + `.*found by opening ${run.pages.id}$`));
        // Its signature gone with the write.
        run.give(at);
        new Int32Array(run.memory.buffer, at, 2).fill(5);
        assert.equal(other.place(BYTES), at);
        assert.match(String(said.mock.calls[1].arguments[0]), /its signature is written over/);
        // Of 15 pages given one was told by its signature, one by what was left of the pattern.
        assert.deepEqual(run.figures().pages.watched, { given: 15, looked: 14, found: 2 });
        other.close();
        run.close();
    });
