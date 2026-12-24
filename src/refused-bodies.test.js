/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Bodies that can be made again and whose write the disk does not take now: kept while the pack
 * they would go to opens, the oldest leaving the disk where its bound is reached, and each that
 * goes told with why (`figures().goneWhy`).
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { bodyOf, cacheOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { F_ONLY_COPY, reserveFlags } from './shared.js';

const KIB = 1024;

/** A disk whose packs open only while it is let (`open`), and whose pack writes fail when told. */
const gatedDisk = ()=>{
    const memory = memoryDisk();
    /** @type {(() => void)[]} */
    const waiting = [];
    const gate = { held: false, failOpens: 0, failWrites: 0,
        /** The packs waited for open, and those after them at once. */
        async open(){
            gate.held = false;
            waiting.splice(0).forEach(opened=>opened());
            await new Promise(resolve=>setTimeout(resolve, 0));
        } };
    /** @type {import('./keeper.js').Disk} */
    const disk = { ...memory, open: async name=>{
        const isPack = name.startsWith('pack');
        if (isPack && gate.failOpens > 0)
        {
            gate.failOpens--;
            throw new Error('does not open');
        }
        if (isPack && gate.held)
        {
            await new Promise(resolve=>waiting.push(()=>resolve(null)));
        }
        const file = await memory.open(name);
        return { ...file, write(view, options){
            if (isPack && gate.failWrites > 0)
            {
                gate.failWrites--;
                throw new Error('QuotaExceededError');
            }
            return file.write(view, options);
        } };
    } };
    return { disk, gate, files: memory.files };
};

/** Names none of which begins another, as `under` counts by prefix. @param {number} count */
const namesOf = count=>Array.from({ length: count }, (_, n)=>`b/${n}/`);
/** @param {any} cache @param {string[]} names */
const heldOf = ({ keeper }, names)=>names.filter(name=>keeper.under(name).bodies === 1);
/** @param {any} keeper */
const sumOf = keeper=>Object.values(keeper.figures().goneWhy)
    .reduce((/** @type {number} */ sum, /** @type {any} */ n)=>sum + n, 0);

for (const length of [40 * KIB, 4 * KIB])
{
    test(`idle bodies of ${length} bytes whose first pack is still opening stay in memory, and go`
        + ' to the disk once it is open', async()=>{
        const { disk, gate } = gatedDisk();
        gate.held = true;
        const cache = await cacheOf({ disk });
        const names = namesOf(3);
        names.forEach((name, n)=>cache.reader.put(name, bodyOf(length, n)));
        cache.step(200);
        assert.deepEqual(heldOf(cache, names), names, 'none thrown away');
        assert.equal(cache.keeper.figures().hot, 3);
        assert.equal(cache.keeper.figures().gone, 0);
        await gate.open();
        cache.step(200);
        assert.equal(cache.keeper.figures().cold, 3, 'on the disk now');
        names.forEach((name, n)=>assert.deepEqual(
            cache.reader.with(name, view=>view.slice(), { wait: true }), bodyOf(length, n)));
    });
}

// A body alone in a segment of its own is cooled, those that share a block vacated together.
for (const [what, held, wanted] of /** @type {[string, number, number][]} */ ([
    ['of segments of their own', 60 * KIB, 200 * KIB], ['that share segments', 8 * KIB, 16 * KIB]]))
{
    test(`room asked while the first pack is opening takes no body ${what}: refused, had once it is`
        + ' open', async()=>{
        const { disk, gate } = gatedDisk();
        gate.held = true;
        const cache = await cacheOf({ disk });
        const names = namesOf(100);
        names.length = names.findIndex((name, n)=>!cache.reader.put(name, bodyOf(held, n)));
        assert.ok(names.length > 1, 'the budget is reached');
        assert.deepEqual(heldOf(cache, names), names);
        cache.wait(1);
        assert.throws(()=>cache.reader.reserve('new', wanted, 0, { urgent: true }),
            { reason: 'not-ready' });
        assert.equal(cache.keeper.figures().gone, 0);
        await gate.open();
        cache.wait(1);
        assert.ok(cache.reader.put('new', bodyOf(wanted, 9)));
        assert.deepEqual(heldOf(cache, names), names, 'on the disk or in memory, every one');
    });
}

test('a pack closed by a write the disk refused, the next still opening: the bodies after it stay'
    + ' till it is open', async()=>{
    const { disk, gate } = gatedDisk();
    const cache = await cacheOf({ disk });
    gate.held = true;
    // Each refusal closes the pack written to; the one opened ahead is taken once.
    for (const name of ['x', 'y'])
    {
        cache.reader.put(name, bodyOf(20 * KIB, 1));
        gate.failWrites = 1;
        cache.step(200);
        cache.reader.put(`${name}/after`, bodyOf(20 * KIB, 1));
        cache.step(200);
    }
    gate.failWrites = 0;
    const names = namesOf(3);
    names.forEach((name, n)=>cache.reader.put(name, bodyOf(40 * KIB, n)));
    cache.step(200);
    assert.deepEqual(heldOf(cache, names), names);
    await gate.open();
    cache.step(200);
    assert.deepEqual(heldOf(cache, names), names);
    assert.ok(cache.keeper.figures().cold >= 3);
});

test('packs that do not open: a body that can be made again goes, told as such', async()=>{
    const { disk, gate } = gatedDisk();
    gate.failOpens = Infinity;
    const cache = await cacheOf({ disk });
    cache.reader.put('a', bodyOf(20 * KIB, 1));
    cache.step(200);
    assert.deepEqual(heldOf(cache, ['a']), []);
    assert.equal(cache.keeper.figures().goneWhy.notOpen, 1);
});

test('the disk\'s bound reached: the bodies used longest ago leave it for the newer ones',
    async()=>{
        const cache = await cacheOf({ disk: memoryDisk(), diskBytes: 256 * KIB,
            packBytes: 64 * KIB, goneAfterMs: 1e6 });
        const names = namesOf(24);
        for (const [n, name] of names.entries())
        {
            cache.reader.put(name, bodyOf(40 * KIB, n));
            cache.step(200);
            cache.keeper.save();
            await cache.keeper.ready();
            assert.ok(cache.keeper.figures().diskBytes <= 256 * KIB, 'within the bound');
        }
        const held = heldOf(cache, names);
        assert.deepEqual(held, names.slice(-held.length), 'the newest, none lost among them');
        assert.ok(held.length >= 5, `as many as the bound holds: ${held.length}`);
        const { goneWhy, gone } = cache.keeper.figures();
        assert.deepEqual([goneWhy.evicted, gone], [names.length - held.length,
            names.length - held.length]);
    });

test('the disk\'s bound reached with no save between the sweeps: each makes room for what it'
    + ' lacks, no more', async()=>{
    const cache = await cacheOf({ disk: memoryDisk(), diskBytes: 256 * KIB, packBytes: 64 * KIB,
        goneAfterMs: 1e6 });
    const names = namesOf(7);
    for (const [n, name] of names.entries())
    {
        cache.reader.put(name, bodyOf(40 * KIB, n));
        cache.step(200);
        await cache.keeper.ready();
    }
    for (let n = 0; n < 5; n++)
    {
        cache.step(1);
        await cache.keeper.ready();
    }
    assert.deepEqual(heldOf(cache, names), names.slice(1), 'one pack given up for one body');
});

test('a pack the saved index names an only copy in is not given up for room, the copy moved out'
    + ' of it since: a run that dies then finds it', async()=>{
    const { disk, gate, files } = gatedDisk();
    const cache = await cacheOf({ disk, budget: 8 << 20, segmentBytes: 1 << 20,
        packBytes: 2 << 20, goneAfterMs: 1e6 });
    const { keeper, reader, wait } = cache;
    const sweepInParts = ()=>{
        while (keeper.sweepPart());
    };
    reader.put('only', bodyOf(10 * KIB, 1), F_ONLY_COPY);
    reader.put('beside', bodyOf(255 * KIB, 2));
    reader.put('dead', bodyOf(1500 * KIB, 3));
    wait(200);
    // Two bases, as an only copy is kept: both files name it in the first pack.
    keeper.save();
    keeper.save();
    await keeper.ready();
    reader.put('next', bodyOf(1000 * KIB, 4));
    keeper.save();
    keeper.drop('dead');
    sweepInParts();
    assert.equal(keeper.figures().compactedBytes, 10 * KIB, 'the only copy alone moved so far');
    reader.put('refused', bodyOf(20 * KIB, 5));
    gate.failWrites = 1;
    wait(200);
    sweepInParts();
    assert.ok(keeper.figures().diskFailures > 0);
    // Its tab dies here: what the files hold is the next run's.
    const left = memoryDisk();
    files.forEach((bytes, name)=>left.files.set(name, bytes.slice()));
    const next = await cacheOf({ disk: left });
    assert.deepEqual(next.reader.with('only', view=>view.slice(), { wait: true }),
        bodyOf(10 * KIB, 1));
});

test('a pack a body needed lies in is not given up for room, nor the bodies beside it: the next'
    + ' oldest is, whether the need came before the body or after', async()=>{
    for (const first of [true, false])
    {
        const cache = await cacheOf({ disk: memoryDisk(), diskBytes: 256 * KIB,
            packBytes: 64 * KIB, goneAfterMs: 1e6 });
        const { keeper, reader, step } = cache;
        const names = namesOf(16);
        first && keeper.need(names[0]);
        for (const [n, name] of names.entries())
        {
            reader.put(name, bodyOf(20 * KIB, n));
            step(200);
            await keeper.ready();
        }
        !first && assert.equal(heldOf(cache, names).includes(names[0]), false, 'gone unneeded');
        if (first)
        {
            assert.deepEqual(heldOf(cache, names).slice(0, 3), names.slice(0, 3));
            assert.ok(!heldOf(cache, names).includes(names[3]), 'the next oldest gave way');
            keeper.needNoMore(names[0]);
        }
        else
        {
            keeper.need(names[15]);
        }
        const kept = first ? names[3] : names[15];
        for (let n = 0; n < 16; n++)
        {
            reader.put(`more/${n}/`, bodyOf(20 * KIB, n));
            step(200);
            await keeper.ready();
        }
        assert.equal(heldOf(cache, [names[0]]).length, 0, 'needed no more, it goes as any');
        assert.equal(heldOf(cache, [kept]).length, first ? 0 : 1);
        first || assert.deepEqual(reader.with(kept, view=>view.slice(), { wait: true }),
            bodyOf(20 * KIB, 15));
    }
});

test('one write the disk refused loses no body of the sweep: they go at the next', async()=>{
    const { disk, gate } = gatedDisk();
    const cache = await cacheOf({ disk });
    const names = namesOf(3);
    names.forEach((name, n)=>cache.reader.put(name, bodyOf(40 * KIB, n)));
    gate.failWrites = 1;
    cache.step(200);
    assert.deepEqual(heldOf(cache, names), names);
    await cache.keeper.ready();
    cache.step(1);
    assert.equal(cache.keeper.figures().cold, 3);
    assert.equal(cache.keeper.figures().gone, 0);
});

test('a disk that refuses every write holds no idle body in memory', async()=>{
    const { disk, gate } = gatedDisk();
    const cache = await cacheOf({ disk });
    const names = namesOf(3);
    names.forEach((name, n)=>cache.reader.put(name, bodyOf(40 * KIB, n)));
    gate.failWrites = Infinity;
    cache.step(200);
    await cache.keeper.ready();
    cache.step(1);
    assert.deepEqual(heldOf(cache, names), []);
    assert.equal(cache.keeper.figures().goneWhy.refused, 3);
});

test('a body larger than the disk\'s bound takes no other off the disk', async()=>{
    const cache = await cacheOf({ disk: memoryDisk(), diskBytes: 100 * KIB, packBytes: 64 * KIB,
        goneAfterMs: 1e6 });
    cache.reader.put('small', bodyOf(20 * KIB, 1));
    cache.step(200);
    cache.reader.put('large', bodyOf(120 * KIB, 2));
    cache.step(200);
    cache.step(200);
    cache.step(200);
    assert.deepEqual(heldOf(cache, ['small', 'large']), ['small']);
    assert.equal(cache.keeper.figures().goneWhy.diskFull, 1);
});

test('every body gone is told with why, the reasons\' sum all that went', async()=>{
    const { disk, gate } = gatedDisk();
    const cache = await cacheOf({ disk });
    const { keeper, reader, step } = cache;
    const why = ()=>keeper.figures().goneWhy;
    reader.put('dropped', bodyOf(KIB, 1));
    keeper.drop('dropped');
    assert.equal(why().asked, 1);
    reader.put('never', bodyOf(KIB, 1), reserveFlags({ disk: 'never' }));
    step(200);
    assert.equal(why().noDisk, 1);
    reader.put('refused', bodyOf(20 * KIB, 1));
    gate.failWrites = Infinity;
    step(200);
    await keeper.ready();
    step(1);
    gate.failWrites = 0;
    await keeper.ready();
    assert.equal(why().refused, 1);
    reader.put('old', bodyOf(20 * KIB, 1));
    step(200);
    assert.equal(keeper.figures().cold, 1);
    step(2000);
    assert.equal(why().old, 1);
    assert.deepEqual([sumOf(keeper), keeper.figures().gone], [4, 4]);
});
