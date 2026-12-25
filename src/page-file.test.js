/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's page file (`keeper.openPageFile`): frames in slots used again, one bound of the disk
 * for it and the cache's packs, and every frame within the commit limit given its page.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { cacheOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { STOPPED, closeTable, openSpace, problemsOf } from './frames-space.fixture.js';
import { fileSource, spaceOf } from './frames.fixture.js';
import { frameAt } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { createMemory } from './memory.js';
import { PAGE_FILE } from './page-file.js';
import { openPages } from './pages.js';
import { answerKeeper, openKeeperClient } from './remote.js';
import { openQuiet, quietBytes } from './quiet.js';
import { F_ONLY_COPY } from './shared.js';

const F = 65536;
const MIB = 1 << 20;

/** A page of `value`. @param {number} value */
const page = value=>new Uint8Array(F).fill(value);

/** @param {{ disk?: any, diskBytes?: number, charged?: () => number }} [options] */
const opened = async({ disk = memoryDisk(), diskBytes, charged } = {})=>{
    const { keeper } = await cacheOf({ disk, packBytes: 4 * F, ...diskBytes ? { diskBytes } : {},
        ...charged ? { diskCharged: charged } : {} });
    const file = await keeper.openPageFile();
    assert.ok(file);
    await keeper.ready();
    return { keeper, disk, file };
};

/** The bytes of the packs on `disk`. @param {{ files: Map<string, Uint8Array> }} disk */
const packBytesOn = disk=>[...disk.files].filter(([name])=>name.startsWith('pack-'))
    .reduce((sum, [, bytes])=>sum + bytes.length, 0);

/** The page `name` holds, by its first and last byte. @param {any} file @param {string} name */
const read = (file, name)=>{
    const view = page(0xee);
    return file.restore(name, view) ? [view[0], view[F - 1]] : null;
};

test('a frame put out over and over takes the slots freed: the file is as long as the most out at'
    + ' once, and is cut as those at its end go', async()=>{
    const { keeper, disk, file } = await opened();
    for (let round = 0; round < 50; round++)
    {
        for (let frame = 0; frame < 8; frame++)
        {
            assert.equal(file.evict(`${frame}.${round}`, page(round + frame)), true);
            file.drop(`${frame}.${round - 1}`);
        }
    }
    assert.equal(disk.files.get(PAGE_FILE)?.length, 9 * F, 'eight, and one while it is replaced');
    assert.deepEqual(read(file, '3.49'), [52, 52]);
    assert.equal(read(file, '3.48'), null, 'dropped');
    for (let frame = 0; frame < 8; frame++)
    {
        file.drop(`${frame}.49`);
    }
    keeper.sweep();
    assert.equal(disk.files.get(PAGE_FILE)?.length, 0);
    assert.equal(file.figures().bytes, 0);
    keeper.close();
});

test('a frame put out anew under its name is the new one',
    async()=>{
        const { keeper, file } = await opened();
        file.evict('a/1', page(1));
        file.evict('b/1', page(2));
        file.evict('a/1', page(3));
        assert.deepEqual([read(file, 'a/1'), read(file, 'b/1')], [[3, 3], [2, 2]]);
        assert.throws(()=>file.evict('c', new Uint8Array(4096)), RangeError);
        keeper.close();
    });

/** A disk whose page file does as `says` with a write: `take`, `throw`, or take a `part`. */
const refusing = ()=>{
    const disk = memoryDisk();
    const state = { says: 'take' };
    return { state, disk: { ...disk, open: async(/** @type {string} */ name)=>{
        const file = await disk.open(name);
        return name !== PAGE_FILE ? file : { ...file,
            write: (/** @type {Uint8Array} */ view, /** @type {{ at: number }} */ where)=>{
                if (state.says === 'throw')
                {
                    throw new Error('QuotaExceededError');
                }
                return state.says === 'part' ? file.write(view.subarray(0, 100), where)
                    : file.write(view, where);
            } };
    } } };
};

test('frames told by numbers and by name are the same frames, of several generations at once: each'
    + ' reads what it put out last, and the file is as long as the most out', async()=>{
    const { keeper, file } = await opened();
    // One of them ends in a digit, so its frames are told from others' by their whole names alone.
    const prefixes = ['frames/', 'p1/', 'p1', '', 'a.b/'];
    const other = ['noFrame', 'x/01.2', 'x/1', '3.5000000000', '3.705032704'];
    /** @type {Map<string, number>} */
    const model = new Map();
    let seed = 11;
    const next = (/** @type {number} */ most)=>(seed = seed * 48271 % 2147483647) % most;
    let most = 0;
    for (let n = 0; n < 4000; n++)
    {
        const named = next(12) === 0;
        const prefix = prefixes[next(prefixes.length)];
        const frame = next(7) + 10;
        const generation = next(3) === 0 ? 0xffff_fff0 + next(2) : next(3);
        const name = named ? other[next(other.length)] : `${prefix}${frame}.${generation}`;
        const byNumber = !named && next(2) === 0;
        const view = new Uint8Array(F);
        const act = next(10);
        if (act < 5)
        {
            view[0] = n & 255;
            view[F - 1] = n >>> 8;
            assert.equal(byNumber ? file.evictFrame(prefix, frame, generation, view)
                : file.evict(name, view), true);
            model.set(name, n);
            most = Math.max(most, model.size);
        }
        else if (act < 8)
        {
            const there = byNumber ? file.restoreFrame(prefix, frame, generation, view)
                : file.restore(name, view);
            assert.equal(there, model.has(name), name);
            there && assert.equal(view[0] | view[F - 1] << 8, model.get(name), name);
        }
        else
        {
            assert.equal(byNumber ? file.dropFrame(prefix, frame, generation) : file.drop(name),
                model.delete(name), name);
        }
        assert.equal(file.figures().frames, model.size);
    }
    // The page put out anew is written before the one before it goes: a slot more.
    assert.ok(file.figures().bytes <= (most + 1) * F && file.figures().mostSlots === most);
    keeper.close();
});

test('a disk that refuses a frame, or takes a part of it, leaves the copy there was and takes the'
    + ' frame once it can', async()=>{
    for (const says of ['throw', 'part'])
    {
        const { state, disk } = refusing();
        const { keeper, file } = await opened({ disk });
        assert.equal(file.evict('a', page(1)), true);
        state.says = says;
        assert.equal(file.evict('a', page(2)), false);
        assert.equal(file.evict('b', page(2)), false);
        assert.deepEqual([read(file, 'a'), read(file, 'b')], [[1, 1], null]);
        assert.equal(file.figures().refused, 2);
        state.says = 'take';
        assert.equal(file.evict('b', page(4)), true);
        assert.deepEqual([read(file, 'a'), read(file, 'b')], [[1, 1], [4, 4]]);
        keeper.close();
    }
});

test('one bound for the disk: the packs keep to what the frames\' charge leaves, and only copies'
    + ' stay as the frames come', async()=>{
    let charged = 0;
    const { keeper, disk, file } = await opened({ diskBytes: 16 * F, charged: ()=>charged });
    const packs = ()=>packBytesOn(disk);
    assert.equal(keeper.figures().diskMostBytes, 16 * F);
    charged = 10 * F;
    assert.equal(keeper.figures().diskMostBytes, 6 * F, 'the charge first');
    for (let i = 0; i < 6; i++)
    {
        assert.equal(keeper.evict(`kept/${i}`, page(i)), true);
        await keeper.ready();
    }
    assert.equal(keeper.evict('kept/6', page(6)), false, 'past what is left');
    assert.equal(packs(), 6 * F);
    // Only copies stay whatever comes: the frames' are within their charge beside them.
    for (let i = 0; i < 10; i++)
    {
        assert.equal(file.evict(`f/${i}`, page(i)), true);
    }
    assert.equal(packs(), 6 * F);
    assert.ok(keeper.restore('kept/3', page(0)));
    keeper.close();
});

test('the disk\'s room said as the page file opens is the bound, beside what the packs hold',
    async()=>{
        const { keeper } = await cacheOf({ disk: memoryDisk(), packBytes: 4 * F });
        await keeper.ready();
        assert.equal(keeper.evict('kept', page(1)), true);
        assert.throws(()=>keeper.openPageFile({ diskRoom: NaN }), RangeError);
        const file = await keeper.openPageFile({ diskRoom: 4 * F });
        assert.ok(file);
        assert.equal(keeper.figures().diskMostBytes, 5 * F);
        file.evict('f', page(2));
        assert.equal(keeper.figures().diskMostBytes, 4 * F);
        assert.equal(await keeper.openPageFile(), file, 'opened once');
        keeper.close();
    });

/** A disk of `most` bytes in all, whoever writes them. @param {number} most */
const diskOf = most=>{
    const inner = memoryDisk();
    return { ...inner, open: async(/** @type {string} */ name)=>{
        const file = await inner.open(name);
        return { ...file, write: (/** @type {Uint8Array} */ view, /** @type {{ at: number }} */ to)=>{
            const others = [...inner.files].reduce((sum, [other, bytes])=>sum
                + (other === name ? 0 : bytes.length), 0);
            if (others + Math.max(file.getSize(), to.at + view.length) > most)
            {
                throw new Error('QuotaExceededError');
            }
            return file.write(view, to);
        } };
    } };
};

for (const onlyCopies of [false, true])
{
    test(`a disk larger than the frames were promised: the packs have a bound of their own, held`
        + ` full of ${onlyCopies ? 'only copies' : 'bodies made again'} while the frames come to`
        + ' their limit, every frame taken and no body gone', async()=>{
        let charged = 0;
        // 40 frames' room, 8 promised: a fifth left to the origin's others, 24 the packs'.
        const disk = diskOf(40 * F);
        const { keeper, reader, step } = await cacheOf({ disk, packBytes: 4 * F, budget: 8 * F,
            segmentBytes: F, goneAfterMs: 1e6, diskBytes: 8 * F, diskPromised: 8 * F,
            diskCharged: ()=>charged });
        const file = await keeper.openPageFile({ diskRoom: 40 * F });
        assert.ok(file);
        for (let i = 0; i < 24; i++)
        {
            assert.ok(reader.put(`body/${i}`, page(i), onlyCopies ? F_ONLY_COPY : 0));
            step(200);
            await keeper.ready();
        }
        assert.equal(packBytesOn(disk), 24 * F, 'the packs full');
        for (let i = 0; i < 8; i++)
        {
            charged += F;
            assert.equal(keeper.figures().diskMostBytes, 24 * F, 'whatever is committed');
            assert.equal(file.evict(`f/${i}`, page(100 + i)), true, `frame ${i}`);
        }
        const { gaveWayBytes, gone, diskFailures } = keeper.figures();
        assert.deepEqual([gaveWayBytes, gone, diskFailures], [0, 0, 0]);
        for (let i = 0; i < 8; i++)
        {
            assert.deepEqual(read(file, `f/${i}`), [100 + i, 100 + i]);
        }
        assert.equal(reader.with('body/0', view=>view[1], { wait: true }), 0);
        keeper.close();
    });
}

test('the packs\' own bound where the disk is small, says no room, or the host gave one: the'
    + ' frames\' charge first, as with none', async()=>{
    for (const [what, options, diskRoom, most] of /** @type {[string, any, any, number][]} */ ([
        ['the promise and a little', { diskBytes: 8 * F, diskPromised: 8 * F }, 10 * F, 6 * F],
        ['no room said', { diskBytes: 8 * F, diskPromised: 8 * F }, undefined, 6 * F],
        ['less than the promise', { diskBytes: 8 * F, diskPromised: 8 * F }, 5 * F, 3 * F],
        ['a bound of the host\'s', { diskBytes: 8 * F }, 40 * F, 6 * F]]))
    {
        const { keeper } = await cacheOf({ disk: memoryDisk(), ...options,
            diskCharged: ()=>2 * F });
        await keeper.openPageFile({ diskRoom });
        assert.equal(keeper.figures().diskMostBytes, most, what);
        keeper.close();
    }
    await assert.rejects(cacheOf({ diskPromised: NaN }), RangeError);
});

test('a disk with room for the promise and part of the packs: the frames take back what the'
    + ' packs borrowed of it', async()=>{
    let charged = 0;
    // 11.25 frames' room: 9 past the share, 1 the packs' own, 8 the frames' and lent meanwhile.
    const disk = diskOf(9 * F);
    const { keeper, reader, step } = await cacheOf({ disk, packBytes: 2 * F, budget: 8 * F,
        segmentBytes: F, goneAfterMs: 1e6, diskBytes: 8 * F, diskPromised: 8 * F,
        diskCharged: ()=>charged });
    const file = await keeper.openPageFile({ diskRoom: 11.25 * F });
    assert.ok(file);
    for (let i = 0; i < 8; i++)
    {
        reader.put(`body/${i}`, page(i));
        step(200);
        await keeper.ready();
    }
    assert.equal(packBytesOn(disk), 8 * F);
    for (let i = 0; i < 8; i++)
    {
        charged += F;
        assert.equal(file.evict(`f/${i}`, page(i)), true, `frame ${i}`);
        assert.ok(packBytesOn(disk) + file.bytes() <= 9 * F);
    }
    assert.equal(keeper.figures().diskFailures, 0, 'given back before the disk refused');
    keeper.close();
});

test('a page file that could not be emptied as it opened is let go of, and opens when asked again',
    async()=>{
        const inner = memoryDisk();
        let refuses = true;
        let held = 0;
        const disk = { ...inner, open: async(/** @type {string} */ name)=>{
            const file = await inner.open(name);
            if (name !== PAGE_FILE)
            {
                return file;
            }
            // As OPFS: one handle at a time.
            assert.equal(held++, 0, 'the handle before closed');
            return { ...file, close: ()=>{
                held--;
            }, truncate: (/** @type {number} */ size)=>{
                if (refuses)
                {
                    refuses = false;
                    throw new Error('refused once');
                }
                file.truncate(size);
            } };
        } };
        const { keeper } = await cacheOf({ disk });
        assert.equal(await keeper.openPageFile(), null);
        const file = await keeper.openPageFile();
        assert.equal(file?.evict('a', page(1)), true);
        keeper.close();
        assert.equal(held, 0);
    });

test('a frame put out from the keeper\'s thread is read back from another, and the other way; a'
    + ' body of the cache under the same name is none of theirs', async()=>{
    const { keeper, file } = await opened();
    const pages = new Uint8Array(new SharedArrayBuffer(4 * F));
    /** @param {number} n */
    const at = n=>pages.subarray(n * F, (n + 1) * F);
    /** The two over a carrier answered in place. @param {any} served */
    const clientOf = served=>{
        const answer = answerKeeper({ keeper, pages, ...served });
        const out = new Uint8Array(256);
        const ask = (/** @type {Uint8Array} */ sent, /** @type {any} */ { read: readIt })=>{
            // A slot's whole words, whatever the name's length.
            const request = new Uint8Array(256);
            request.set(sent);
            const length = answer({ words: new Int32Array(request.buffer), bytes: request },
                sent.length, { words: new Int32Array(out.buffer), bytes: out }, out.length);
            return readIt(out.subarray(0, length));
        };
        return openKeeperClient(/** @type {any} */ ({ requestBytes: 256, ask, call: async(
            /** @type {any} */ sent, /** @type {any} */ how)=>ask(sent, how) }));
    };
    const far = clientOf({ pageFile: file }).pageFile;
    at(0).fill(1);
    assert.equal(file.evict('s/0.1', at(0)), true);
    assert.equal(far.restore('s/0.1', at(1)), true);
    assert.equal(at(1)[9], 1);
    at(0).fill(2);
    assert.equal(far.byFrame.evict('s/', 7, 3, 0, F), true);
    assert.equal(file.restore('s/7.3', at(2)), true);
    assert.equal(at(2)[9], 2);
    // The cache's body of that name is another thing.
    assert.equal(keeper.evict('s/7.3', page(9)), true);
    far.byFrame.drop('s/', 7, 3);
    assert.equal(file.figures().frames, 1);
    assert.equal(far.byFrame.restore('s/', 7, 3, 0, F), false);
    assert.equal(keeper.restore('s/7.3', at(0)), true);
    assert.equal(at(0)[9], 9);
    // A run with none, and a keeper's thread that serves none.
    assert.equal(clientOf({ pageFile: null }).pageFile.evict('a', at(0)), false);
    assert.throws(()=>clientOf({}).pageFile.evict('a', at(0)), /no page file is served/);
    keeper.close();
});

/** @param {{ disk: any, diskBytes?: number }} options  `count` cold bodies that can be made again */
const withColdBodies = async({ disk, diskBytes }, count = 12)=>{
    const { keeper, reader, step } = await cacheOf({ disk, packBytes: 4 * F, budget: 32 * F,
        segmentBytes: F, goneAfterMs: 1e6, ...diskBytes ? { diskBytes } : {} });
    for (let i = 0; i < count; i++)
    {
        reader.put(`body/${i}`, page(i));
        step(200);
        step(200);
        await keeper.ready();
    }
    const file = await keeper.openPageFile();
    assert.ok(file);
    return { keeper, reader, file };
};

test('bodies that can be made again leave the disk as the frames need it, within the bound',
    async()=>{
        const disk = memoryDisk();
        const { keeper, reader, file } = await withColdBodies({ disk, diskBytes: 16 * F });
        assert.equal(packBytesOn(disk), 12 * F);
        for (let i = 0; i < 16; i++)
        {
            assert.equal(file.evict(`f/${i}`, page(i)), true);
            assert.ok(packBytesOn(disk) + file.bytes() <= 16 * F, `frame ${i} within the bound`);
        }
        assert.equal(packBytesOn(disk), 0);
        assert.equal(reader.with('body/3', bytes=>bytes[0]), undefined, 'made again');
        assert.deepEqual(read(file, 'f/15'), [15, 15]);
        keeper.close();
    });

test('a disk full before the bound says gives the frames what bodies that can be made again took',
    async()=>{
        const { keeper, file } = await withColdBodies({ disk: diskOf(14 * F) }, 10);
        for (let i = 0; i < 12; i++)
        {
            assert.equal(file.evict(`f/${i}`, page(i)), true, `frame ${i}`);
        }
        assert.ok(keeper.figures().gaveWayBytes > 0);
        keeper.close();
    });

test('a frame takes what the one pack open holds, though the next is still opening', async()=>{
    const inner = memoryDisk();
    let held = false;
    const disk = { ...inner, open: (/** @type {string} */ name)=>(held && name.startsWith('pack')
        ? new Promise(()=>{}) : inner.open(name)) };
    const { keeper, reader, step } = await cacheOf({ disk, packBytes: 4 * F, budget: 32 * F,
        segmentBytes: F, goneAfterMs: 1e6, diskBytes: 4 * F });
    const file = await keeper.openPageFile();
    assert.ok(file);
    held = true;
    for (let i = 0; i < 4; i++)
    {
        reader.put(`body/${i}`, page(i));
    }
    step(200);
    assert.equal(packBytesOn(inner), 4 * F);
    for (let i = 0; i < 4; i++)
    {
        assert.equal(file.evict(`f/${i}`, page(i)), true, `frame ${i}`);
        assert.ok(packBytesOn(inner) + file.bytes() <= 4 * F, 'within the bound');
    }
    keeper.close();
});

test('the packs that gave way leave a store the next run opens: their bodies made again, the rest'
    + ' read, and the page file of a run that did not close gone', async()=>{
    const disk = memoryDisk();
    const { keeper, file } = await withColdBodies({ disk, diskBytes: 16 * F });
    assert.equal(keeper.save(), true);
    for (let i = 0; i < 8; i++)
    {
        assert.equal(file.evict(`f/${i}`, page(i)), true);
    }
    // No close and no save after: a tab that died.
    const next = await cacheOf({ disk, packBytes: 4 * F, budget: 32 * F, segmentBytes: F });
    assert.equal(disk.files.has(PAGE_FILE), false);
    const found = Array.from({ length: 12 }, (_, i)=>{
        const view = page(0xee);
        return next.keeper.restore(`body/${i}`, view) ? view[0] : -1;
    });
    assert.deepEqual(found, [-1, -1, -1, -1, 4, 5, 6, 7, 8, 9, 10, 11],
        'one pack of three gave way');
    next.keeper.close();
});

for (const done of [false, true])
{
    test(`a thread gone ${done ? 'after the slot was written, before it said so' : 'at the write'}:`
        + ' the frame whole, no slot left behind', async()=>{
        const s = await spaceOf(8, 6);
        const file = await s.keeper.openPageFile();
        assert.ok(file);
        const live = openSpace(s.memory, 8, 6, file);
        assert.equal(live.space.map(0, 3 * F), 'ok');
        s.write(F + 5, 9);
        const dying = openSpace(s.memory, 8, 6, file, { stop: { at: 'file.evict', done } });
        assert.throws(()=>dying.space.evictNow(F, F), STOPPED);
        s.identities.gone(dying.identity.id);
        for (let round = 0; round < 3; round++)
        {
            assert.equal(live.space.evictNow(F, F), 1);
            assert.equal(live.space.fault(1), 'ok');
        }
        assert.equal(s.read(F + 5), 9);
        assert.equal(file.figures().frames, 0, 'every slot free again');
        assert.deepEqual(problemsOf(s), []);
    });
}

/**
 * Frames of `mib` MiB mapped over 8 MiB of RAM and a page file of 16, touched in no order.
 *
 * @param {number} mib @param {number} bodies  MiB of the cache's cold bodies there before
 */
const churned = async(mib, bodies)=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 4,
        small: 256 * 1024 });
    const disk = memoryDisk();
    const keeper = await run.openKeeper({ disk, segmentBytes: MIB, packBytes: MIB,
        coldAfterMs: 0 });
    const reader = run.reader({ ...keeper.calls });
    await keeper.ready();
    for (let i = 0; i < bodies * 16; i++)
    {
        reader.put(`body/${i}`, page(i));
        if (i % 8 === 7)
        {
            keeper.sweep();
            await keeper.ready();
        }
    }
    const before = packBytesOn(disk);
    const pageFile = await keeper.openPageFile();
    assert.ok(pageFile);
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
    let refused = 0;
    const frames = mib * 16;
    for (let frame = 0; frame < frames; frame++)
    {
        refused += settled(()=>space.map(frame * F, F)) === 'ok' ? 0 : 1;
    }
    let seed = 7;
    let most = 0;
    for (let round = 1; round <= 3000; round++)
    {
        seed = (seed * 1103515245 + 12345) >>> 0;
        refused += settled(()=>space.fault((seed >>> 8) % frames)) === 'ok' ? 0 : 1;
        most = Math.max(most, packBytesOn(disk) + pageFile.bytes());
    }
    run.close();
    return { refused, most, before };
};

for (const [mib, bodies] of [[11, 0], [13, 0], [15, 0], [21, 0], [15, 10], [21, 10]])
{
    test(`${mib} MiB of frames over 8 of RAM and 16 of page file${bodies === 0 ? ''
        : `, ${bodies} of the cache's bodies on the disk before`}: every one given its page`,
    async()=>{
        const { refused, most, before } = await churned(mib, bodies);
        assert.ok(before >= bodies * MIB * 0.9, `${before} bytes of bodies on the disk before`);
        assert.equal(refused, 0);
        assert.ok(most <= 16 * MIB, `${most} bytes of the disk`);
    });
}

for (const first of ['clean', 'written'])
{
    test(`a page file that takes no more: every frame of a file goes for a page, with the ${first}`
        + ' ones met first; then it is refused', async()=>{
        let refuses = false;
        const s = await spaceOf(128, 32, { wrap: file=>({ ...file,
            evict: (name, view)=>!refuses && file.evict(name, view) }) });
        const { source } = fileSource();
        const fill = [()=>{
            assert.equal(s.space.source(0, 12 * F, source), 'ok');
            for (let frame = 0; frame < 12; frame++)
            {
                assert.equal(s.space.fault(frame), 'ok');
            }
        }, ()=>assert.equal(s.space.map(64 * F, 20 * F), 'ok')];
        (first === 'clean' ? fill : fill.reverse()).forEach(one=>one());
        refuses = true;
        /** @param {import('./frames.js').Frames} space @param {number} count */
        const answers = (space, count)=>Array.from({ length: count },
            (_, k)=>space.map((100 + k) * F, F));
        assert.deepEqual(answers(s.space, 8), Array(8).fill('ok'));
        assert.deepEqual(answers(s.space, 14).slice(8),
            ['ok', 'ok', 'ok', 'ok', 'failed', 'failed']);
    });
}

test('a page file that takes no more: another space\'s frames of a file go for a page, behind'
    + ' written ones of its own', async()=>{
    const run = await createMemory({ memory: { hot: 4 * MIB, limit: 8 * MIB }, threads: 4,
        small: 256 * 1024 });
    run.place(F);
    const pageFile = { evict: ()=>false, restore: ()=>false, drop: ()=>true };
    const [theirs, ours] = [0, 1].map(n=>{
        const table = new Uint32Array(run.memory.buffer, run.place(128 * 4), 128);
        closeTable(table);
        const quiet = openQuiet({ memory: run.memory, slots: 8, identity: run.identity,
            at: run.place(quietBytes({ slots: 8 })) });
        return openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages, quiet,
            pageFile, prefix: `s${n}/`,
            at: run.place(framesBytes({ count: 128, pageCount: run.pages.count })) });
    });
    const { source } = fileSource();
    assert.equal(theirs.map(64 * F, 12 * F), 'ok');
    assert.equal(theirs.source(0, 12 * F, source), 'ok');
    for (let frame = 0; frame < 12; frame++)
    {
        assert.equal(theirs.fault(frame), 'ok');
    }
    let mapped = 0;
    while (run.pages.free() > 0)
    {
        assert.equal(ours.map(mapped++ * F, F), 'ok');
    }
    let given = 0;
    while (given < 20 && ours.map(mapped * F, F) === 'ok')
    {
        mapped++;
        given++;
    }
    assert.equal(given, 12, 'each of theirs that has nothing to write');
    run.close();
});

test('a thread with no space of its own puts out the cold frames of one that sleeps for a place it'
    + ' takes, itself and at once', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 24 * MIB }, threads: 4,
        small: 256 * 1024 });
    const keeper = await run.openKeeper({ disk: memoryDisk(), segmentBytes: MIB });
    const pageFile = await keeper.openPageFile();
    assert.ok(pageFile);
    run.place(F);
    // Another thread's: its opening of the account is its own, and it does nothing from here on.
    const theirs = openPages({ identity: run.identity.identities.join(), memory: run.memory,
        at: run.pages.at, first: run.pages.first, count: run.pages.count,
        spaces: run.pages.spaces, room: run.pages.room });
    const count = 128;
    const table = new Uint32Array(run.memory.buffer, run.place(count * 4), count);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
        identity: theirs.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: theirs, quiet,
        pageFile, at: run.place(framesBytes({ count, pageCount: run.pages.count })) });
    let mapped = 0;
    while (theirs.free() > 0)
    {
        assert.equal(space.map(mapped * F, F), 'ok');
        new Uint32Array(run.memory.buffer)[frameAt(table, mapped) / 4] = 1000 + mapped++;
    }
    assert.throws(()=>run.place(20 * F), { name: 'RoomRefused' });
    await run.givesRoom(pageFile);
    const began = performance.now();
    const at = run.place(20 * F);
    assert.ok(performance.now() - began < 500, 'nobody waited for');
    assert.ok(pageFile.figures().frames >= 20);
    new Uint8Array(run.memory.buffer, at, 20 * F).fill(0xee);
    for (let frame = 0; frame < mapped; frame++)
    {
        while (space.fault(frame) === 'later')
        {
            space.settle();
        }
        assert.equal(new Uint32Array(run.memory.buffer)[frameAt(table, frame) / 4], 1000 + frame);
    }
    run.close();
});

test('the commit limit leaves out the pages the run holds for itself: every frame it lets be'
    + ' backed has its page at its first access, however full the disk is said to be', async()=>{
    const run = await createMemory({ memory: { hot: 8 * MIB, limit: 16 * MIB }, threads: 4,
        small: 256 * 1024 });
    const keeper = await run.openKeeper({ disk: memoryDisk(), segmentBytes: MIB });
    // The disk has what the limit was given for, and no more.
    const pageFile = await keeper.openPageFile();
    assert.ok(pageFile);
    const file = { ...pageFile, evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>
        pageFile.figures().frames < 128 && pageFile.evict(name, view) };
    run.place(3 * MIB);
    const count = 512;
    const table = new Uint32Array(run.memory.buffer, run.place(count * 4), count);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
        identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages, quiet,
        pageFile: file, at: run.place(framesBytes({ count, pageCount: run.pages.count })) });
    let backed = 0;
    while (backed < count && space.map(backed * F, F, { deferred: true }) === 'ok')
    {
        backed++;
    }
    assert.ok(backed > 160 && backed < 256 - 48, `${backed} frames of 256 less 48 and the rest`);
    assert.equal(space.figures().overCommit, 1);
    for (let round = 0; round < 3; round++)
    {
        for (let frame = 0; frame < backed; frame++)
        {
            let answer = space.fault(frame);
            for (let tries = 0; tries < 50 && answer === 'later'; tries++)
            {
                space.settle();
                answer = space.fault(frame);
            }
            assert.equal(answer, 'ok', `frame ${frame} of ${backed}, round ${round}`);
        }
    }
    // What leaves for a frame is not held against them: the cache's bodies.
    space.unmap(0, backed * F);
    space.settle();
    const reader = run.reader({ ...keeper.calls });
    for (let i = 0; i < 32; i++)
    {
        reader.put(`body/${i}`, page(i));
    }
    let again = 0;
    while (again < count && space.map(again * F, F, { deferred: true }) === 'ok')
    {
        again++;
    }
    assert.ok(again > backed - 24, `${again} beside bodies, ${backed} without`);
    run.close();
});

test('a charge near the limit counts the run\'s own pages by the word, 32 pages each: it is made'
    + ' under the frames\' lock', async()=>{
    const run = await createMemory({ memory: { hot: 64 * MIB, limit: 64 * MIB }, threads: 4 });
    const place = run.pages.joinSpace();
    run.pages.joined(place);
    const { load } = Atomics;
    let loads = 0;
    Atomics.load = /** @type {any} */ ((/** @type {Int32Array} */ words, /** @type {number} */ at)=>{
        loads++;
        return load(words, at);
    });
    try
    {
        assert.equal(run.pages.commit(place, 1), true);
    }
    finally
    {
        Atomics.load = load;
    }
    assert.ok(loads > 32 && loads < 32 + 300, `${loads} loads for 1,024 pages and 64 spaces`);
    run.close();
});
