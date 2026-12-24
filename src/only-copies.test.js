/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Only copies and bodies needed on a disk with little room: they keep to the packs' own part and
 * are never lent what the run's frames were promised, as they cannot be let go of for a frame.
 * Those past that part stay in memory, and a program is not told that memory could be given.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { cacheOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { frameAt } from './frame-table.js';
import { closeTable } from './frames-space.fixture.js';
import { framesBytes, openFrames } from './frames.js';
import { createMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';
import { F_ONLY_COPY, reserveFlags } from './shared.js';

const F = 65536;
const KIB = 1024;
const MIB = 1 << 20;
/** Random runs a test makes. */
const SEEDS = 12;
/** @param {number} value @param {number} [length] */
const full = (value, length = F)=>new Uint8Array(length).fill(value);

/**
 * A disk with room for `most` bytes of packs and pages, its index aside.
 *
 * @param {number} most
 */
const diskOf = most=>{
    const inner = memoryDisk();
    const used = (/** @type {string} */ but)=>[...inner.files].reduce((sum, [name, bytes])=>sum
        + (name === but || name.startsWith('index') ? 0 : bytes.length), 0);
    return { ...inner, open: async(/** @type {string} */ name)=>{
        const file = await inner.open(name);
        return { ...file, write: (/** @type {Uint8Array} */ view, /** @type {{ at: number }} */ to)=>{
            if (!name.startsWith('index')
                && used(name) + Math.max(file.getSize(), to.at + view.length) > most)
            {
                throw new Error('QuotaExceededError');
            }
            return file.write(view, to);
        } };
    } };
};

/**
 * A space of frames over `run`, and a word written to and read from each.
 *
 * @param {import('./memory.js').MemoryHandle} run @param {import('./frames.js').PageFile} pageFile
 */
const framesOver = (run, pageFile)=>{
    run.place(F);
    const count = 1024;
    const table = new Uint32Array(run.memory.buffer, run.place(count * 4), count);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
        identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages, quiet,
        pageFile, at: run.place(framesBytes({ count, pageCount: run.pages.count })) });
    /** @param {() => string} ask */
    const settled = ask=>{
        let answer = ask();
        for (let tries = 0; tries < 50 && answer === 'later'; tries++)
        {
            space.settle();
            answer = ask();
        }
        return answer;
    };
    const wordOf = (/** @type {number} */ frame)=>new Uint32Array(run.memory.buffer,
        frameAt(table, frame), 1);
    return { space, settled,
        write: (/** @type {number} */ frame)=>{
            wordOf(frame)[0] = frame + 1;
        },
        read: (/** @type {number} */ frame)=>wordOf(frame)[0] };
};

/**
 * A keeper on a disk said to have 20 frames' room, 10 promised to frames: 6 the packs' own, a fifth
 * the origin's others', who have taken it.
 *
 * @param {Partial<import('./keeper.js').KeeperOptions>} [options]
 */
const tight = async(options = {})=>{
    const state = { charged: 0 };
    const cache = await cacheOf({ disk: diskOf(16 * F), packBytes: 4 * F, budget: 64 * F,
        segmentBytes: F, goneAfterMs: 1e6, diskBytes: 10 * F, diskPromised: 10 * F,
        diskCharged: ()=>state.charged, ...options });
    const file = await cache.keeper.openPageFile({ diskRoom: 20 * F });
    assert.ok(file);
    await cache.keeper.ready();
    /** Swept till nothing more goes to the disk. */
    const settle = async()=>{
        for (let n = 0; n < 8; n++)
        {
            cache.step(200);
            cache.keeper.save();
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
    };
    /** The frames come to all they were promised: how many the disk took. */
    const commit = ()=>{
        let taken = 0;
        for (let i = 0; i < 10; i++)
        {
            state.charged += F;
            taken += file.evict(`f/${i}`, full(100 + i)) ? 1 : 0;
        }
        const view = full(0);
        for (let i = 0; i < taken; i++)
        {
            assert.ok(file.restore(`f/${i}`, view));
            assert.equal(view[F - 1], 100 + i);
        }
        return taken;
    };
    return { ...cache, settle, commit, file, state };
};

for (const beside of [false, true])
{
    for (const length of [F, F / 8])
    {
        const among = beside ? ' put among bodies that can be made again' : '';
        test(`only copies of ${length} bytes${among}`
            + ' fill their part of the disk and no more; every frame promised is taken after, and'
            + ' none of them is lost', async()=>{
            const { keeper, reader, settle, commit } = await tight();
            const count = 12 * F / length;
            for (let i = 0; i < count; i++)
            {
                assert.ok(reader.put(`only/${i}`, full(i, length), F_ONLY_COPY));
                beside && assert.ok(reader.put(`again/${i}`, full(i, length)));
                i % 4 === 3 && await settle();
            }
            const { coldBytes } = keeper.figures();
            assert.ok(coldBytes >= 5 * F, `the disk is used: ${coldBytes / F}`);
            assert.equal(commit(), 10);
            for (let i = 0; i < count; i++)
            {
                assert.equal(reader.with(`only/${i}`, view=>view[length - 1], { wait: true }),
                    i & 255);
            }
            keeper.close();
        });
    }
}

test('the part full, a put of an only copy is refused for the disk once memory is full too, and'
    + ' has room again as others are dropped', async()=>{
    const { keeper, reader, settle } = await tight({ budget: 8 * F });
    let puts = 0;
    for (; puts < 30 && reader.put(`only/${puts}`, full(puts), F_ONLY_COPY); puts++)
    {
        await settle();
    }
    assert.ok(puts >= 12 && puts <= 14, `memory's 8 and the disk's 6: ${puts}`);
    assert.throws(()=>reader.reserve('more', F, F_ONLY_COPY, { urgent: true }),
        { reason: 'disk' });
    for (let i = 0; i < puts; i++)
    {
        // Into a place of its own: memory full of only copies has none to bring one back to.
        const view = full(0);
        assert.ok(keeper.restore(`only/${i}`, view));
        assert.equal(view[7], i);
    }
    // Dropped: their packs, all dead, go at the saves, and what waited in memory follows.
    for (let i = 0; i < puts; i++)
    {
        i % 5 !== 0 && keeper.drop(`only/${i}`);
    }
    await settle();
    for (let i = 0; i < 6; i++)
    {
        assert.ok(reader.put(`again/${i}`, full(i), F_ONLY_COPY), `${i}`);
        await settle();
    }
    keeper.close();
});

test('only copies put before the disk\'s room was known count in their part', async()=>{
    const { keeper, reader, step } = await cacheOf({ disk: diskOf(16 * F), packBytes: 4 * F,
        budget: 64 * F, segmentBytes: F, goneAfterMs: 1e6, diskBytes: 10 * F,
        diskPromised: 10 * F });
    const put = async(/** @type {string} */ name, /** @type {number} */ flags)=>{
        assert.ok(reader.put(name, full(3), flags));
        step(200);
        await keeper.ready();
    };
    for (let i = 0; i < 4; i++)
    {
        await put(`only/${i}`, F_ONLY_COPY);
    }
    const file = await keeper.openPageFile({ diskRoom: 16 * F });
    assert.ok(file);
    for (let i = 4; i < 12; i++)
    {
        await put(`only/${i}`, F_ONLY_COPY);
    }
    for (let i = 0; i < 10; i++)
    {
        assert.equal(file.evict(`f/${i}`, full(i)), true, `frame ${i}`);
    }
    keeper.close();
});

test('a run is not told that only copies the disk has no part for could give their pages',
    async()=>{
        const run = await createMemory({ memory: { hot: 32 * MIB, limit: 40 * MIB }, threads: 4,
            diskRoom: 16 * MIB });
        const keeper = await run.openKeeper({ disk: memoryDisk(), coldAfterMs: 1e6 });
        await keeper.openPageFile({ diskRoom: 16 * MIB });
        await keeper.ready();
        const reader = run.reader({ ...keeper.calls });
        const spare = ()=>{
            keeper.sweep();
            return run.pages.spare() * F / MIB;
        };
        // 4.8 MiB of the disk are the packs' own.
        for (let i = 0; i < 4; i++)
        {
            assert.ok(reader.put(`only/${i}`, full(i, MIB), F_ONLY_COPY));
        }
        assert.ok(spare() >= 4, 'all of them have a place on the disk');
        for (let i = 4; i < 16; i++)
        {
            assert.ok(reader.put(`only/${i}`, full(i, MIB), F_ONLY_COPY));
        }
        const said = spare();
        assert.ok(said >= 4 && said <= 6, `as many as the disk takes: ${said} MiB of 16`);
        // Written anew, dropped, moved to the disk: what is counted follows.
        for (let i = 0; i < 16; i++)
        {
            i % 3 === 0 ? keeper.drop(`only/${i}`) : i % 3 === 1
                ? reader.put(`only/${i}`, full(i, MIB)) : keeper.coolNow(`only/${i}`);
        }
        const held = keeper.figures();
        assert.ok(spare() * MIB >= held.segmentBytes - 2 * MIB, 'the rest can all go');
        run.close();
    });

test('an only copy is counted in memory alone till it is written: by a save, or one of many'
    + ' together, or in parts', async()=>{
    for (const length of [KIB, 100 * KIB, 5 * MIB])
    {
        const { keeper, reader } = await cacheOf({ disk: memoryDisk(), budget: 16 * MIB,
            segmentBytes: MIB });
        reader.put('only', full(1, length), F_ONLY_COPY);
        assert.ok(keeper.figures().aloneBytes >= length);
        while (keeper.savePart() === null);
        assert.equal(keeper.figures().hot, 1);
        assert.equal(keeper.figures().aloneBytes, 0, `${length} written: in both places`);
        keeper.close();
    }
});

for (const [what, options, flags] of /** @type {[string, any, any][]} */ ([
    ['no disk', { disk: null }, { onlyCopy: true }],
    ['a disk they are kept off', { disk: memoryDisk(), diskBytes: 64 * MIB },
        { onlyCopy: true, disk: 'never' }],
    ['a disk whose bound the host gave', { disk: memoryDisk(), diskBytes: 2 * MIB },
        { onlyCopy: true }]]))
{
    test(`nor of only copies with ${what}`, async()=>{
        const run = await createMemory({ memory: { hot: 32 * MIB }, threads: 4 });
        const keeper = await run.openKeeper({ coldAfterMs: 1e6, ...options });
        await keeper.ready();
        const reader = run.reader({ ...keeper.calls });
        for (let i = 0; i < 12; i++)
        {
            // Over one the disk may have, and in as much room.
            assert.ok(reader.put(`only/${i}`, full(i, MIB), F_ONLY_COPY));
            assert.ok(reader.put(`only/${i}`, full(i, MIB), reserveFlags(flags)));
        }
        keeper.sweep();
        assert.equal(keeper.figures().aloneBytes, 12 * MIB);
        assert.ok(run.pages.spare() * F <= 3 * MIB, `${run.pages.spare() * F / MIB} MiB of 12`);
        for (let i = 0; i < 12; i++)
        {
            keeper.drop(`only/${i}`);
        }
        assert.equal(keeper.figures().aloneBytes, 0);
        run.close();
    });
}

test('the pack open as the room is known, only copies in it, takes no body that can be made again:'
    + ' those leave for the frames', async()=>{
    const disk = diskOf(16 * F);
    const { files } = disk;
    const { keeper, reader, step } = await cacheOf({ disk, packBytes: 4 * F, budget: 64 * F,
        segmentBytes: F, goneAfterMs: 1e6, diskBytes: 10 * F, diskPromised: 10 * F });
    reader.put('only', full(1), F_ONLY_COPY);
    step(200);
    const file = await keeper.openPageFile({ diskRoom: 19 * F });
    assert.ok(file);
    for (let i = 0; i < 9; i++)
    {
        reader.put(`again/${i}`, full(i));
        step(200);
        await keeper.ready();
    }
    for (let i = 0; i < 10; i++)
    {
        assert.equal(file.evict(`f/${i}`, full(i)), true, `frame ${i}`);
    }
    assert.equal(files.get('pack-0')?.length, F, 'the only copy alone in its pack');
    keeper.close();
});

test('the part full of packs mostly dead: what lives in them is moved and they go, for the copies'
    + ' that wait in memory', async()=>{
    const { keeper, reader, settle } = await tight();
    for (let i = 0; i < 12; i++)
    {
        reader.put(`only/${i}`, full(i, F / 2), F_ONLY_COPY);
    }
    await settle();
    assert.equal(keeper.figures().diskBytes, 6 * F);
    // One in eight stays of the first pack, one in four of the next.
    for (let i = 0; i < 12; i++)
    {
        i !== 0 && i !== 11 && keeper.drop(`only/${i}`);
    }
    for (let i = 0; i < 10; i++)
    {
        reader.put(`more/${i}`, full(20 + i, F / 2), F_ONLY_COPY);
    }
    await settle();
    await settle();
    const view = full(0, F / 2);
    assert.ok(keeper.figures().compactedBytes > 0);
    assert.equal(keeper.figures().hot, 0, 'all on the disk');
    for (const [name, value] of /** @type {[string, number][]} */ ([['only/0', 0], ['only/11', 11],
        ['more/0', 20], ['more/9', 29]]))
    {
        assert.ok(keeper.restore(name, view));
        assert.equal(view[9], value);
    }
    keeper.close();
});

for (const [when, slack] of /** @type {[string, number][]} */ ([['before they are written', 0],
    ['once they are on the disk', 0], ['before they are written', 4 * F],
    ['once they are on the disk', 4 * F]]))
{
    const spare = slack > 0 ? ', the disk with room to spare' : '';
    test(`bodies needed ${when}, one in each pack${spare}:`
        + ' every frame promised is taken, the packs given up without them, and each is read back'
        + ' from the disk; needed no more, they go',
    async()=>{
        const { keeper, reader, step, settle, commit } = await tight(
            { disk: diskOf(16 * F + slack) });
        const names = Array.from({ length: 9 }, (_, i)=>`body/${i}`);
        const needed = names.filter((_, i)=>i % 4 === 0);
        const need = ()=>needed.forEach(name=>keeper.need(name));
        when === 'before they are written' && need();
        for (const [i, name] of names.entries())
        {
            assert.ok(reader.put(name, full(i)));
            step(200);
            await keeper.ready();
        }
        when === 'before they are written' || need();
        assert.equal(commit(), 10);
        assert.equal(keeper.figures().hot, 0);
        const view = full(0);
        for (const name of needed)
        {
            assert.ok(keeper.restore(name, view), name);
            assert.equal(view[F - 1], Number(name.slice(5)));
        }
        needed.forEach(name=>keeper.needNoMore(name));
        if (slack === 0)
        {
            // Nothing can be moved out of a pack on a disk with not a byte to spare.
            keeper.close();
            return;
        }
        // Their room is the only copies' now.
        for (let i = 0; i < 5; i++)
        {
            assert.ok(reader.put(`only/${i}`, full(20 + i), F_ONLY_COPY));
        }
        await settle();
        assert.equal(keeper.figures().hot, 0, 'every only copy on the disk');
        assert.ok(needed.some(name=>keeper.under(name).bodies === 0));
        for (let i = 0; i < 5; i++)
        {
            assert.ok(keeper.restore(`only/${i}`, view));
            assert.equal(view[0], 20 + i);
        }
        keeper.close();
    });
}

test('bodies needed past the part of those that stay: their packs are kept, and none is lost',
    async()=>{
        const { keeper, reader, step, commit } = await tight();
        for (let i = 0; i < 10; i++)
        {
            reader.put(`body/${i}`, full(i));
            step(200);
            await keeper.ready();
        }
        for (let i = 0; i < 10; i++)
        {
            keeper.need(`body/${i}`);
        }
        const taken = commit();
        assert.ok(taken >= 6, `what is past the part is lent: ${taken}`);
        const view = full(0);
        for (let i = 0; i < 10; i++)
        {
            assert.ok(keeper.restore(`body/${i}`, view), `${i}`);
            assert.equal(view[0], i);
        }
        keeper.close();
    });

test('of the packs with bodies needed in them, the one that gives the most for the least moved goes'
    + ' first', async()=>{
    const { keeper, reader, step, file } = await tight({ disk: diskOf(20 * F) });
    for (let i = 0; i < 9; i++)
    {
        reader.put(`body/${i}`, full(i));
        step(200);
        await keeper.ready();
    }
    // One of the first pack, three of the second.
    [1, 4, 5, 6].forEach(i=>keeper.need(`body/${i}`));
    for (let i = 0; keeper.figures().gaveWayBytes < 4 * F; i++)
    {
        assert.ok(file.evict(`f/${i}`, full(i)));
    }
    assert.equal(keeper.figures().compactedBytes, F, 'one body moved for four given back');
    keeper.close();
});

test('packs with nothing alive in them go for a frame before any body does, with no save between',
    async()=>{
        const { keeper, reader, step, commit } = await tight();
        for (let i = 0; i < 6; i++)
        {
            reader.put(`only/${i}`, full(i), reserveFlags({ onlyCopy: true, disk: 'run' }));
            step(200);
            await keeper.ready();
        }
        for (let i = 0; i < 4; i++)
        {
            reader.put(`body/${i}`, full(i));
            step(200);
            await keeper.ready();
        }
        for (let i = 0; i < 4; i++)
        {
            keeper.drop(`only/${i}`);
        }
        assert.equal(commit(), 10);
        assert.equal(keeper.figures().goneWhy.evicted, 0);
        assert.equal(keeper.figures().cold, 6);
        keeper.close();
    });

test('a pack emptied for its part is not cut while an index still names an only copy in it: a run'
    + ' that dies then finds it', async()=>{
    const disk = diskOf(24 * F);
    const { keeper, reader, settle, step } = await tight({ disk });
    for (let i = 0; i < 12; i++)
    {
        reader.put(`only/${i}`, full(i, F / 2), F_ONLY_COPY);
    }
    await settle();
    for (let i = 1; i < 12; i++)
    {
        keeper.drop(`only/${i}`);
    }
    reader.put('more', full(40), F_ONLY_COPY);
    for (let n = 0; n < 3; n++)
    {
        step(200);
        await keeper.ready();
    }
    assert.equal(keeper.figures().compactedBytes, F / 2, 'moved out of its pack');
    const left = memoryDisk();
    disk.files.forEach((bytes, name)=>left.files.set(name, bytes.slice()));
    const died = await cacheOf({ disk: left, budget: 64 * F, segmentBytes: F });
    const view = full(1, F / 2);
    assert.ok(died.keeper.restore('only/0', view));
    assert.equal(view[5], 0);
    keeper.close();
});

test('an only copy written anew in its own room as one that can be made again is one no more',
    async()=>{
        const { keeper, reader } = await cacheOf({ budget: 4 * F, segmentBytes: F, disk: null });
        assert.ok(reader.put('a', full(1, 3 * F), F_ONLY_COPY));
        assert.equal(keeper.figures().aloneBytes, 3 * F);
        assert.ok(reader.put('a', full(2, 3 * F)));
        assert.equal(keeper.figures().aloneBytes, 0);
        keeper.close();
    });

test('over random runs of only copies, bodies needed and others with frames that come and go, none'
    + ' that stays is lost, every frame promised is taken', async()=>{
    for (let seed = 1; seed <= SEEDS; seed++)
    {
        let s = seed;
        const next = (/** @type {number} */ n)=>(s = Math.imul(s, 48271) >>> 1) % n;
        const { keeper, reader, step, file, state } = await tight({ goneAfterMs: 2000,
            disk: diskOf(20 * F) });
        // A pack is emptied by a copy of what lives in it: the disk has room for one pack more.
        /** Each body that stays, by its length and value. @type {Map<string, [number, number]>} */
        const there = new Map();
        const needed = new Set();
        const frames = new Set();
        /** The bytes of all that stays: held under their part, so that every frame has its own. */
        const staying = ()=>[...there].reduce((sum, [name, [length]])=>sum
            + (name[0] === 'o' || needed.has(name) ? length : 0), 0);
        for (let k = 0; k < 900; k++)
        {
            const roll = next(100);
            const name = `${roll < 25 ? 'o' : 'r'}/${next(20)}/`;
            if (roll < 55)
            {
                const length = 1 + next(roll % 2 === 0 ? F : F / 16);
                if (name[0] === 'r' && !needed.has(name) || staying() + length < 3 * F)
                {
                    assert.ok(reader.put(name, full(k & 255, length), name[0] === 'o'
                        ? reserveFlags({ onlyCopy: true, disk: 'run' }) : 0));
                    there.set(name, [length, k & 255]);
                }
            }
            else if (roll < 62)
            {
                const length = there.get(name)?.[0] ?? F;
                if (!needed.has(name) && keeper.under(name).bodies > 0
                    && staying() + length < 3 * F)
                {
                    keeper.need(name);
                    needed.add(name);
                }
            }
            else if (roll < 68)
            {
                needed.delete(name) && keeper.needNoMore(name);
            }
            else if (roll < 72)
            {
                keeper.drop(name);
                there.delete(name);
            }
            else if (roll < 85)
            {
                // Nine of the ten promised: one put out anew takes a slot before it frees its own.
                const frame = `f/${next(9)}`;
                frames.add(frame);
                state.charged = Math.max(state.charged, frames.size * F);
                assert.ok(file.evict(frame, full(k & 255)), `${seed}:${k} ${frame} of`
                    + ` ${frames.size}, ${staying() / F} staying`);
            }
            else if (roll < 88)
            {
                frames.forEach(frame=>file.drop(frame));
                frames.clear();
                state.charged = 0;
            }
            else
            {
                step(next(400));
                roll % 3 === 0 && keeper.save();
                await keeper.ready();
            }
        }
        for (const [name, [length, value]] of there)
        {
            if (name[0] === 'o' || needed.has(name))
            {
                const view = full(0, length);
                assert.ok(keeper.restore(name, view), `${seed}: ${name}`);
                assert.deepEqual([view[0], view[length - 1]], [value, value]);
            }
        }
        keeper.close();
    }
});

test('an installer writes past the packs\' part of a small disk, then the program takes all the'
    + ' memory it may: every page of it and every file is whole', async()=>{
    for (const [files, piece] of [[2, F], [8, F], [14, F], [8, MIB], [12, F / 8], [6, 1000]])
    {
        const count = Math.floor(files * MIB / piece);
        const every = Math.ceil(F / piece) * 8;
        const run = await createMemory({ memory: { hot: 16 * MIB }, threads: 4, diskRoom: 12 * MIB,
            small: 256 * 1024 });
        assert.equal(run.limit, 22 * MIB, 'half of the disk\'s room past the RAM');
        // The others of the origin have taken their fifth.
        const keeper = await run.openKeeper({ disk: diskOf(10 * MIB), segmentBytes: MIB,
            packBytes: MIB, coldAfterMs: 0 });
        const pageFile = await keeper.openPageFile({ diskRoom: 12 * MIB });
        assert.ok(pageFile);
        const reader = run.reader({ ...keeper.calls });
        for (let i = 0; i < count; i++)
        {
            assert.ok(reader.put(`file/${i}`, full(i, piece), F_ONLY_COPY));
            if (i % every === every - 1 || i === count - 1)
            {
                keeper.sweep();
                keeper.save();
                await keeper.ready();
            }
        }
        const { space, settled, write, read } = framesOver(run, pageFile);
        let mapped = 0;
        while (mapped < 1000 && settled(()=>space.map(mapped * F, F)) === 'ok')
        {
            assert.equal(settled(()=>space.fault(mapped)), 'ok', `${files}: frame ${mapped}`);
            write(mapped);
            mapped++;
            mapped % 16 === 0 && keeper.sweep();
        }
        // What the disk has no part for stays in memory, and is no page of the program's.
        const inMemory = Math.max(0, files - 3.6);
        const said = `${files} MiB of files by ${piece}, ${mapped / 16} mapped`;
        assert.ok(mapped / 16 >= 22 - inMemory - 4 && mapped / 16 <= 22 - inMemory, said);
        for (let frame = 0; frame < mapped; frame++)
        {
            assert.equal(settled(()=>space.fault(frame)), 'ok', `${said}: frame ${frame} back`);
            assert.equal(read(frame), frame + 1, `${said}: frame ${frame}`);
        }
        const view = full(0, piece);
        for (let i = 0; i < count; i++)
        {
            assert.ok(keeper.restore(`file/${i}`, view), `${said}: file ${i}`);
            assert.equal(view[piece - 1], i & 255);
        }
        run.close();
    }
});
