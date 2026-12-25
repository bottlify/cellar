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
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { test } from './test.fixture.js';
import { bodyOf, cacheOf } from './cache.fixture.js';
import { accountBytes, createAccountMemory, openAccount } from './account.js';
import { memoryDisk } from './disk.fixture.js';
import { createMemory } from './memory.js';
import { NoRoom } from './reader.js';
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

/** A run with a keeper no body of which the disk takes, and its reader. */
const crowded = async()=>{
    const { disk, state } = refusing();
    state.full = true;
    const run = await createMemory({ memory: { hot: 16 << 20 }, threads: 4, small: 256 * KIB });
    const keeper = await run.openKeeper({ disk });
    await keeper.ready();
    return { run, keeper, reader: run.reader({ ...keeper.calls }) };
};
/** Every page there is taken one by one, till none comes. @param {any} run */
const takeAll = run=>{
    /** @type {number[]} */
    const taken = [];
    for (;;)
    {
        try
        {
            taken.push(run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page').page ?? 0);
        }
        catch (e){
            assert.equal(/** @type {Error} */ (e).name, 'RoomRefused');
            return taken;
        }
    }
};

test('bodies that may go, put in the room of others after the keeper had none to give, are asked'
    + ' for their pages: what it holds is as much as it was', async()=>{
    const { run, keeper, reader } = await crowded();
    for (const name of ['a/1', 'a/2', 'a/3'])
    {
        keeper.need(name);
        assert.equal(reader.put(name, bodyOf(64 * KIB, 1)), true);
    }
    takeAll(run);
    assert.equal(run.pages.spare(), 0, 'none can leave');
    // As much held as before, and of it a page that can go.
    keeper.needNoMore('a/2');
    reader.drop('a/2');
    assert.equal(reader.put('b/1', bodyOf(64 * KIB, 2)), true);
    assert.ok(run.pages.spare() > 0, 'said');
    assert.equal(takeAll(run).length, 1);
    assert.equal(reader.look('b/1'), null);
    assert.ok(reader.look('a/1') !== null && reader.look('a/3') !== null);
    run.close();
});

test('a body read as the keeper had none to give is said again at the sweep after its reader left',
    async()=>{
        const { run, keeper, reader } = await crowded();
        assert.equal(reader.put('a/1', bodyOf(64 * KIB, 1)), true);
        reader.with('a/1', ()=>{
            takeAll(run);
            assert.equal(run.pages.spare(), 0);
        });
        keeper.sweep();
        assert.ok(run.pages.spare() > 0);
        assert.equal(takeAll(run).length > 0, true);
        run.close();
    });

test('needed bodies strewn among others, the disk full: every page none of them lies in comes'
    + ' back to those that ask', async()=>{
    for (let seed = 1; seed < 9; seed++)
    {
        let s = seed;
        const next = (/** @type {number} */ n)=>{
            s = Math.imul(s ^ s >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
            s ^= s >>> 13;
            return (s >>> 0) % n;
        };
        const { run, keeper, reader } = await crowded();
        const needed = new Set();
        for (let round = 0; round < 4; round++)
        {
            for (let k = 0; k < 150; k++)
            {
                const name = `a/${next(200)}`;
                const roll = next(100);
                if (roll < 8 && needed.size < 6 && !needed.has(name))
                {
                    keeper.need(name);
                    needed.add(name);
                }
                else if (roll < 10 && needed.has(name))
                {
                    keeper.needNoMore(name);
                    needed.delete(name);
                }
                else if (roll < 25 && !needed.has(name))
                {
                    reader.drop(name);
                }
                else
                {
                    reader.put(name, bodyOf(1 + next(next(4) ? 8 * KIB : 64 * KIB), k & 255));
                }
            }
            const there = [...needed].filter(name=>reader.look(name) !== null);
            const taken = takeAll(run);
            // A body of 64 KiB lies in two pages at the most; beside them the room lists' own.
            assert.ok(keeper.figures().segmentBytes <= there.length * 128 * KIB,
                `seed ${seed}.${round}: ${keeper.figures().segmentBytes / 65536} pages held for ${
                    there.length} bodies`);
            for (const name of there)
            {
                assert.ok(reader.look(name) !== null, `seed ${seed}.${round}: ${name} is there`);
            }
            taken.forEach(page=>run.pages.give(page));
        }
        run.close();
    }
});

test('a needed body comes back from the disk, and a new one is made, though another\'s takes fill'
    + ' the account for good; one not needed is refused, and one at a time is over', async()=>{
    const run = await createMemory({ memory: { hot: 16 << 20 }, threads: 4, small: 256 * KIB });
    const shape = { limit: 4 << 20, kinds: { cache: 4 << 20, guest: Infinity,
        control: Infinity } };
    const memory = createAccountMemory({ ...shape, memory: run.memory,
        at: run.place(accountBytes()) });
    const keeper = await run.openKeeper({ disk: memoryDisk(), account: memory,
        diskBytes: 64 << 20, diskCharged: undefined });
    await keeper.ready();
    const reader = run.reader({ ...keeper.calls });
    for (let k = 0; k < 6; k++)
    {
        k < 4 && keeper.need(`image/${k}`);
        assert.equal(reader.put(`image/${k}`, bodyOf(64 * KIB, k)), true);
        assert.equal(reader.coolNow(`image/${k}`), true);
        assert.equal(reader.look(`image/${k}`), 'cold');
    }
    keeper.need('image/new');
    // All the cache has in memory is read, and a program commits to the brim: neither gives any.
    keeper.makeRoom(4 << 20);
    const guest = openAccount(memory);
    for (const bytes of [65536, 4096])
    {
        while (guest.take(bytes, 'guest'))
        {
            // Nothing: all there is.
        }
    }
    // A body's page, and the one its segment's lists take.
    const most = guest.figures().used + 128 * KIB;
    for (let turn = 0; turn < 3; turn++)
    {
        for (let k = 0; k < 4; k++)
        {
            assert.equal(reader.with(`image/${k}`, body=>body[0], { wait: true }), k);
            assert.ok(guest.figures().used <= most, `${guest.figures().used} of ${most}`);
        }
    }
    // While a needed one is read, its room is no other's.
    reader.with('image/0', ()=>{
        assert.throws(()=>reader.with('image/5', body=>body[0], { wait: true }), NoRoom);
        assert.equal(reader.put('other', bodyOf(64 * KIB, 9)), false);
        assert.equal(reader.put('image/new', bodyOf(64 * KIB, 7)), true);
        assert.equal(reader.with('image/new', body=>body[0]), 7);
    }, { wait: true });
    assert.ok(keeper.figures().pastBudget > 0);
    run.close();
});

test('a sweep, and what it may give said, make nothing for the bodies needed', async()=>{
    const { run, keeper, reader } = await crowded();
    for (let k = 0; k < 60; k++)
    {
        reader.put(`a/${k}`, bodyOf(2 * KIB, k));
        keeper.need(`a/${k}`);
    }
    for (let k = 0; k < 20; k++)
    {
        reader.put(`a/${k}`, bodyOf(3 * KIB, k));
        k % 2 === 0 && keeper.needNoMore(`a/${k + 20}`);
    }
    assert.deepEqual(keeper.figures().needed.names, 50);
    const made = await bytesPerCall(()=>{
        keeper.sweep();
        return undefined;
    }, { empty: ()=>undefined });
    // The room of the disk asked for, and the sweep's own list: none a body needed.
    assert.ok(made < 200, `${made.toFixed(1)} bytes a sweep: ${allocatedWhere(8)}`);
    run.close();
});
