/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The names under a prefix, read from the index by a reader: committed bodies
 * hot, cold or being moved, nothing reserved, held or gone, each name once and
 * unit for unit.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { bodyOf, cacheOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { H_COUNT, MOVING, R_STATE, stateWord, viewIndex } from './shared.js';

/** @param {string[]} names */
const sorted = names=>[...names].sort();

test('the names under a prefix: hot and cold bodies, not one reserved, held, dropped or under'
    + ' another prefix; a name written anew is there once', async()=>{
    const { reader, keeper, step } = await cacheOf({ disk: memoryDisk() });
    for (const name of ['t/a', 't/b', 't/c', 'u/a', 't'])
    {
        assert.equal(reader.put(name, bodyOf(100, name.length)), true);
    }
    step(150);
    assert.equal(reader.look('t/a'), 'cold');
    assert.equal(reader.put('t/d', bodyOf(100, 4)), true);
    assert.ok(reader.reserve('t/e', 100) !== null, 'reserved, not committed');
    assert.ok(reader.hold('t/f', 100) !== null, 'memory held');
    reader.drop('t/b');
    assert.deepEqual(sorted(reader.names('t/')), ['t/a', 't/c', 't/d']);
    assert.equal(reader.countNames('t/'), 3);
    assert.deepEqual(sorted(reader.names('t')), ['t', 't/a', 't/c', 't/d']);
    assert.deepEqual(sorted(reader.names('')), ['t', 't/a', 't/c', 't/d', 'u/a']);
    assert.deepEqual(reader.names('v/'), []);
    reader.commit('t/e');
    assert.deepEqual(sorted(reader.names('t/')), ['t/a', 't/c', 't/d', 't/e'], 'once committed');
    // Written anew while read: the old record retired, the name the new one's.
    await reader.with('t/c', async()=>{
        assert.equal(reader.put('t/c', bodyOf(200, 9)), true);
        assert.deepEqual(sorted(reader.names('t/')), ['t/a', 't/c', 't/d', 't/e']);
        assert.equal(reader.countNames('t/'), 4);
    });
    // Dropped while read: found by no reader, named by no walk.
    await reader.with('t/d', async()=>{
        reader.drop('t/d');
        assert.deepEqual(sorted(reader.names('t/')), ['t/a', 't/c', 't/e']);
        assert.equal(reader.countNames('t/'), 3);
    });
    // Being moved by the keeper: there, as `look` says cold.
    const index = viewIndex(keeper.shared);
    const id = index.find('t/e');
    const words = index.cover(id);
    const at = index.at(id) + R_STATE;
    const was = Atomics.exchange(words, at, stateWord(MOVING));
    assert.ok(reader.names('t/').includes('t/e'));
    assert.equal(reader.countNames('t/'), 3);
    Atomics.store(words, at, was);
    keeper.close();
});

test('a count follows a replacement that added a record during the walk', async t=>{
    const { reader, keeper } = await cacheOf({});
    const name = 'held/one';
    assert.equal(reader.put(name, bodyOf(10, 1)), true);
    const index = viewIndex(keeper.shared);
    const header = index.header;
    const load = Atomics.load;
    let replaced = false;
    await reader.with(name, async()=>{
        const hook = t.mock.method(Atomics, 'load',
            /** @param {Int32Array} words @param {number} at */
            (words, at)=>{
                const value = load(words, at);
                if (!replaced && words.length === header.length
                    && words.byteOffset === header.byteOffset && at === H_COUNT)
                {
                    replaced = true;
                    assert.equal(reader.put(name, bodyOf(11, 2)), true);
                    assert.ok(load(header, H_COUNT) > value);
                }
                return value;
            });
        try
        {
            assert.equal(reader.countNames('held/', 'one'), 1);
            assert.ok(replaced);
        }
        finally
        {
            hook.mock.restore();
        }
    });
    keeper.close();
});

test('counts match literal overlapping prefixes and suffixes without listing names', async()=>{
    const { reader, keeper } = await cacheOf({});
    for (const name of ['', 'a', 'aaa', 'a/file', 'ab/file', 'b/file', 'a/😀', 'a/\ud800'])
    {
        assert.equal(reader.put(name, bodyOf(10, 1)), true);
    }
    for (const prefix of ['', 'a', 'aa', 'a/\ud83d', 'other'])
    {
        for (const suffix of ['', 'aa', 'file', '\ude00', '\ud800', 'too long'])
        {
            const expected = reader.names(prefix).filter(name=>name.endsWith(suffix)).length;
            assert.equal(reader.countNames(prefix, suffix), expected);
        }
    }
    assert.throws(()=>reader.countNames('', /** @type {any} */ (7)), TypeError);
    assert.throws(()=>reader.countNames(/** @type {any} */ (null)), TypeError);
    keeper.close();
});

test('names are UTF-16 units: a prefix ending in a lone surrogate matches unit for unit, and a'
    + ' name with lone surrogates comes back as it was put', async()=>{
    const { reader } = await cacheOf({});
    const names = ['s/\ud800', 's/𐀀', 's/\udc00x', 's/😀', 's/x\ud800'];
    for (const name of names)
    {
        assert.equal(reader.put(name, bodyOf(10, 1)), true);
    }
    assert.deepEqual(sorted(reader.names('s/')), sorted(names));
    assert.deepEqual(sorted(reader.names('s/\ud800')), ['s/\ud800', 's/𐀀']);
    assert.deepEqual(reader.names('s/\udc00'), ['s/\udc00x']);
    assert.deepEqual(reader.names('s/\ud83d'), ['s/😀']);
    assert.throws(()=>reader.names(/** @type {any} */ (7)), TypeError);
});

test('the names under a prefix after the keeper packed the names together: read where they lie'
    + ' now', async()=>{
    const { reader, keeper, step } = await cacheOf({ budget: 16 << 20, segmentBytes: 1 << 20 });
    const long = 'x'.repeat(2000);
    for (let n = 0; n < 40; n++)
    {
        assert.equal(reader.put(`gone/${n}/${long}`, bodyOf(10, n)), true);
    }
    for (let n = 0; n < 5; n++)
    {
        assert.equal(reader.put(`kept/${n}`, bodyOf(10, n)), true);
    }
    reader.dropPrefix('gone/');
    const packed = keeper.figures().namesPacked;
    step(10);
    step(10);
    assert.ok(keeper.figures().namesPacked > packed, 'packed');
    assert.deepEqual(sorted(reader.names('kept/')), ['kept/0', 'kept/1', 'kept/2', 'kept/3',
        'kept/4']);
    assert.deepEqual(reader.names('gone/'), []);
    assert.equal(reader.countNames('kept/'), 5);
    assert.equal(reader.countNames('gone/'), 0);
    assert.equal(reader.countNames('kept/', '/2'), 1);
});
