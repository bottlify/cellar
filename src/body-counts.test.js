/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The keeper's bodies counted as they come and go (`body-counts.js`): what `figures()` and
 * `under()` answer without looking at a record is what a look at every record finds.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { COUNTED_MOST } from './body-counts.js';
import { agrees } from './body-counts.fixture.js';
import { bodyOf, openTestKeeper } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { tableOf } from './identity.fixture.js';
import { createReader } from './reader.js';
import { reserveFlags } from './shared.js';

const KIB = 1024;
/** Each prefix counted, and one that nobody counts of the same names: each begins with `a/` or `b/`. */
const COUNTED = { 'a/': 'a', 'b/': 'b' };

/** A keeper with a disk, its clock by hand, and readers with identities. */
const cacheOf = async({ goneAfterMs = 1000, coldAfterMs = 100 } = {})=>{
    let clock = 0;
    const keeper = await openTestKeeper({ budget: 512 * KIB, segmentBytes: 64 * KIB,
        coldAfterMs, goneAfterMs, releaseAfterMs: 50, disk: memoryDisk(),
        readers: { places: 32, slots: 8 }, now: ()=>clock });
    await keeper.ready();
    const identities = tableOf(32, 5);
    const readerOf = ()=>{
        const identity = identities.join();
        return { id: identity.id, reader: createReader({ shared: keeper.shared, identity,
            keeper: keeper.calls }) };
    };
    return { keeper, identities, readerOf,
        /** @param {number} ms */
        step(ms){
            clock += ms;
            keeper.sweep();
        } };
};

/** A sequence of numbers below `n`, the same for a seed. @param {number} seed */
const randomOf = seed=>{
    let s = seed;
    return (/** @type {number} */ n)=>{
        s = Math.imul(s ^ s >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
        s ^= s >>> 13;
        return (s >>> 0) % n;
    };
};

/** What every random run together did, so that no path is left out unseen. */
const did = new Set();
/** @type {Record<string, number>} */
const seen = { cooled: 0, raised: 0, replaced: 0, takenBackGone: 0 };
const SEEDS = [1, 2, 3, 4, 5, 6];

for (const seed of SEEDS)
{
    test(`counted is what a look at every record finds, at each step of a random run (${seed})`,
        async()=>{
            const { keeper, identities, readerOf, step } = await cacheOf();
            const next = randomOf(seed);
            const stops = [keeper.countUnder('a/')];
            let one = readerOf();
            const name = ()=>`${next(2) === 0 ? 'a' : 'b'}/${next(24)}`;
            const kinds = [reserveFlags(), reserveFlags({ disk: 'run' }),
                reserveFlags({ disk: 'never' }), reserveFlags({ onlyCopy: true })];
            const flags = ()=>kinds[next(kinds.length)];
            /** @type {Record<string, () => unknown>} */
            const steps = {
                put: ()=>one.reader.put(name(), bodyOf(1 + next(9000), next(200)), flags()),
                large: ()=>one.reader.put(name(), bodyOf(20 * KIB + next(40 * KIB), 3), flags()),
                drop: ()=>one.reader.drop(name()),
                read: ()=>one.reader.with(name(), body=>body.length),
                keep: ()=>one.reader.keep(name()),
                unkeep: ()=>one.reader.unkeep(name()),
                cool: ()=>one.reader.coolNow(name()),
                abandon: ()=>{
                    const at = name();
                    one.reader.reserve(at, 1 + next(5000), flags()) && one.reader.abandon(at);
                },
                leftWriting: ()=>one.reader.reserve(name(), 1 + next(5000), flags()),
                claim: ()=>one.reader.claim(name()),
                sweep: ()=>step(next(300)),
                room: ()=>keeper.makeRoom(next(64 * KIB)),
                release: ()=>next(6) === 0 && keeper.release(next(2) === 0 ? 'a/' : 'b/'),
                // Its thread died: its claims, reservations and holds are taken back.
                dies: ()=>{
                    if (next(4) === 0)
                    {
                        const dead = one;
                        one = readerOf();
                        identities.gone(dead.id);
                    }
                },
            };
            const names = Object.keys(steps);
            for (let k = 0; k < 900; k++)
            {
                const what = names[next(names.length)];
                try
                {
                    steps[what]();
                    did.add(what);
                }
                catch (e){
                    // Its own misuse: a name reserved twice, every entry in use.
                    assert.ok(!(e instanceof assert.AssertionError), String(e));
                }
                // One prefix counted from the first, one from the midst of it.
                k === 300 && stops.push(keeper.countUnder('b/'));
                assert.equal(keeper.figures().broughtBack?.times, keeper.figures().raised);
                agrees(keeper, k < 300 ? { 'a/': 'a' } : COUNTED, `${what}, step ${k}`);
            }
            const figures = /** @type {any} */ (keeper.figures());
            for (const key of Object.keys(seen))
            {
                seen[key] += figures[key];
            }
            if (seed === SEEDS.at(-1))
            {
                assert.deepEqual([...did].sort(), names.sort(), 'each was done');
                assert.ok(Object.values(seen).every(count=>count > 0), JSON.stringify(seen));
            }
            stops.forEach(stop=>stop());
            keeper.close();
        });
}

test('a prefix is counted while anyone asks for it, and what a report costs grows with no record',
    async()=>{
        const { keeper, readerOf } = await cacheOf();
        const { reader } = readerOf();
        const first = keeper.countUnder('a/');
        const second = keeper.countUnder('a/');
        for (let n = 0; n < 40; n++)
        {
            assert.equal(reader.put(`a/${n}`, bodyOf(100, n)), true);
        }
        first();
        first();
        assert.equal(keeper.under('a/').bodies, 40, 'the other asks still');
        /** The records' states loaded by `work`. @param {() => unknown} work */
        const loads = work=>{
            const { load } = Atomics;
            let count = 0;
            Atomics.load = /** @type {any} */ ((/** @type {any} */ of, /** @type {any} */ at)=>{
                count++;
                return load(of, at);
            });
            try
            {
                work();
            }
            finally
            {
                Atomics.load = load;
            }
            return count;
        };
        const under = loads(()=>keeper.under('a/'));
        const all = loads(()=>keeper.figures());
        for (let n = 0; n < 400; n++)
        {
            assert.equal(reader.put(`a/more/${n}`, bodyOf(100, n)), true);
        }
        assert.equal(loads(()=>keeper.under('a/')), under);
        assert.equal(loads(()=>keeper.figures()), all);
        // Asked for by name alone: a copy of the figures has it not, and pays for no walk.
        assert.equal(Object.hasOwn(keeper.figures(), 'entered'), false);
        assert.equal(keeper.figures().entered, 0);
        assert.ok(loads(()=>keeper.figures().entered) >= all + 440);
        second();
        assert.equal(keeper.under('a/').bodies, 440, 'by a walk again');
        // Its bit is another's now, and of the names there only those under that one are its.
        assert.equal(reader.put('b/1', bodyOf(100, 1)), true);
        const third = keeper.countUnder('b/');
        assert.equal(keeper.under('b/').bodies, 1);
        reader.drop('a/1');
        assert.equal(reader.put('a/2', bodyOf(200, 1)), true);
        agrees(keeper, { 'b/': 'b' }, 'a bit used again');
        for (let n = 1; n < COUNTED_MOST; n++)
        {
            keeper.countUnder(`more ${n}/`);
        }
        assert.throws(()=>keeper.countUnder('past/'), RangeError);
        keeper.countUnder('b/')();
        third();
        keeper.countUnder('past/');
        keeper.close();
    });

test('a body brought back is counted by how long before it was read, and whether it was the first'
    + ' time', async()=>{
    const { keeper, readerOf, step } = await cacheOf({ goneAfterMs: 1e9 });
    const { reader } = readerOf();
    keeper.countUnder('a/');
    step(10);
    const kept = reserveFlags({ disk: 'run' });
    ['a/1', 'a/2', 'b/1'].forEach(name=>reader.put(name, bodyOf(1000, 1), kept));
    const back = (/** @type {string} */ name, /** @type {number} */ ms)=>{
        keeper.coolNow(name);
        step(ms);
        assert.equal(keeper.raise(name), true);
    };
    back('a/1', 500);
    back('a/1', 5000);
    back('a/2', 60_000);
    back('b/1', 200_000);
    assert.deepEqual(keeper.broughtBackUnder('a/'), { times: 3, bytes: 3000, first: 2,
        firstBytes: 2000, unread: 0, byAge: [1, 0, 1, 0, 1, 0] });
    // Put anew, it is another body: its first time again.
    reader.put('a/1', bodyOf(500, 2), kept);
    back('a/1', 2000);
    const { broughtBack } = keeper.figures();
    assert.deepEqual(broughtBack, { times: 5, bytes: 4500, first: 4, firstBytes: 3500, unread: 0,
        byAge: [1, 1, 1, 0, 1, 1] });
    assert.equal(keeper.broughtBackUnder('b/'), null, 'not counted');
    keeper.close();
});

test('a body an earlier run left counts as not read yet when it is brought back', async()=>{
    const disk = memoryDisk();
    const open = ()=>openTestKeeper({ budget: 256 * KIB, segmentBytes: 64 * KIB, disk });
    const first = await open();
    await first.ready();
    const reader = createReader({ shared: first.shared, keeper: first.calls });
    assert.equal(reader.put('a/1', bodyOf(1000, 1), reserveFlags({ disk: 'kept' })), true);
    first.save();
    first.close();
    const next = await open();
    assert.equal(next.raise('a/1'), true);
    assert.deepEqual(next.figures().broughtBack, { times: 1, bytes: 1000, first: 1,
        firstBytes: 1000, unread: 1, byAge: [0, 0, 0, 0, 0, 0] });
    next.close();
});

test('what the memory is held for: each body\'s room once, held, kept, or by how long ago it was'
    + ' read, all of it the room placed', async()=>{
    const { keeper, readerOf, step } = await cacheOf({ goneAfterMs: 1e9, coldAfterMs: 1e9 });
    const { reader } = readerOf();
    step(10);
    const put = (/** @type {string} */ name, /** @type {number} */ length, flags = 0)=>
        assert.equal(reader.put(name, bodyOf(length, 1), flags), true);
    put('a/old', 1000, reserveFlags({ onlyCopy: true, disk: 'run' }));
    put('a/read', 1000);
    put('a/kept', 3000);
    put('b/stays', 512, reserveFlags({ idle: 'stay' }));
    put('b/large', 40 * KIB);
    put('none', 100);
    assert.ok(reader.hold('b/room', 4096));
    assert.ok(reader.reserve('b/begun', 700));
    assert.equal(reader.keep('a/kept'), true);
    // Brought back from the disk: its copy lies there still.
    assert.equal(keeper.coolNow('b/large'), true);
    step(20_000);
    assert.equal(keeper.raise('b/large'), true);
    step(15_000);
    assert.equal(reader.with('a/read', body=>body.length), 1000);
    const held = keeper.inMemoryFor();
    const large = keeper.under('b/large').placedBytes;
    assert.deepEqual(held, {
        a: { bodies: 3, held: 0, kept: 3072, byAge: [1024, 0, 1024, 0], onDisk: 0,
            onlyCopy: 1024, stay: 0 },
        b: { bodies: 4, held: 4096 + 1024, kept: 0, byAge: [0, large, 512, 0], onDisk: large,
            onlyCopy: 0, stay: 512 },
        '': { bodies: 1, held: 0, kept: 0, byAge: [0, 0, 512, 0], onDisk: 0, onlyCopy: 0,
            stay: 0 },
    });
    const sum = Object.values(held).reduce((all, one)=>all + one.held + one.kept
        + one.byAge.reduce((some, bytes)=>some + bytes, 0), 0);
    assert.equal(sum, keeper.placedBytes());
    assert.deepEqual(keeper.inMemoryFor([1000]).a.byAge, [1024, 1024]);
    assert.throws(()=>keeper.inMemoryFor([5, 5]), RangeError);
    keeper.close();
});
