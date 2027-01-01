/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A reader's long holds - a read held until its promise settles, a keep - in
 * entries of its identity (`entered.js`): a thread said gone is taken out of
 * them by another, its late leave refused, its close lets them go; a
 * synchronous read writes none. And the death probe: the reader stopped after
 * its N-th change of the cache's memory, for every N an operation of a long
 * hold makes, then said gone by another: no record is ever counted twice or
 * below nothing, and one left counted is said (`entriesUndecided`).
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { bodyOf, openTestKeeper } from './cache.fixture.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { createReader } from './reader.js';
import { readersOf, stateOf, HOT, R_STATE, viewIndex } from './shared.js';

const KIB = 1024;

/** A keeper with readers' entries, and a reader for each identity asked. */
const cacheWithIdentities = async()=>{
    const keeper = await openTestKeeper({ budget: 512 * KIB, segmentBytes: 64 * KIB,
        coldAfterMs: 1e9, readers: { places: 8, slots: 4 } });
    const table = new SharedArrayBuffer(identitiesBytes({ count: 8 }));
    const identities = openIdentities({ memory: table, at: 0, count: 8, boundMs: 5 });
    const calls = { ownThread: true, reserve: keeper.reserve, raise: (/** @type {string} */ name)=>keeper.raise(name),
        raiseLater: ()=>{}, drop: (/** @type {string} */ name)=>{
            keeper.drop(name);
        } };
    const readerOf = ()=>{
        const identity = identities.join();
        return { identity, reader: createReader({ shared: keeper.shared, keeper: calls,
            identity }) };
    };
    return { keeper, identities, readerOf, table };
};

/** A promise and what settles it. */
const pending = ()=>{
    /** @type {(value?: any) => void} */
    let settle = ()=>{};
    const promise = new Promise(resolve=>{
        settle = resolve;
    });
    return { promise, settle };
};

test('a thread said gone is taken out of its long holds; a sync read writes no entry; its late'
    + ' leave is refused', async()=>{
    const { keeper, identities, readerOf } = await cacheWithIdentities();
    const owner = readerOf();
    const other = readerOf();
    for (const name of ['held', 'kept', 'read'])
    {
        assert.equal(owner.reader.put(name, bodyOf(1000, name.length)), true);
    }
    const hold = pending();
    const answer = owner.reader.with('held', ()=>hold.promise);
    assert.equal(owner.reader.keep('kept'), true);
    assert.equal(owner.reader.with('read', body=>body.length), 1000);
    assert.equal(keeper.figures().entered, 2);
    identities.gone(owner.identity.id);
    assert.equal(keeper.figures().entered, 0, 'taken out of both');
    assert.equal(keeper.figures().entriesTakenOut, 2);
    assert.equal(keeper.coolNow('held'), true, 'a body it held can be cooled');
    // The zombie's own leaves come late: refused, never counted twice.
    hold.settle(7);
    assert.equal(await answer, 7);
    assert.equal(owner.reader.unkeep('kept'), true);
    assert.equal(owner.reader.figures().leavesRefused, 2);
    assert.equal(keeper.figures().entered, 0);
    const index = viewIndex(keeper.shared);
    const kept = index.find('kept');
    const word = Atomics.load(index.cover(kept), index.at(kept) + R_STATE);
    assert.deepEqual([stateOf(word), readersOf(word)], [HOT, 0], 'no count below nothing');
    // The zombie enters nothing more.
    assert.throws(()=>owner.reader.keep('read'), /said gone/);
    assert.equal(other.reader.with('read', body=>body.length), 1000);
});

test('a reader closed lets its long holds go, its keeps counted let go of; one with no identity'
    + ' writes no entry and lets them go as well', async()=>{
    const { keeper, readerOf } = await cacheWithIdentities();
    const { reader } = readerOf();
    assert.equal(reader.put('a', bodyOf(1000, 1)), true);
    const hold = pending();
    const answer = reader.with('a', ()=>hold.promise);
    assert.equal(reader.keep('a'), true);
    assert.equal(keeper.figures().entered, 1);
    reader.close();
    assert.equal(keeper.figures().entered, 0);
    assert.equal(reader.figures().keeping, 0, 'the keep let go of at the close');
    hold.settle();
    await answer;
    assert.equal(reader.figures().leavesRefused, 1, 'its own leave after the close');
    assert.throws(()=>reader.keep('a'), /closed/);

    const plain = createReader({ shared: keeper.shared, keeper: {
        ownThread: true, reserve: keeper.reserve,
        raise: ()=>false, raiseLater: ()=>{}, drop: ()=>{} } });
    const later = pending();
    const held = plain.with('a', ()=>later.promise);
    assert.equal(keeper.figures().entered, 1);
    later.settle();
    await held;
    assert.equal(keeper.figures().entered, 0);
    // Closed with a keep and a hold: both let go of, a keep after refused, the
    // hold's own leave after the close refused, not made twice.
    const again = pending();
    const heldAgain = plain.with('a', ()=>again.promise);
    assert.equal(plain.keep('a'), true);
    assert.equal(keeper.figures().entered, 1, 'one record, held and kept');
    plain.close();
    assert.equal(keeper.figures().entered, 0, 'a reader with no identity closed holds nothing');
    assert.equal(plain.figures().keeping, 0);
    assert.throws(()=>plain.keep('a'), /closed/);
    again.settle();
    await heldAgain;
    assert.equal(keeper.figures().entered, 0);
    assert.equal(plain.figures().leavesRefused, 1);
    const without = await openTestKeeper({ budget: 64 * KIB, segmentBytes: 64 * KIB });
    assert.throws(()=>createReader({ shared: without.shared, keeper: {
        ownThread: true, reserve: keeper.reserve,
        raise: ()=>false, raiseLater: ()=>{}, drop: ()=>{} }, identity: readerOf().identity }),
    /openKeeper\(\{ readers \}\)/, 'an identity needs entries the keeper made');
});

test('a reader holds as many records as its place has entries, and says so past them',
    async()=>{
        const { keeper, readerOf } = await cacheWithIdentities();
        const { reader } = readerOf();
        for (let i = 0; i < 5; i++)
        {
            assert.equal(reader.put(`k${i}`, bodyOf(100, i)), true);
        }
        for (let i = 0; i < 4; i++)
        {
            assert.equal(reader.keep(`k${i}`), true);
        }
        assert.throws(()=>reader.keep('k4'), /holds 4 records/);
        assert.throws(()=>reader.with('k4', ()=>Promise.resolve()), /holds 4 records/);
        assert.equal(keeper.figures().entered, 4, 'the one refused was left');
        assert.equal(reader.with('k4', body=>body.length), 100, 'a sync read takes no entry');
    });

const CHANGES = /** @type {const} */ (['store', 'add', 'sub', 'and', 'or', 'xor', 'exchange',
    'compareExchange']);
const STOPPED = new Error('stopped by the probe');
const { Instance } = WebAssembly;
/** @type {Record<string, Function>} */
const real = Object.fromEntries([...CHANGES, 'load'].map(name=>[name,
    /** @type {any} */ (Atomics)[name]]));
/**
 * Whether changes count - those of every shared buffer but the identities' (the
 * cache's memory is one, its buffer made again as it grows) - the changes left
 * before the stop, and whether it came.
 */
const probe = { on: false, table: /** @type {ArrayBufferLike | null} */ (null), left: -1,
    dead: false };
test.before(()=>{
    for (const name of CHANGES)
    {
        /** @param {any} view @param {number} at @param {any[]} rest */
        const stopping = (view, at, ...rest)=>{
            if (probe.on && view.buffer instanceof SharedArrayBuffer && view.buffer !== probe.table)
            {
                if (probe.dead)
                {
                    return real.load(view, at);
                }
                if (probe.left-- === 0)
                {
                    probe.dead = true;
                    throw STOPPED;
                }
            }
            return real[name](view, at, ...rest);
        };
        /** @type {any} */ (Atomics)[name] = stopping;
    }
    // The crate's calls that change a record, one change each: a thread dead makes none either.
    WebAssembly.Instance = /** @type {any} */ (function(/** @type {WebAssembly.Module} */ module,
        /** @type {WebAssembly.Imports} */ imports)
    {
        const exports = Object.fromEntries(Object.entries(new Instance(module, imports).exports)
            .map(([name, call])=>[name, !name.startsWith('cache_') ? call
                : (/** @type {number[]} */ ...args)=>{
                    if (probe.on && probe.dead)
                    {
                        return 0;
                    }
                    if (probe.on && probe.left-- === 0)
                    {
                        probe.dead = true;
                        throw STOPPED;
                    }
                    return /** @type {Function} */ (call)(...args);
                }]));
        return { exports };
    });
});
test.after(()=>{
    WebAssembly.Instance = Instance;
    for (const [name, value] of Object.entries(real))
    {
        /** @type {any} */ (Atomics)[name] = value;
    }
});

/**
 * The operations of a long hold, each on a reader made for it: what it does
 * under the probe, after what it needs done before.
 *
 * @type {Record<string, (reader: import('./reader.js').Reader) => { before?: () => void,
 *     under: () => Promise<void> | void }>}
 */
const OPERATIONS = {
    'a read held': reader=>({ under: ()=>{
        reader.with('a', ()=>new Promise(()=>{}));
    } }),
    'a held read settles': reader=>{
        const hold = pending();
        /** @type {any} */
        let answer;
        return { before: ()=>{
            answer = reader.with('a', ()=>hold.promise);
        }, under: async()=>{
            hold.settle();
            await answer.catch((/** @type {unknown} */ e)=>{
                if (e !== STOPPED)
                {
                    throw e;
                }
            });
        } };
    },
    // The entry kept ready used by the first: the second's is the one made ready after it.
    'a second read held': reader=>({ before: ()=>{
        reader.with('a', ()=>new Promise(()=>{}));
    }, under: ()=>{
        reader.with('a', ()=>new Promise(()=>{}));
    } }),
    'a read held after a keep': reader=>({ before: ()=>{
        reader.keep('a');
    }, under: ()=>{
        reader.with('a', ()=>new Promise(()=>{}));
    } }),
    'a keep': reader=>({ under: ()=>{
        reader.keep('a');
    } }),
    'an unkeep': reader=>({ before: ()=>{
        reader.keep('a');
    }, under: ()=>{
        reader.unkeep('a');
    } }),
};

test('the death probe: a reader stopped between any two changes of a long hold, then said gone',
    async()=>{
        for (const [what, operation] of Object.entries(OPERATIONS))
        {
            for (let stop = 0; ; stop++)
            {
                const { keeper, identities, readerOf, table } = await cacheWithIdentities();
                const dying = readerOf();
                const other = readerOf();
                assert.equal(other.reader.put('a', bodyOf(1000, 3)), true);
                const { before, under } = operation(dying.reader);
                before?.();
                probe.on = true;
                probe.table = table;
                probe.left = stop;
                probe.dead = false;
                try
                {
                    await under();
                }
                catch (e){
                    if (e !== STOPPED)
                    {
                        throw e;
                    }
                }
                const stopped = probe.dead;
                probe.on = false;
                identities.gone(dying.identity.id);
                const index = viewIndex(keeper.shared);
                const id = index.find('a');
                const word = Atomics.load(index.cover(id), index.at(id) + R_STATE);
                const figures = keeper.figures();
                const at = `${what}, stopped at change ${stop}`;
                assert.equal(stateOf(word), HOT, at);
                assert.ok(readersOf(word) <= figures.entriesUndecided, `${at}: counted`
                    + ` ${readersOf(word)}, undecided ${figures.entriesUndecided}`);
                if (readersOf(word) === 0)
                {
                    assert.equal(keeper.coolNow('a'), true, `${at}: the body can leave`);
                }
                if (!stopped)
                {
                    break;
                }
            }
        }
    });

test('two readers of one identity each claim entries of their own: each keeps its name, the'
    + ' counts are right, and a close leaves only its own holds', async()=>{
    const { keeper, identities } = await cacheWithIdentities();
    const identity = identities.join();
    const calls = { ownThread: true, reserve: keeper.reserve, raise: (/** @type {string} */ name)=>keeper.raise(name),
        raiseLater: ()=>{}, drop: ()=>{} };
    const one = createReader({ shared: keeper.shared, keeper: calls, identity });
    const two = createReader({ shared: keeper.shared, keeper: calls, identity });
    assert.equal(one.put('a', bodyOf(1000, 1)), true);
    assert.equal(one.put('b', bodyOf(1000, 2)), true);
    assert.equal(one.keep('a'), true);
    assert.equal(two.keep('b'), true);
    assert.equal(keeper.figures().entered, 2, 'two entries, one a keep');
    assert.deepEqual([one.figures().keeping, two.figures().keeping], [1, 1]);
    one.close();
    assert.equal(keeper.figures().entered, 1, 'the other reader\'s keep held still');
    assert.equal(keeper.coolNow('b'), false, 'b is held: not cooled');
    assert.equal(keeper.coolNow('a'), true, 'a let go of');
    assert.equal(two.unkeep('b'), true);
    assert.equal(two.figures().leavesRefused, 0, 'its own leave not refused');
    assert.equal(keeper.figures().entered, 0);
    // Entries in use by one reader are no room for the other: the place's four in all.
    for (let k = 0; k < 4; k++)
    {
        assert.equal(two.keep('b'), true);
    }
    const three = createReader({ shared: keeper.shared, keeper: calls, identity });
    assert.throws(()=>three.keep('b'), /holds 4 records/);
    two.close();
    assert.equal(three.keep('b'), true, 'the entries free again, found by the other');
    three.close();
    assert.equal(keeper.figures().entered, 0);
});
