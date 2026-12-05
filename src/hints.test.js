/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a body's owner tells the cache of it: cold now (`coolNow`: to the disk,
 * or away, at once, not after `coldAfterMs`), and page in and keep (`keep`,
 * `keepLater`: brought back and kept hot until `unkeep`), on the keeper's
 * thread and through the remote keeper.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { bodyOf, cacheOf } from './cache.fixture.js';
import { createChannel, openClient } from './channel.js';
import { memoryDisk } from './disk.fixture.js';
import { createReader } from './reader.js';
import { answerKeeper, openKeeperClient, serveKeeperChannel } from './remote.js';
import { reserveFlags } from './shared.js';

/** A cache with a disk, its reader's calls the keeper's own, async ones too. */
const cacheWithDisk = async()=>{
    const cache = await cacheOf({ disk: memoryDisk(), coldAfterMs: 100 });
    const { keeper } = cache;
    const reader = createReader({ shared: keeper.shared, keeper: {
        reserve: keeper.reserve, raise: name=>keeper.raise(name),
        raiseLater: name=>{
            keeper.raise(name);
        },
        raiseAsync: async name=>keeper.raise(name),
        drop: name=>{
            keeper.drop(name);
        },
        coolNow: name=>keeper.coolNow(name) } });
    return { ...cache, reader };
};

test('cold now: a body goes to the disk at once, an only copy written first, and comes back',
    async()=>{
        const { keeper, reader } = await cacheWithDisk();
        const body = bodyOf(5000, 3);
        assert.equal(reader.put('a', body, reserveFlags({ onlyCopy: true })), true);
        assert.equal(reader.coolNow('a'), true);
        assert.equal(reader.look('a'), 'cold', 'not after coldAfterMs: now');
        assert.equal(keeper.figures().cooledNow, 1);
        assert.deepEqual(reader.with('a', view=>view.slice(), { wait: true }), body);
        assert.equal(reader.coolNow('nothing'), false, 'no body: nothing to cool');
    });

test('cold now is refused, and said, for a body read or written now', async()=>{
    const { keeper, reader } = await cacheWithDisk();
    assert.equal(reader.put('read', bodyOf(100, 1)), true);
    assert.equal(reader.with('read', ()=>reader.coolNow('read')), false, 'read now');
    assert.ok(reader.reserve('written', 100));
    assert.equal(reader.coolNow('written'), false, 'written now');
    assert.equal(keeper.figures().coolNowRefused, 2);
    assert.equal(reader.look('read'), 'hot');
    reader.commit('written');
});

test('page in and keep: a cold body comes back and stays hot until let go, a pin counted',
    async()=>{
        const { keeper, reader, step } = await cacheWithDisk();
        const body = bodyOf(3000, 7);
        assert.equal(reader.put('k', body), true);
        step(150);
        assert.equal(reader.look('k'), 'cold');
        assert.equal(reader.keep('k'), true);
        assert.equal(reader.look('k'), 'hot');
        // Idle past coldAfterMs, and asked cold: kept, it stays.
        step(1000);
        assert.equal(reader.look('k'), 'hot', 'a kept body does not go cold when idle');
        assert.equal(reader.coolNow('k'), false, 'nor when asked');
        assert.equal(reader.figures().keeping, 1, 'a pin not let go of shows');
        assert.equal(keeper.figures().entered, 1);
        assert.deepEqual(reader.with('k', view=>view.slice()), body);
        assert.equal(reader.unkeep('k'), true);
        assert.equal(reader.unkeep('k'), false, 'once');
        assert.equal(reader.figures().keeping, 0);
        assert.equal(keeper.figures().entered, 0);
        step(150);
        assert.equal(reader.look('k'), 'cold', 'let go of, idle again');
        assert.equal(await reader.keepLater('k'), true, 'the same without blocking');
        assert.equal(reader.look('k'), 'hot');
        assert.equal(reader.keep('none'), false, 'no body: nothing kept');
        assert.equal(reader.figures().keeping, 1);
    });

test('cold now and keep through the remote keeper', async()=>{
    const cache = await cacheWithDisk();
    const memory = createChannel({ slots: 4, slotBytes: 512 });
    const { close } = serveKeeperChannel(memory, answerKeeper({ keeper: cache.keeper }));
    const client = openKeeperClient(openClient(memory));
    const reader = createReader({ shared: cache.keeper.shared, keeper: client.keeper });
    try
    {
        const body = bodyOf(2000, 9);
        assert.equal(reader.put('r', body, reserveFlags({ onlyCopy: true })), true);
        assert.equal(reader.coolNow('r'), true);
        assert.equal(reader.look('r'), 'cold');
        assert.equal(reader.keep('r'), true);
        assert.equal(reader.look('r'), 'hot');
        assert.equal(reader.coolNow('r'), false, 'kept: refused');
        assert.equal(reader.unkeep('r'), true);
        assert.equal(reader.coolNow('r'), true);
        assert.equal(await reader.keepLater('r'), true);
        assert.deepEqual(reader.with('r', view=>view.slice()), body);
    }
    finally
    {
        close();
    }
});

test('a name written anew while its old body is kept is kept again; unkeep lets the oldest go'
    + ' first', async()=>{
    const { keeper, reader } = await cacheWithDisk();
    assert.equal(reader.put('x', bodyOf(100, 1)), true);
    assert.equal(reader.keep('x'), true, 'kept');
    assert.equal(reader.put('x', bodyOf(100, 2)), true, 'written anew while kept');
    assert.equal(reader.with('x', body=>body[0]), bodyOf(100, 2)[0], 'the name reads its new body');
    assert.equal(reader.keep('x'), true, 'the name has a body: keep it');
    assert.equal(reader.keep('x'), true, 'and again');
    assert.equal(reader.figures().keeping, 3);
    assert.equal(keeper.figures().entered, 2, 'the retired body and the new one');
    assert.equal(reader.unkeep('x'), true);
    assert.equal(keeper.figures().entered, 1, 'the retired body let go of first');
    assert.equal(reader.unkeep('x'), true);
    assert.equal(reader.unkeep('x'), true);
    assert.equal(reader.unkeep('x'), false);
    assert.equal(keeper.figures().entered, 0);
});

test('cold now of a name with no body is no refusal', async()=>{
    const { keeper, reader } = await cacheWithDisk();
    assert.equal(reader.put('gone', bodyOf(100, 1)), true);
    reader.drop('gone');
    assert.equal(reader.coolNow('gone'), false);
    assert.equal(reader.coolNow('never'), false);
    assert.equal(keeper.figures().coolNowRefused, 0);
});
