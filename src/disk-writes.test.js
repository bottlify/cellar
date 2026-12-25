/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a keeper wrote to the disk by prefix, and of it what left the disk with no read of it
 * there: written for nothing in this run (`diskWritesUnder`, `figures().diskWrites`).
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { bodyOf, cacheOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';

const KIB = 1024;

test('bodies written to the disk are counted by prefix, and those that left it unread: dropped,'
    + ' written anew, or gone by age; one read back there is none of them', async()=>{
    const { keeper, reader, step } = await cacheOf({ disk: memoryDisk() });
    const ends = ['a/', 'b/'].map(prefix=>keeper.countUnder(prefix));
    const by = { dropped: 0, anew: 0, evicted: 0, old: 0, other: 0 };
    const none = { times: 0, bytes: 0, unread: 0, unreadBytes: 0, unreadBy: by };
    assert.deepEqual(keeper.diskWritesUnder('a/'), none);
    assert.equal(keeper.diskWritesUnder('c/'), null, 'not counted');
    for (const name of ['a/dropped', 'a/anew', 'a/read', 'a/old', 'b/kept'])
    {
        reader.put(name, bodyOf(4 * KIB, 1));
    }
    // Large ones go to the disk alone, small ones gathered: one count for both.
    reader.put('b/large', bodyOf(40 * KIB, 1));
    step(200);
    const wrote = (/** @type {number} */ times, /** @type {number} */ kib, unread = 0,
        more = {})=>({ times, bytes: kib * KIB, unread, unreadBytes: unread * 4 * KIB,
        unreadBy: { ...by, ...more } });
    const two = { dropped: 4 * KIB, anew: 4 * KIB };
    assert.deepEqual(keeper.diskWritesUnder('a/'), wrote(4, 16));
    assert.deepEqual(keeper.diskWritesUnder('b/'), wrote(2, 44));
    keeper.drop('a/dropped');
    reader.put('a/anew', bodyOf(KIB, 2));
    assert.deepEqual(keeper.diskWritesUnder('a/'), wrote(4, 16, 2, two));
    assert.ok(reader.with('a/read', ()=>true, { wait: true }));
    keeper.drop('a/read');
    assert.deepEqual(keeper.diskWritesUnder('a/'), wrote(4, 16, 2, two),
        'read there first');
    keeper.drop('a/anew');
    assert.deepEqual(keeper.diskWritesUnder('a/'), wrote(4, 16, 2, two),
        'its new body never there');
    step(2000);
    assert.deepEqual(keeper.diskWritesUnder('a/'), wrote(4, 16, 3, { ...two, old: 4 * KIB }),
        'gone by age');
    const { diskWrites, written, writtenBytes } = keeper.figures();
    assert.deepEqual([diskWrites.times, diskWrites.bytes], [written, writtenBytes]);
    ends.forEach(end=>end());
    keeper.close();
});

test('a body read while it is written anew leaves its old copy unread; a page put out and read'
    + ' back into its place was read', async()=>{
    const { keeper, reader, step } = await cacheOf({ disk: memoryDisk() });
    reader.put('a', bodyOf(4 * KIB, 1));
    keeper.save();
    reader.with('a', ()=>{
        reader.put('a', bodyOf(4 * KIB, 2));
    });
    step(1);
    assert.equal(keeper.figures().diskWrites.unread, 1);
    assert.equal(keeper.evict('page', bodyOf(4 * KIB, 3)), true);
    assert.equal(keeper.evictAll(['page/1', 'page/2'], [bodyOf(4 * KIB, 3), bodyOf(4 * KIB, 4)]), 2);
    assert.equal(keeper.figures().diskWrites.times, 4);
    assert.equal(keeper.restore('page', new Uint8Array(4 * KIB)), true);
    keeper.drop('page');
    assert.equal(keeper.figures().diskWrites.unread, 1);
    keeper.drop('page/1');
    assert.equal(keeper.figures().diskWrites.unread, 2);
    keeper.close();
});

test('a body moved from pack to pack is written once', async()=>{
    const { keeper, reader, step } = await cacheOf({ disk: memoryDisk(), packBytes: 64 * KIB,
        goneAfterMs: 1e6 });
    reader.put('kept', bodyOf(8 * KIB, 1));
    reader.put('dead', bodyOf(50 * KIB, 2));
    step(200);
    await keeper.ready();
    reader.put('next', bodyOf(40 * KIB, 3));
    step(200);
    const { times } = keeper.figures().diskWrites;
    keeper.drop('dead');
    step(1);
    assert.equal(keeper.figures().compactedBytes, 8 * KIB);
    assert.equal(keeper.figures().diskWrites.times, times);
    assert.equal(keeper.figures().diskWrites.unread, 1, 'the dead one');
    keeper.close();
});

test('calls of the disk that hold the keeper\'s thread are counted by how long they take',
    async()=>{
        const disk = memoryDisk();
        let ms = 0;
        const slow = { ...disk, open: async(/** @type {string} */ name)=>{
            const file = await disk.open(name);
            /** @type {typeof file.write} */
            const write = (bytes, at)=>{
                for (const until = performance.now() + ms; performance.now() < until;)
                {
                    // The disk takes its time.
                }
                return file.write(bytes, at);
            };
            return { ...file, write };
        } };
        const { keeper, reader } = await cacheOf({ disk: slow, now: ()=>performance.now() });
        for (const [n, took] of [0, 10, 60].entries())
        {
            ms = took;
            reader.put(`b${n}`, bodyOf(40 * KIB, 1));
            keeper.save();
        }
        const { overMs, write, read } = keeper.figures().slowDiskCalls;
        assert.deepEqual(overMs, [8, 50, 200]);
        assert.ok(write[0] >= 2 && write[1] >= 1 && write[1] < write[0] && write[2] === 0,
            `${write}`);
        assert.deepEqual(read, [0, 0, 0]);
        keeper.close();
    });
