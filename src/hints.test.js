/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a body's owner tells the cache of it: cold now (`coolNow`: to the disk,
 * or away, at once, not after `coldAfterMs`), page in and keep (`keep`,
 * `keepLater`: brought back and kept hot until `unkeep`), a read that holds it
 * until a promise settles, and every body under a prefix gone (`dropPrefix`),
 * on the keeper's thread and through the remote keeper.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { bodyOf, cacheOf } from './cache.fixture.js';
import { createChannel, openClient } from './channel.js';
import { memoryDisk } from './disk.fixture.js';
import { createReader } from './reader.js';
import { answerKeeper, openKeeperClient, serveKeeperChannel } from './remote.js';
import { reserveFlags } from './shared.js';

/** A cache with a disk, its reader's calls the keeper's own, async ones too. */
/** @param {import('./keeper.js').Disk} [disk] */
const cacheWithDisk = async(disk = memoryDisk())=>{
    const cache = await cacheOf({ disk, coldAfterMs: 100 });
    const { keeper } = cache;
    const reader = createReader({ shared: keeper.shared, keeper: { ownThread: true,
        reserve: keeper.reserve, raise: name=>keeper.raise(name),
        raiseLater: name=>{
            keeper.raise(name);
        },
        raiseAsync: async name=>keeper.raise(name),
        drop: name=>{
            keeper.drop(name);
        },
        coolNow: name=>keeper.coolNow(name), release: prefix=>keeper.release(prefix) } });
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

test('a synchronous consumer failure releases its body before the next operation', async()=>{
    const { keeper, reader } = await cacheWithDisk();
    const short = Symbol('short write');
    assert.equal(reader.put('source', bodyOf(3000, 4)), true);
    for (let attempt = 0; attempt < 2; attempt++)
    {
        assert.throws(()=>reader.with('source', ()=>{
            assert.equal(keeper.figures().entered, 1);
            throw short;
        }), (/** @type {unknown} */ error)=>error === short);
        assert.equal(keeper.figures().entered, 0);
        assert.equal(reader.figures().holding, 0);
    }
    assert.equal(reader.coolNow('source'), true);
});

test('a read that returns a promise holds its body until the promise settles, with no limit in'
    + ' time, counted with the oldest hold\'s age', async()=>{
    const { keeper, reader, step } = await cacheWithDisk();
    const body = bodyOf(3000, 4);
    assert.equal(reader.put('h', body), true);
    /** @type {(value?: any) => void} */
    let settle = ()=>{};
    /** @type {Uint8Array | undefined} */
    let held;
    const answer = reader.with('h', view=>{
        held = view;
        return new Promise(resolve=>{
            settle = resolve;
        });
    });
    assert.ok(answer instanceof Promise, 'with answers a promise of what the read settled to');
    assert.equal(reader.figures().holding, 1);
    assert.equal(keeper.figures().entered, 1, 'the body has a reader in it while held');
    // Idle long past coldAfterMs, asked cold, and written anew: it stays where it lies.
    step(5000);
    assert.equal(reader.coolNow('h'), false, 'a held body is not cooled');
    assert.equal(reader.look('h'), 'hot');
    assert.equal(reader.put('h', bodyOf(3000, 5)), true, 'the name written anew while held');
    assert.deepEqual(held?.slice(), body, 'the held view still reads the body it was given');
    assert.ok(/** @type {number} */ (reader.figures().oldestHoldMs) >= 0);
    settle(held?.[0]);
    assert.equal(await answer, body[0]);
    assert.equal(reader.figures().holding, 0);
    assert.equal(reader.figures().oldestHoldMs, null, 'none held: no age');
    assert.equal(reader.figures().held, 1);
    assert.equal(keeper.figures().entered, 0, 'settled: the retired body let go of');

    // A promise that rejects lets go as well, and the rejection is the answer.
    const failed = reader.with('h', ()=>Promise.reject(new Error('read failed')));
    assert.equal(keeper.figures().entered, 1);
    await assert.rejects(/** @type {Promise<any>} */ (failed), /read failed/);
    assert.equal(keeper.figures().entered, 0);
    assert.equal(reader.figures().holding, 0);
});

test('drop by a prefix from a reader: every body under it goes, in memory and on the disk,'
    + ' one read found by no one and freed as its last reader leaves', async()=>{
    const disk = memoryDisk();
    const { keeper, reader, step } = await cacheWithDisk(disk);
    for (const name of ['texels/1/a', 'texels/1/b', 'texels/1/c', 'texels/10/a', 'reads/x'])
    {
        assert.equal(reader.put(name, bodyOf(1000, name.length), reserveFlags({ onlyCopy: true })),
            true, name);
    }
    assert.equal(reader.coolNow('texels/1/c'), true, 'one on the disk only');
    assert.equal(keeper.save(), true);
    /** @type {(value?: any) => void} */
    let settle = ()=>{};
    const held = reader.with('texels/1/a', ()=>new Promise(resolve=>{
        settle = resolve;
    }));
    /** @type {any} */
    let dropped;
    reader.with('texels/1/b', view=>{
        dropped = reader.dropPrefix('texels/1/');
        assert.equal(view[0], bodyOf(1000, 10)[0], 'the reader inside reads on');
    });
    assert.deepEqual(dropped, { bodies: 3, bytes: 3000, waiting: 2 },
        'the two read wait for their readers');
    for (const name of ['texels/1/a', 'texels/1/b', 'texels/1/c'])
    {
        assert.equal(reader.look(name), null, `${name}: no reader finds it`);
    }
    assert.equal(keeper.figures().droppedRead, 2);
    assert.equal(keeper.figures().entered, 1, 'the held read is still in its body');
    // The one its reader left is let go of; its room is the keeper's at its next placement.
    assert.equal(reader.put('other', bodyOf(100, 1)), true);
    assert.equal(keeper.under('texels/1/').hotBytes, 1000, 'the one left by its reader went');
    settle();
    await held;
    assert.equal(keeper.figures().entered, 0);
    step(1);
    assert.deepEqual(keeper.under('texels/1/'), { bodies: 0, bytes: 0, hotBytes: 0,
        placedBytes: 0 }, 'freed as the last reader left');
    for (const name of ['texels/10/a', 'reads/x'])
    {
        assert.equal(reader.look(name), 'hot', `${name} is not under the prefix`);
    }
    // The disk forgets them too: the next run finds none of them.
    assert.equal(keeper.save(), true);
    keeper.close();
    const next = await cacheWithDisk(disk);
    for (const name of ['texels/1/a', 'texels/1/b', 'texels/1/c'])
    {
        assert.equal(next.reader.look(name), null, `${name}: not the next run's`);
    }
    assert.equal(next.reader.look('reads/x'), 'cold', 'what was not dropped is');
    assert.throws(()=>reader.dropPrefix(/** @type {any} */ (7)), TypeError);
});

test('drop by a prefix through the remote keeper', async()=>{
    const cache = await cacheWithDisk();
    const memory = createChannel({ slots: 4, slotBytes: 512 });
    const { close } = serveKeeperChannel(memory, answerKeeper({ keeper: cache.keeper }));
    const client = openKeeperClient(openClient(memory));
    const reader = createReader({ shared: cache.keeper.shared, keeper: client.keeper });
    try
    {
        assert.equal(reader.put('fonts/1/a', bodyOf(5000, 1)), true);
        assert.equal(reader.put('fonts/1/b', bodyOf(3000, 2)), true);
        assert.equal(reader.put('fonts/2/a', bodyOf(100, 3)), true);
        const dropped = reader.with('fonts/1/a', ()=>reader.dropPrefix('fonts/1/'));
        assert.deepEqual(dropped, { bodies: 2, bytes: 8000, waiting: 1 });
        assert.equal(reader.look('fonts/1/a'), null);
        assert.equal(reader.look('fonts/2/a'), 'hot');
        assert.deepEqual(reader.dropPrefix('none/'), { bodies: 0, bytes: 0, waiting: 0 });
    }
    finally
    {
        close();
    }
    // A keeper's side that does not give `release` refuses the op, said where it was asked.
    const bareMemory = createChannel({ slots: 4, slotBytes: 512 });
    const bare = serveKeeperChannel(bareMemory, answerKeeper({ keeper: { ...cache.keeper,
        release: undefined } }));
    try
    {
        const bareReader = createReader({ shared: cache.keeper.shared,
            keeper: openKeeperClient(openClient(bareMemory)).keeper });
        assert.throws(()=>bareReader.dropPrefix('fonts/'), /no bodies are dropped by a prefix/);
    }
    finally
    {
        bare.close();
    }
});
