/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { memoryDisk } from './disk.fixture.js';
import { cacheOf } from './cache.fixture.js';
import { reserveFlags } from './shared.js';

const KIB = 1024;
const MIB = 1024 * KIB;
const roomy = { budget: 64 * MIB, segmentBytes: 16 * MIB, coldAfterMs: 1e6, goneAfterMs: 1e6 };

/** @param {any} keeper */
const blocks = keeper=>keeper.figures().hotMost['blocks/'];

/** A body all of one byte. @param {number} n @param {number} length */
const full = (n, length)=>new Uint8Array(length).fill(1 + n % 250);

/**
 * A memory disk that counts what is written to its packs.
 *
 * @returns {import('./keeper.js').Disk & { wrote: number, fail: boolean }}
 */
function countingDisk(){
    const disk = memoryDisk();
    const self = { ...disk, wrote: 0, fail: false,
        /** @param {string} name */
        async open(name){
            const file = await disk.open(name);
            return { ...file,
                /** @param {Uint8Array} view @param {{ at: number }} at */
                write(view, at){
                    if (self.fail && name.startsWith('pack'))
                    {
                        throw new Error('full');
                    }
                    self.wrote += view.length;
                    return file.write(view, at);
                } };
        } };
    return self;
}

test('a stream of three times a bound stays within it, and every body is there', async()=>{
    const disk = countingDisk();
    const { keeper, reader } = await cacheOf({ ...roomy, disk, hotMost: { 'blocks/': 4 * MIB } });
    reader.put('other', full(9, 6 * MIB));
    const count = 192;
    for (let n = 0; n < count; n++)
    {
        const was = disk.wrote;
        assert.ok(reader.put(`blocks/${n}`, full(n, 64 * KIB)));
        assert.ok(disk.wrote - was <= MIB, `${disk.wrote - was} bytes written by one put`);
        assert.ok(keeper.under('blocks/').hotBytes <= 4 * MIB);
    }
    const { hotBytes, hotBytesPeak, pastBytes, cooled, dropped } = blocks(keeper);
    assert.deepEqual([hotBytes, hotBytesPeak, pastBytes, cooled, dropped],
        [4 * MIB, 4 * MIB, 0, count - 64, 0]);
    for (let n = 0; n < count; n++)
    {
        assert.equal(reader.with(`blocks/${n}`, body=>body[n], { wait: true }), 1 + n % 250);
        assert.equal(keeper.under('blocks/').hotBytes, blocks(keeper).hotBytes);
        assert.ok(blocks(keeper).hotBytesPeak <= 4 * MIB, 'a body raised counts as one put');
    }
    assert.equal(reader.look('other'), 'hot', 'a name under no bound stays');
});

test('the least recently read go for a bound, one read since the last sweep not taken for old',
    async()=>{
        const { reader, wait } = await cacheOf({ ...roomy, disk: memoryDisk(),
            hotMost: { 'blocks/': 256 * KIB } });
        for (let n = 0; n < 4; n++)
        {
            wait(10);
            reader.put(`blocks/${n}`, full(n, 64 * KIB));
        }
        wait(10);
        reader.put('blocks/3', full(3, 64 * KIB));
        assert.equal(reader.look('blocks/0'), 'hot', 'a body written anew takes its own room');
        reader.with('blocks/0', ()=>{});
        wait(10);
        reader.put('blocks/4', full(4, 64 * KIB));
        assert.deepEqual([0, 1, 2, 3, 4].map(n=>reader.look(`blocks/${n}`)),
            ['hot', 'cold', 'hot', 'hot', 'hot']);
    });

test('bodies read, or with nowhere to go, are passed by: no put is refused, what is past said',
    async()=>{
        const { keeper, reader, wait } = await cacheOf({ ...roomy, disk: memoryDisk(),
            hotMost: { 'blocks/': 128 * KIB } });
        const never = reserveFlags({ onlyCopy: true, disk: 'never' });
        reader.put('blocks/alone', full(1, 64 * KIB), never);
        reader.put('blocks/read', full(2, 64 * KIB));
        reader.with('blocks/read', ()=>{
            wait(1);
            assert.ok(reader.put('blocks/new', full(3, 64 * KIB)));
            assert.equal(blocks(keeper).pastBytes, 64 * KIB);
        });
        wait(1);
        assert.ok(reader.put('blocks/next', full(4, 64 * KIB)));
        assert.deepEqual(['alone', 'read', 'new', 'next'].map(name=>reader.look(`blocks/${name}`)),
            ['hot', 'cold', 'cold', 'hot']);
        assert.equal(blocks(keeper).pastBytes, 0);
    });

test('a body larger than a put writes goes a part a put, and a sweep goes on with it', async()=>{
    const disk = countingDisk();
    const { keeper, reader, step } = await cacheOf({ ...roomy, disk,
        hotMost: { 'blocks/': 2 * MIB } });
    reader.put('blocks/0', full(0, 2 * MIB));
    disk.wrote = 0;
    reader.put('blocks/1', full(1, 64 * KIB));
    assert.deepEqual([disk.wrote, reader.look('blocks/0')], [MIB, 'hot']);
    reader.put('blocks/2', full(2, 64 * KIB));
    assert.deepEqual([disk.wrote, reader.look('blocks/0')], [2 * MIB, 'cold']);
    reader.put('blocks/3', full(3, 2 * MIB));
    reader.put('blocks/4', full(4, 2 * MIB));
    assert.ok(blocks(keeper).pastBytes > 0);
    step(1);
    assert.equal(blocks(keeper).pastBytes, 0);
    for (let n = 0; n < 5; n++)
    {
        const body = reader.with(`blocks/${n}`, view=>view.every(b=>b === 1 + n), { wait: true });
        assert.equal(body, true);
    }
});

test('a body the disk refuses is dropped and said, one whose pack is not open stays', async()=>{
    const disk = countingDisk();
    const { keeper, reader } = await cacheOf({ ...roomy, disk, hotMost: { 'blocks/': 128 * KIB } });
    disk.fail = true;
    for (let n = 0; n < 4; n++)
    {
        assert.ok(reader.put(`blocks/${n}`, full(n, 64 * KIB)));
    }
    assert.deepEqual([blocks(keeper).hotBytes, blocks(keeper).dropped], [128 * KIB, 2]);
    const slow = { ...memoryDisk(), open: (/** @type {string} */ name)=>name.startsWith('pack')
        ? new Promise(()=>{}) : memoryDisk().open(name) };
    const late = await cacheOf({ ...roomy, disk: slow, hotMost: { 'blocks/': 128 * KIB } });
    for (let n = 0; n < 4; n++)
    {
        assert.ok(late.reader.put(`blocks/${n}`, full(n, 64 * KIB)));
    }
    assert.deepEqual([blocks(late.keeper).pastBytes, blocks(late.keeper).dropped], [128 * KIB, 0]);
});

test('a bound counts what memory holds through writes anew, reservations, moves and drops',
    async()=>{
        const { keeper, reader, step, wait } = await cacheOf({ ...roomy, segmentBytes: MIB,
            budget: 8 * MIB, disk: memoryDisk(), releaseAfterMs: 1,
            hotMost: { 'a/': 700 * KIB, 'b/': 3 * MIB } });
        let seed = 7;
        const some = (/** @type {number} */ most)=>(seed = Math.imul(seed, 48271) >>> 1) % most;
        for (let turn = 0; turn < 4000; turn++)
        {
            const name = `${'abc'[some(3)]}/${some(40)}`;
            const act = some(10);
            const length = 1 + some(name[0] === 'b' ? 1500 * KIB : 60 * KIB);
            if (act < 5)
            {
                reader.put(name, new Uint8Array(length));
            }
            else if (act === 5)
            {
                reader.reserve(name, length) && reader.abandon(name);
            }
            else if (act === 6)
            {
                reader.with(name, ()=>reader.put(name, new Uint8Array(length)), { wait: true });
            }
            else if (act === 7)
            {
                reader.drop(name);
            }
            else if (act === 8)
            {
                keeper.clearPlace(some(6) * MIB, MIB);
            }
            else
            {
                wait(1);
                turn % 7 === 0 && step(1);
            }
        }
        step(2);
        step(2);
        const { hotMost } = keeper.figures();
        for (const prefix of ['a/', 'b/'])
        {
            assert.equal(hotMost[prefix].hotBytes, keeper.under(prefix).hotBytes);
            assert.ok(hotMost[prefix].hotBytes <= hotMost[prefix].most);
        }
    });

test('a bound of no bytes to say, of no prefix or within another is refused', async()=>{
    /** @type {Record<string, number>[]} */
    const wrong = [{ 'a/': -1 }, { 'a/': NaN }, { '': 5 }, { 'a/': 5, 'a/b/': 5 }];
    for (const hotMost of wrong)
    {
        await assert.rejects(cacheOf({ ...roomy, hotMost }), RangeError);
    }
});
