/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The keeper as a machine's page file: pages put out from where they lie in
 * memory the keeper does not place (`evict`), read back to their own place
 * (`restore`), forgotten when freed (`drop`).
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { createArena } from './arena.js';
import { bodyOf, cacheOf } from './cache.fixture.js';
import { createChannel, openClient } from './channel.js';
import { memoryDisk } from './disk.fixture.js';
import { answerKeeper, openKeeperClient, serveKeeperChannel } from './remote.js';
import { reserveFlags } from './shared.js';

const KIB = 1024;

/** A machine's RAM: shared memory the keeper does not place. @param {number} bytes */
const ramOf = bytes=>new Uint8Array(new SharedArrayBuffer(bytes));

/** The same order on every run, shuffled. @param {number} count */
const shuffled = count=>{
    const order = Array.from({ length: count }, (_, i)=>i);
    let seed = 12345;
    for (let i = count - 1; i > 0; i--)
    {
        seed = (seed * 1103515245 + 12345) >>> 0;
        const j = seed % (i + 1);
        [order[i], order[j]] = [order[j], order[i]];
    }
    return order;
};

/** The pack files on `disk` and the bytes they hold. @param {ReturnType<typeof memoryDisk>} disk */
const packsOn = disk=>[...disk.files].filter(([name])=>name.startsWith('pack-'))
    .map(([name, bytes])=>[name, bytes.length]);

test('a page put out comes back to its place byte for byte, 4 KiB and 64 KiB', async()=>{
    const { keeper } = await cacheOf({ disk: memoryDisk() });
    for (const size of [4 * KIB, 64 * KIB])
    {
        const ram = ramOf(size);
        ram.set(bodyOf(size, size));
        assert.equal(keeper.evict(`page/${size}`, ram), true);
        ram.fill(0xee);
        assert.equal(keeper.restore(`page/${size}`, ram), true);
        assert.deepEqual(ram, Uint8Array.from(bodyOf(size, size)));
    }
    assert.equal(keeper.figures().pagesOut, 2);
    assert.equal(keeper.figures().pagesIn, 2);
});

test('a thousand pages put out, their memory used again, come back in any order', async()=>{
    const { keeper } = await cacheOf({ disk: memoryDisk() });
    const count = 1000;
    const ram = ramOf(count * 4 * KIB);
    const pageAt = (/** @type {number} */ n)=>ram.subarray(n * 4 * KIB, (n + 1) * 4 * KIB);
    for (let n = 0; n < count; n++)
    {
        pageAt(n).set(bodyOf(4 * KIB, n));
    }
    // A page-out of fifty at a time, and the rest one by one.
    for (let n = 0; n < 500; n += 50)
    {
        const names = Array.from({ length: 50 }, (_, i)=>`page/${n + i}`);
        assert.equal(keeper.evictAll(names, names.map((_, i)=>pageAt(n + i))), 50);
    }
    for (let n = 500; n < count; n++)
    {
        assert.equal(keeper.evict(`page/${n}`, pageAt(n)), true);
    }
    ram.fill(0x5a);
    for (const n of shuffled(count))
    {
        assert.equal(keeper.restore(`page/${n}`, pageAt(n)), true, `page ${n}`);
    }
    for (let n = 0; n < count; n++)
    {
        assert.deepEqual(pageAt(n), Uint8Array.from(bodyOf(4 * KIB, n)), `page ${n}`);
    }
});

test('pages that go out together go in one write, as many as a piece of 1 MiB holds', async()=>{
    const disk = memoryDisk();
    let writes = 0;
    const open = disk.open.bind(disk);
    disk.open = async(/** @type {string} */ name)=>{
        const file = await open(name);
        const write = file.write.bind(file);
        file.write = (/** @type {Uint8Array} */ view, /** @type {{ at: number }} */ at)=>{
            writes += name.startsWith('pack-') ? 1 : 0;
            return write(view, at);
        };
        return file;
    };
    const { keeper } = await cacheOf({ disk });
    const ram = ramOf(512 * KIB);
    const names = Array.from({ length: 8 }, (_, i)=>`page/${i}`);
    const views = names.map((_, i)=>ram.subarray(i * 64 * KIB, (i + 1) * 64 * KIB));
    writes = 0;
    assert.equal(keeper.evictAll(names, views), 8);
    assert.equal(writes, 1, 'eight pages of 64 KiB, one write');
});

test('restore of a name with no body is false, and asks a view as long as the body', async()=>{
    const { keeper } = await cacheOf({ disk: memoryDisk() });
    assert.equal(keeper.restore('page/none', ramOf(4 * KIB)), false);
    keeper.evict('page/1', ramOf(4 * KIB));
    assert.throws(()=>keeper.restore('page/1', ramOf(8 * KIB)), RangeError);
    assert.throws(()=>keeper.evict('page/2', ramOf(4 * KIB), reserveFlags({ idle: 'stay' })),
        RangeError, 'only the disk for this run');
    assert.throws(()=>keeper.evictAll(['a', 'b'], [ramOf(4 * KIB)]), RangeError);
});

test('without a disk a page cannot go out, and nothing is changed', async()=>{
    const { keeper } = await cacheOf();
    assert.equal(keeper.evict('page/1', ramOf(4 * KIB)), false);
    assert.equal(keeper.restore('page/1', ramOf(4 * KIB)), false);
});

test('a page put out anew is the name\'s, and a hot body of the name is no longer its',
    async()=>{
        const { keeper, reader } = await cacheOf({ disk: memoryDisk() });
        const ram = ramOf(4 * KIB);
        ram.set(bodyOf(4 * KIB, 1));
        keeper.evict('page/1', ram);
        ram.set(bodyOf(4 * KIB, 2));
        keeper.evict('page/1', ram);
        ram.fill(0);
        keeper.restore('page/1', ram);
        assert.deepEqual(ram, Uint8Array.from(bodyOf(4 * KIB, 2)), 'the later page');
        reader.put('page/2', bodyOf(4 * KIB, 3));
        const placed = keeper.figures().placedBytes;
        ram.set(bodyOf(4 * KIB, 4));
        keeper.evict('page/2', ram);
        assert.equal(keeper.figures().placedBytes, placed - 4 * KIB, 'its room given back');
        assert.equal(reader.look('page/2'), 'cold');
        ram.fill(0);
        keeper.restore('page/2', ram);
        assert.deepEqual(ram, Uint8Array.from(bodyOf(4 * KIB, 4)));
    });

test('a hot body is read into a given place as a cold one is', async()=>{
    const { keeper, reader } = await cacheOf({ disk: memoryDisk() });
    reader.put('body', bodyOf(5000, 9));
    const view = ramOf(5000);
    assert.equal(keeper.restore('body', view), true);
    assert.deepEqual(view, Uint8Array.from(bodyOf(5000, 9)));
});

test('pages put out stay however long idle and however full the cache', async()=>{
    const { keeper, reader, step } = await cacheOf({ disk: memoryDisk(), goneAfterMs: 1000 });
    const ram = ramOf(4 * KIB);
    ram.set(bodyOf(4 * KIB, 6));
    keeper.evict('page/1', ram);
    for (let i = 0; i < 12; i++)
    {
        reader.put(`n${i}`, bodyOf(32 * KIB, i));
    }
    step(5000);
    ram.fill(0);
    assert.equal(keeper.restore('page/1', ram), true);
    assert.deepEqual(ram, Uint8Array.from(bodyOf(4 * KIB, 6)));
});

test('pages put out and dropped are on no index after a save, and their pack goes once full',
    async()=>{
        // Packs of 64 KiB: sixteen pages fill one, the next page opens the next.
        const disk = memoryDisk();
        const { keeper } = await cacheOf({ disk, packBytes: 64 * KIB });
        const ram = ramOf(64 * KIB);
        const names = Array.from({ length: 16 }, (_, i)=>`page/${i}`);
        const views = names.map((_, i)=>ram.subarray(i * 4 * KIB, (i + 1) * 4 * KIB));
        assert.equal(keeper.evictAll(names, views), 16);
        assert.equal(keeper.save(), true);
        for (const name of names)
        {
            assert.equal(keeper.drop(name), true);
        }
        assert.equal(keeper.restore('page/0', views[0]), false, 'forgotten');
        assert.equal(keeper.save(), true);
        // The pack bodies go to holds dead bytes until it is full; then the next.
        await new Promise(resolve=>setTimeout(resolve, 0));
        assert.equal(keeper.evict('page/next', views[0]), true, 'into the next pack');
        keeper.drop('page/next');
        assert.equal(keeper.save(), true);
        assert.equal(keeper.save(), true);
        await new Promise(resolve=>setTimeout(resolve, 0));
        assert.deepEqual(packsOn(disk).filter(([name])=>name === 'pack-0'), [],
            'the first pack, all dead, is gone');
        assert.equal(keeper.figures().packsRemoved, 1);
        keeper.close();
        assert.equal((await cacheOf({ disk })).keeper.figures().loaded, 0, 'no index names a page');
    });

test('a page kept on the disk comes back in the next run; one of this run does not', async()=>{
    const disk = memoryDisk();
    const first = await cacheOf({ disk });
    const ram = ramOf(8 * KIB);
    ram.set(bodyOf(8 * KIB, 4));
    assert.equal(first.keeper.evict('page/kept', ram.subarray(0, 4 * KIB)), true);
    assert.equal(first.keeper.evict('page/run', ram.subarray(4 * KIB),
        reserveFlags({ disk: 'run' })), true);
    assert.equal(first.keeper.save(), true);
    first.keeper.close();
    const second = await cacheOf({ disk });
    const back = ramOf(4 * KIB);
    assert.equal(second.keeper.restore('page/kept', back), true);
    assert.deepEqual(back, Uint8Array.from(bodyOf(8 * KIB, 4).subarray(0, 4 * KIB)));
    assert.equal(second.keeper.restore('page/run', back), false);
});

test('through the remote keeper a page is a range of the memory both sides share', async()=>{
    const { keeper } = await cacheOf({ disk: memoryDisk() });
    const pages = ramOf(16 * KIB);
    const memory = createChannel({ slots: 4, slotBytes: 512 });
    const served = serveKeeperChannel(memory, answerKeeper({ keeper, pages }));
    const client = openKeeperClient(openClient(memory));
    try
    {
        pages.set(bodyOf(4 * KIB, 3), 4 * KIB);
        assert.equal(await client.evictLater('page/1', 4 * KIB, 4 * KIB), true);
        pages.fill(0);
        assert.equal(await client.restoreLater('page/1', 8 * KIB, 4 * KIB), true,
            'read back to another place');
        assert.deepEqual(pages.subarray(8 * KIB, 12 * KIB), Uint8Array.from(bodyOf(4 * KIB, 3)));
        assert.equal(await client.restoreLater('page/none', 0, 4 * KIB), false);
        await assert.rejects(client.evictLater('page/2', 15 * KIB, 4 * KIB), /not in the pages/);
        await assert.rejects(client.restoreLater('page/1', 0, 8 * KIB), /4096 bytes, not 8192/);
        assert.throws(()=>client.evictLater('page/3', -1, 4 * KIB), RangeError);
        // 4 GiB from 0 ends where a range may, and is no length a word holds.
        assert.throws(()=>client.evictLater('page/3', 0, 2 ** 32), RangeError);
        assert.throws(()=>client.evict('page/3', 0, 2 ** 32), RangeError);
    }
    finally
    {
        served.close();
        await served.ended;
    }
});

test('through the remote keeper the pages may be a memory that grows: a page past its first'
    + ' length is put out and read back', async()=>{
    const { keeper } = await cacheOf({ disk: memoryDisk() });
    const pages = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
    const memory = createChannel({ slots: 4, slotBytes: 512 });
    const served = serveKeeperChannel(memory, answerKeeper({ keeper, pages }));
    const client = openKeeperClient(openClient(memory));
    try
    {
        pages.grow(2);
        new Uint8Array(pages.buffer).set(bodyOf(4 * KIB, 5), 128 * KIB);
        assert.equal(await client.evictLater('page/far', 128 * KIB, 4 * KIB), true);
        assert.equal(await client.restoreLater('page/far', 160 * KIB, 4 * KIB), true);
        assert.deepEqual(new Uint8Array(pages.buffer, 160 * KIB, 4 * KIB),
            Uint8Array.from(bodyOf(4 * KIB, 5)));
        await assert.rejects(client.evictLater('page/2', 190 * KIB, 4 * KIB), /not in the pages/);
    }
    finally
    {
        served.close();
        await served.ended;
    }
});

test('a remote keeper given no pages refuses a page as a failure', async()=>{
    const { keeper } = await cacheOf({ disk: memoryDisk() });
    const memory = createChannel({ slots: 4, slotBytes: 512 });
    const served = serveKeeperChannel(memory, answerKeeper({ keeper }));
    const client = openKeeperClient(openClient(memory));
    try
    {
        await assert.rejects(client.evictLater('page/1', 0, 4 * KIB), /no pages are shared/);
    }
    finally
    {
        served.close();
        await served.ended;
    }
});

/**
 * A memory disk that keeps the view of every pack write in `cut.views`, and
 * writes half of each from the `cut.from`th on (0 the first).
 */
const watchedDisk = ()=>{
    const disk = memoryDisk();
    /** @type {{ from: number, views: Uint8Array[] }} */
    const cut = { from: Infinity, views: [] };
    const open = disk.open.bind(disk);
    disk.open = async(/** @type {string} */ name)=>{
        const file = await open(name);
        const write = file.write.bind(file);
        file.write = (/** @type {Uint8Array} */ view, /** @type {{ at: number }} */ at)=>{
            if (!name.startsWith('pack-'))
            {
                return write(view, at);
            }
            const short = cut.views.length >= cut.from;
            cut.views.push(view);
            return write(short ? view.subarray(0, view.length >>> 1) : view, at);
        };
        return file;
    };
    return { disk, cut };
};

test('pages past the packs open go out as far as a pack is open, the rest asked again once the next'
    + ' is: each written once, nothing dead on the disk', async()=>{
    const { keeper } = await cacheOf({ disk: memoryDisk(), packBytes: 1024 * KIB,
        budget: 16 * 1024 * KIB, segmentBytes: 1024 * KIB });
    const ram = ramOf(3 * 1024 * KIB);
    ram.set(Uint8Array.from({ length: ram.length }, (_, i)=>i * 7 + (i >>> 16)));
    const names = ['a', 'b', 'c'];
    const views = names.map((_, i)=>ram.subarray(i * 1024 * KIB, (i + 1) * 1024 * KIB));
    let out = 0;
    for (let tries = 0; tries < 6 && out < names.length; tries++)
    {
        await keeper.ready();
        out += keeper.evictAll(names.slice(out), views.slice(out));
    }
    assert.equal(out, 3, 'every page out');
    assert.equal(keeper.figures().deadDiskBytes, 0, 'none written twice');
    const back = ramOf(1024 * KIB);
    for (const [i, name] of names.entries())
    {
        assert.equal(keeper.restore(name, back), true, name);
        assert.deepEqual(back, views[i], name);
    }
});

test('a page the disk cuts short leaves the name\'s hot body as it was, read and dropped; a batch'
    + ' cut midway has the pages before the cut out', async()=>{
    const { disk, cut } = watchedDisk();
    const { keeper, reader } = await cacheOf({ disk, budget: 16 * 1024 * KIB,
        segmentBytes: 1024 * KIB });
    await keeper.ready();
    assert.equal(reader.put('p', bodyOf(4 * KIB, 1)), true);
    cut.from = cut.views.length;
    assert.equal(keeper.evict('p', ramOf(4 * KIB).fill(9)), false);
    cut.from = Infinity;
    assert.equal(reader.look('p'), 'hot');
    const back = ramOf(4 * KIB);
    assert.equal(keeper.restore('p', back), true);
    assert.deepEqual(back, Uint8Array.from(bodyOf(4 * KIB, 1)));
    assert.equal(keeper.drop('p'), true);
    // Two pages of 768 KiB go in a write each: the second cut.
    await keeper.ready();
    assert.equal(reader.put('second', bodyOf(8 * KIB, 2)), true);
    const ram = ramOf(1536 * KIB).fill(3);
    cut.from = cut.views.length + 1;
    assert.equal(keeper.evictAll(['first', 'second'],
        [ram.subarray(0, 768 * KIB), ram.subarray(768 * KIB)]), 1, 'the first out');
    cut.from = Infinity;
    assert.equal(reader.look('second'), 'hot', 'the second as it was');
    assert.equal(keeper.restore('first', ram.subarray(0, 768 * KIB)), true);
    assert.equal(keeper.figures().pagesOut, 1);
});

test('a name twice in one batch is refused before anything is written', async()=>{
    const { keeper } = await cacheOf({ disk: memoryDisk() });
    await keeper.ready();
    const ram = ramOf(8 * KIB);
    assert.throws(()=>keeper.evictAll(['a', 'a'], [ram.subarray(0, 4 * KIB),
        ram.subarray(4 * KIB)]), RangeError);
    assert.deepEqual([keeper.figures().pagesOut, keeper.figures().liveDiskBytes], [0, 0]);
});

test('pages lying one after another in one memory go out as that memory, no copy made', async()=>{
    const { disk, cut } = watchedDisk();
    const { keeper } = await cacheOf({ disk });
    await keeper.ready();
    const ram = ramOf(512 * KIB);
    const names = Array.from({ length: 8 }, (_, i)=>`page/${i}`);
    assert.equal(keeper.evictAll(names, names.map((_, i)=>ram.subarray(i * 64 * KIB,
        (i + 1) * 64 * KIB))), 8);
    assert.equal(cut.views.length, 1);
    assert.equal(cut.views[0].buffer, ram.buffer, 'written from where the pages lie');
    assert.equal(cut.views[0].length, 512 * KIB);
});

test('a batch the keeper\'s piece has no memory for midway has the pages before it out, and none'
    + ' dead', async()=>{
    const memory = createArena({ bytes: 0, most: 64 * 1024 * KIB });
    const refuse = { piece: false };
    const take = memory.take;
    memory.take = (/** @type {number} */ bytes, /** @type {number | undefined} */ align)=>(
        refuse.piece && bytes === 8 * KIB ? -1 : take(bytes, align));
    const { keeper } = await cacheOf({ memory, disk: memoryDisk(), budget: 16 * 1024 * KIB,
        segmentBytes: 1024 * KIB });
    await keeper.ready();
    // A page of 1 MiB alone, written from where it lies; then two apart, gathered into the piece.
    const big = ramOf(1024 * KIB).fill(1);
    const small = [ramOf(4 * KIB).fill(2), ramOf(4 * KIB).fill(3)];
    refuse.piece = true;
    assert.equal(keeper.evictAll(['big', 's0', 's1'], [big, ...small]), 1);
    refuse.piece = false;
    assert.equal(keeper.figures().deadDiskBytes, 0);
    assert.equal(keeper.evictAll(['s0', 's1'], small), 2, 'asked again, out');
    const back = ramOf(1024 * KIB);
    assert.equal(keeper.restore('big', back), true);
    assert.deepEqual(back, big);
});

test('a batch that runs past the pack open while the next is not open yet goes on in it, past'
    + ' its size: all of it out, none refused', async()=>{
    const { keeper } = await cacheOf({ disk: memoryDisk(), packBytes: 256 * KIB,
        budget: 16 * 1024 * KIB, segmentBytes: 1024 * KIB });
    await keeper.ready();
    const ram = ramOf(1024 * KIB);
    // The first pack filled, the next half: the one after opens behind a promise.
    assert.equal(keeper.evict('a', ram.subarray(0, 256 * KIB)), true);
    await keeper.ready();
    assert.equal(keeper.evict('b', ram.subarray(256 * KIB, 384 * KIB)), true);
    const names = ['p0', 'p1', 'p2', 'p3'];
    const pages = names.map((_, i)=>ram.subarray((384 + i * 64) * KIB, (448 + i * 64) * KIB));
    assert.equal(keeper.evictAll(names, pages), 4, 'the half left holds two, the rest past it');
    assert.equal(keeper.figures().packNotOpen, 0);
    assert.equal(keeper.figures().deadDiskBytes, 0);
    for (const [i, name] of names.entries())
    {
        const back = ramOf(64 * KIB);
        assert.equal(keeper.restore(name, back), true);
        assert.deepEqual(back, pages[i]);
    }
});

test('a batch with room on the disk for its first page alone puts out the first, the rest'
    + ' left', async()=>{
    const { keeper } = await cacheOf({ disk: memoryDisk(), diskBytes: 8 * KIB });
    await keeper.ready();
    assert.equal(keeper.evict('before', ramOf(4 * KIB)), true);
    const ram = ramOf(8 * KIB).fill(5);
    assert.equal(keeper.evictAll(['first', 'second'], [ram.subarray(0, 4 * KIB),
        ram.subarray(4 * KIB)]), 1, 'the first out');
    assert.equal(keeper.figures().diskBytes, 8 * KIB);
    const back = ramOf(4 * KIB);
    assert.equal(keeper.restore('first', back), true);
    assert.deepEqual(back, ram.subarray(0, 4 * KIB));
});
