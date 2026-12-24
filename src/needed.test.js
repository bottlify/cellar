/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A body needed (`Keeper.need`): one that could be made again, but not when it is wanted, stays in
 * memory or on the disk whatever room is asked, until it is dropped or needed no more.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { bodyOf, cacheOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { createMemory } from './memory.js';
import { reserveFlags } from './shared.js';

const KIB = 1024;
const BODY = 16 * KIB;

/** A disk that takes no body while `full` is set, nor past `most` bytes of them. */
const refusing = (most = Infinity)=>{
    const disk = memoryDisk();
    const state = { full: false };
    /** @param {string} name @param {number} end */
    const past = (name, end)=>state.full || end + [...disk.files]
        .reduce((sum, [other, bytes])=>sum + (other === name ? 0 : bytes.length), 0) > most;
    return { state, disk: { ...disk, async open(/** @type {string} */ name){
        const file = await disk.open(name);
        /** @type {typeof file.write} */
        const write = (view, at)=>{
            if (name.startsWith('pack') && past(name, at.at + view.length))
            {
                throw new Error('the disk is full');
            }
            return file.write(view, at);
        };
        return { ...file, write };
    } } };
};

for (const [said, options] of /** @type {[string, () => any][]} */ ([
    ['no disk', ()=>({ disk: null })],
    ['a disk that refuses', ()=>{
        const { disk, state } = refusing();
        state.full = true;
        return { disk };
    }]]))
{
    test(`with ${said}, a body needed stays hot under any want of room, and goes once it is needed`
        + ' no more', async()=>{
        const { keeper, reader, step } = await cacheOf({ budget: 256 * KIB, ...options() });
        keeper.need('a/1');
        assert.deepEqual(keeper.figures().needed,
            { names: 1, missing: 1, hotBytes: 0, coldBytes: 0 }, 'before it has a body');
        assert.equal(reader.put('a/1', bodyOf(BODY, 1)), true);
        assert.equal(reader.put('a/2', bodyOf(BODY, 2)), true);
        const fill = ()=>{
            for (let n = 0; n < 40; n++)
            {
                assert.equal(reader.put(`b/${n}`, bodyOf(BODY, n)), true);
            }
            keeper.makeRoom(1 << 20);
            keeper.coolNow('a/1');
            step(5000);
            step(5000);
        };
        fill();
        assert.deepEqual([reader.look('a/1'), reader.look('a/2')], ['hot', null]);
        assert.equal(reader.with('a/1', body=>body[7]), bodyOf(BODY, 1)[7]);
        assert.deepEqual(keeper.figures().needed,
            { names: 1, missing: 0, hotBytes: BODY, coldBytes: 0 });
        keeper.needNoMore('a/1');
        fill();
        assert.equal(reader.look('a/1'), null);
        keeper.close();
    });
}

test('a body needed goes cold as any, and its copy stays past its age', async()=>{
    const { keeper, reader, step } = await cacheOf({ budget: 128 * KIB, disk: memoryDisk() });
    keeper.need('a/1');
    reader.put('a/1', bodyOf(BODY, 1));
    reader.put('a/2', bodyOf(BODY, 2));
    step(200);
    assert.deepEqual([reader.look('a/1'), reader.look('a/2')], ['cold', 'cold']);
    step(2000);
    assert.deepEqual([reader.look('a/1'), reader.look('a/2')], ['cold', null], 'aged');
    keeper.close();
});

test('its copy stays as its pack is let go of for room on the disk', async()=>{
    const { keeper, reader, step } = await cacheOf({ budget: 128 * KIB,
        disk: refusing(512 * KIB).disk, packBytes: 64 * KIB, goneAfterMs: 1e9 });
    keeper.need('a/1');
    reader.put('a/1', bodyOf(BODY, 1));
    for (let n = 0; n < 120; n++)
    {
        reader.put(`b/${n}`, bodyOf(BODY, n));
        step(50);
        await new Promise(resolve=>setTimeout(resolve, 0));
    }
    assert.ok(keeper.figures().evicted > 0, 'packs let go of for room');
    assert.equal(reader.with('a/1', body=>body[9], { wait: true }), bodyOf(BODY, 1)[9]);
    keeper.close();
});

test('a need is counted, holds for a body put anew under its name and outlives a drop; nothing of'
    + ' it is saved', async()=>{
    const disk = memoryDisk();
    const { keeper, reader, step } = await cacheOf({ budget: 256 * KIB, disk });
    keeper.need('a/1');
    keeper.need('a/1');
    const kept = reserveFlags({ disk: 'kept' });
    reader.put('a/1', bodyOf(BODY, 1), kept);
    // Written anew while it is read: another record has the name.
    reader.with('a/1', ()=>{
        assert.equal(reader.put('a/1', bodyOf(BODY, 2), kept), true);
    });
    step(200);
    step(2000);
    assert.equal(reader.look('a/1'), 'cold');
    keeper.needNoMore('a/1');
    reader.drop('a/1');
    assert.equal(reader.look('a/1'), null, 'dropped all the same');
    assert.equal(keeper.figures().needed.names, 1);
    reader.put('a/1', bodyOf(BODY, 3), kept);
    step(200);
    step(2000);
    assert.equal(reader.look('a/1'), 'cold', 'needed yet');
    keeper.save();
    keeper.close();
    const next = await cacheOf({ budget: 256 * KIB, disk });
    await next.keeper.ready();
    assert.equal(next.reader.look('a/1'), 'cold');
    assert.equal(next.keeper.figures().needed.names, 0);
    next.step(2000);
    assert.equal(next.reader.look('a/1'), null, 'aged as any');
    assert.throws(()=>next.keeper.needNoMore('a/1'), /not needed/);
    next.keeper.close();
});

test('over a random run with a disk that fills and empties, no body needed is ever nowhere',
    async()=>{
        for (let seed = 1; seed < 9; seed++)
        {
            let s = seed;
            const next = (/** @type {number} */ n)=>{
                s = Math.imul(s ^ s >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
                s ^= s >>> 13;
                return (s >>> 0) % n;
            };
            const { disk, state } = refusing();
            const { keeper, reader, step } = await cacheOf({ budget: 512 * KIB, disk,
                diskBytes: 1024 * KIB, packBytes: 128 * KIB });
            /** The seed of each body there that is needed, by name. @type {Map<string, number>} */
            const there = new Map();
            const needed = new Set();
            const lost = [];
            for (let k = 0; k < 1500; k++)
            {
                const name = `a/${next(60)}`;
                const roll = next(100);
                if (roll < 45)
                {
                    const put = reader.put(name, bodyOf(1 + next(BODY), k & 255));
                    put ? there.set(name, k & 255) : there.delete(name);
                }
                else if (roll < 53 && needed.size < 12 && !needed.has(name)
                && reader.look(name) !== null)
                {
                    keeper.need(name);
                    needed.add(name);
                }
                else if (roll < 58 && needed.has(name))
                {
                    keeper.needNoMore(name);
                    needed.delete(name);
                }
                else if (roll < 62)
                {
                    reader.drop(name);
                    there.delete(name);
                }
                else if (roll < 70)
                {
                    reader.coolNow(name);
                }
                else if (roll < 74)
                {
                    state.full = !state.full;
                }
                else if (roll < 80)
                {
                    keeper.makeRoom(next(512 * KIB));
                }
                else
                {
                    step(next(600));
                }
                k % 50 === 0 && await new Promise(resolve=>setTimeout(resolve, 0));
                for (const one of needed)
                {
                    there.has(one) && reader.look(one) === null && lost.push(`${seed}:${k} ${one}`);
                }
            }
            assert.deepEqual(lost, []);
            state.full = false;
            for (const one of needed)
            {
                if (there.has(one))
                {
                    assert.equal(reader.with(one, body=>body[0], { wait: true }), there.get(one));
                }
            }
            keeper.close();
        }
    });

test('the run is not told that a body needed could give its pages where the disk would not take it',
    async()=>{
        const MIB = 1024 * KIB;
        for (const [diskBytes, spare] of /** @type {[number, boolean][]} */ (
            [[64 * KIB, false], [64 * MIB, true]]))
        {
            const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4 });
            const keeper = await run.openKeeper({ disk: memoryDisk(), diskBytes,
                diskCharged: undefined });
            await keeper.ready();
            const reader = run.reader({ ...keeper.calls });
            keeper.need('a/1');
            assert.equal(reader.put('a/1', bodyOf(4 * MIB, 1)), true);
            keeper.sweep();
            assert.equal(run.pages.spare() >= 64, spare, `${run.pages.spare()} pages said`);
            keeper.needNoMore('a/1');
            keeper.sweep();
            assert.ok(run.pages.spare() >= 64, 'any body can go');
            run.close();
        }
    });
