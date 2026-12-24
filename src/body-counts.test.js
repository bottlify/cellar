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
const cacheOf = async()=>{
    let clock = 0;
    const keeper = await openTestKeeper({ budget: 512 * KIB, segmentBytes: 64 * KIB,
        coldAfterMs: 100, goneAfterMs: 1000, releaseAfterMs: 50, disk: memoryDisk(),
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
