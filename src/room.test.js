/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Room made for a body only where it can be made: no body leaves for a
 * request that cannot be placed once it has gone, and one that could be
 * placed without any leaving is. Each case is one the dev audit found
 * destroying bodies for nothing, beside the case where leaving does make
 * the room.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { cacheOf, controlOf, readElsewhere } from './cache.fixture.js';
import { fixedViewsDisk, memoryDisk } from './disk.fixture.js';
import { ACCOUNT_UNIT, createAccountMemory, openAccount } from './account.js';
import { reserveFlags } from './shared.js';
import { createArena } from './arena.js';
import { createReader } from './reader.js';
import { PAGE_BYTES, openPages, pageArena } from './pages.js';
import { identity } from './identity.fixture.js';

const ONLY = reserveFlags({ onlyCopy: true });
const KIB = 1024;
const MIB = 1024 * KIB;

/** @param {number} length @param {number} [fill] */
const bytes = (length, fill = 1)=>new Uint8Array(length).fill(fill);

test(
    'a body written anew that finds no room keeps its old one: the tail of its block is another\'s',
    async()=>{
    // a takes 1025 bytes of a 2048 block, b the 512 left past it.
        const { reader, keeper } = await cacheOf({ budget: 4 * KIB, segmentBytes: 64 * KIB });
        assert.equal(reader.put('a', bytes(1025)), true);
        assert.equal(reader.put('b', bytes(512), ONLY), true);
        assert.equal(reader.put('c', bytes(2048), ONLY), true);
        const placed = keeper.figures().placedBytes;
        assert.equal(reader.put('a', bytes(2048, 2), ONLY), false, 'no room: b and c cannot leave');
        assert.equal(reader.look('a'), 'hot', 'the old body is the name\'s still');
        assert.equal(keeper.figures().placedBytes, placed);
    });

test('a body no block can be made for moves nothing: the tail of the oldest'
    + ' body\'s block is another\'s', async()=>{
    const { reader, keeper } = await cacheOf({ budget: 4 * KIB, segmentBytes: 64 * KIB });
    reader.put('a', bytes(1025));
    reader.put('b', bytes(512), ONLY);
    reader.put('c', bytes(2048), ONLY);
    assert.equal(reader.put('d', bytes(2048)), false);
    assert.equal(reader.look('a'), 'hot', 'a stays: its going would make no block');
    assert.equal(keeper.figures().placedBytes, 4096);
});

test('a body larger than the budget is refused before any body leaves for it', async()=>{
    const { reader, keeper } = await cacheOf({ budget: 4 * KIB, segmentBytes: 64 * KIB });
    assert.equal(reader.put('a', bytes(4096)), true);
    assert.equal(reader.put('b', bytes(8192)), false);
    assert.equal(reader.look('a'), 'hot');
    assert.equal(keeper.figures().placedBytes, 4096);
});

test('room asked of the cache for what the account could not hold were every body gone moves none',
    async()=>{
    /** @param {{ reader: any }} cache */
        const fill = ({ reader: into })=>{
            for (let n = 0; n < 4; n++)
            {
                into.put(`b/${n}`, bytes(4096, n));
            }
        };
        // The keeper's own memory beside the limit's room, as it holds it of the limit.
        const memory = createAccountMemory({ limit: 64 * KIB + await controlOf({}, fill),
            kinds: { cache: Infinity, guest: Infinity, control: Infinity } });
        const { keeper, reader } = await cacheOf({ account: memory });
        const guest = openAccount(memory, { room: wanted=>keeper.makeRoom(wanted) });
        assert.equal(guest.take(32 * KIB, 'guest'), true);
        // What the limit has with no body in the cache, 32 KiB taken.
        const { limit, used } = guest.figures();
        const most = /** @type {number} */ (limit) - used;
        for (let n = 0; n < 4; n++)
        {
            assert.equal(reader.put(`b/${n}`, bytes(4096, n)), true);
        }
        // A page more than that never fits, every body gone.
        assert.equal(guest.take(most + 4 * KIB, 'guest'), false);
        assert.equal(guest.take(128 * KIB, 'guest'), false, 'past the limit itself');
        assert.deepEqual([0, 1, 2, 3].map(n=>reader.look(`b/${n}`)), ['hot', 'hot', 'hot', 'hot']);
        assert.equal(guest.take(32 * KIB, 'guest'), true,
            'where the bodies going makes room, they go');
    });

test('memory held that cannot leave is no room: a body that fits only were it gone moves nothing',
    async()=>{
    // An own segment's body: 12 KiB of budget, 4 KiB held.
        const own = await cacheOf({ budget: 12 * KIB, segmentBytes: 4 * KIB });
        assert.ok(own.reader.hold('held', 4096));
        assert.equal(own.reader.put('a', bytes(8192)), true);
        assert.equal(own.reader.put('b', bytes(12288)), false);
        assert.equal(own.reader.look('a'), 'hot', 'a stays: with it gone b still would not fit');
        // A shared segment's bodies: 24 KiB of budget, 16 KiB held.
        const shared = await cacheOf({ budget: 24 * KIB, segmentBytes: 64 * KIB });
        assert.ok(shared.reader.hold('held', 16384));
        assert.equal(shared.reader.put('a', bytes(4096)), true);
        assert.equal(shared.reader.put('b', bytes(4096)), true);
        assert.equal(shared.reader.put('c', bytes(16384)), false);
        assert.deepEqual([shared.reader.look('a'), shared.reader.look('b')], ['hot', 'hot']);
        // Where the bodies going does make the room, they go.
        assert.equal(shared.reader.put('d', bytes(8192)), true);
        assert.deepEqual([shared.reader.look('a'), shared.reader.look('b')], [null, null]);
    });

test('a body written anew in the room of its old one moves no other body', async()=>{
    const { reader, keeper } = await cacheOf({ budget: 8 * KIB, segmentBytes: 16 * KIB });
    reader.put('a', bytes(4096));
    reader.put('b', bytes(4096));
    assert.equal(reader.put('a', bytes(4096, 3)), true);
    assert.equal(reader.look('b'), 'hot', 'b stays');
    assert.equal(keeper.figures().placedBytes, 8192);
    assert.equal(reader.with('a', body=>body[0]), 3);
});

test('a body of its own segment written anew takes that segment where it needs its'
    + ' pages, and moves no other body', async()=>{
    for (const length of [8192, 6000])
    {
        const { reader, keeper } = await cacheOf({ budget: 16 * KIB, segmentBytes: 4 * KIB });
        reader.put('a', bytes(8192, 1));
        reader.put('b', bytes(8192, 2));
        assert.equal(reader.put('a', bytes(length, 9)), true, `${length}`);
        assert.equal(reader.look('b'), 'hot', `b stays for ${length}`);
        assert.deepEqual(reader.with('a', body=>[body.length, body[0], body[length - 1]]), [length,
            9, 9]);
        assert.deepEqual(reader.with('b', body=>[body.length, body[0]]), [8192, 2]);
        const figures = keeper.figures();
        assert.equal(figures.placedBytes, 16384, 'its pages held, the rest of them rounding');
        assert.equal(figures.roundingBytes, 8192 - length);
    }
    // Fewer pages, beside an only copy with nowhere to go and no room
    // elsewhere: in a range of its pages, the rest given back.
    const { reader, keeper } = await cacheOf({ budget: 16 * KIB, segmentBytes: 4 * KIB });
    reader.put('a', bytes(8192, 1));
    reader.put('b', bytes(8192, 2), ONLY);
    assert.equal(reader.put('a', bytes(4096, 9)), true);
    assert.deepEqual(reader.with('a', body=>[body.length, body[0]]), [4096, 9]);
    assert.equal(reader.look('b'), 'hot');
    assert.equal(keeper.figures().segmentBytes, 12 * KIB, 'a page given back');
});

test('a body of its own segment written anew larger takes a new range where the budget has the'
    + ' pages for both, and moves nothing where it has not', async()=>{
    // The new range is taken before the old one is given back: 8 + 8 + 12 KiB.
    const { reader, keeper } = await cacheOf({ budget: 28 * KIB, segmentBytes: 4 * KIB });
    reader.put('a', bytes(8192, 1), ONLY);
    reader.put('b', bytes(8192, 2));
    assert.equal(reader.put('a', bytes(12288, 9), ONLY), true, 'the budget has 12 KiB more');
    assert.equal(reader.look('b'), 'hot');
    assert.equal(keeper.figures().placedBytes, 20480);
    // a an only copy with no disk to go to: nothing can leave for b.
    assert.equal(reader.put('b', bytes(16384, 3)), false, 'past the budget');
    assert.deepEqual(reader.with('b', body=>[body.length, body[0]]), [8192, 2], 'b as it was');
    assert.deepEqual(reader.with('a', body=>[body.length, body[0]]), [12288, 9]);
});

/**
 * A memory of the keeper's own whose `take` refuses every range of `size`
 * bytes while `left.refuse` is set, as a host's memory with no room would.
 *
 * @param {number} size @param {{ refuse: boolean }} left
 */
const refusingMemory = (size, left)=>{
    const arena = createArena({ bytes: 0, most: 64 * MIB });
    const take = arena.take;
    arena.take = (/** @type {number} */ wanted, /** @type {number | undefined} */ align)=>(
        wanted === size && left.refuse ? -1 : take(wanted, align));
    return arena;
};

test('a segment of its own the memory has no room for refuses the body, made once it has',
    async()=>{
        const left = { refuse: true };
        const { keeper, reader } = await cacheOf({ budget: 64 * KIB, segmentBytes: 16 * KIB,
            memory: refusingMemory(8192, left) });
        assert.equal(reader.put('small', bytes(512)), true);
        assert.equal(reader.put('first', bytes(8192)), false, 'no range for it');
        assert.ok(keeper.figures().segmentFailures > 0, 'the refusal counted');
        assert.equal(reader.look('small'), 'hot', 'nothing went for it');
        left.refuse = false;
        assert.equal(reader.put('second', bytes(8192)), true, 'the memory has room again');
    });

test('large memory held with no range to be had moves nothing, and is had once there is one',
    async()=>{
        const left = { refuse: true };
        const { keeper, reader } = await cacheOf({ budget: 64 * KIB, segmentBytes: 16 * KIB,
            memory: refusingMemory(8192, left) });
        assert.equal(reader.put('small', bytes(4096)), true);
        assert.equal(reader.hold('held', 8192), null, 'no range of its own yet');
        assert.ok(keeper.figures().segmentFailures > 0, 'the refusal counted');
        assert.equal(reader.look('small'), 'hot', 'and nothing went for it');
        left.refuse = false;
        assert.ok(reader.hold('held', 8192), 'held once the memory has room');
    });

test('a body of its own segment goes to a disk that takes only views of'
    + ' fixed memory, and comes back',
async()=>{
    const { reader, keeper, step } = await cacheOf({ budget: 256 * KIB, segmentBytes: 64 * KIB,
        disk: fixedViewsDisk() });
    const body = Uint8Array.from({ length: 40000 }, (_, i)=>i * 7);
    assert.equal(reader.put('big', body, ONLY), true);
    assert.equal(reader.put('small', bytes(5000, 9), ONLY), true);
    step(200);
    step(200);
    assert.deepEqual([reader.look('big'), reader.look('small')], ['cold', 'cold']);
    assert.equal(keeper.figures().diskFailures, 0);
    assert.equal(keeper.raise('big'), true);
    assert.deepEqual(reader.with('big', read=>read.slice()), body);
});

test('a body moved from one pack to another passes through memory of a fixed'
    + ' bound, not its own length',
async()=>{
    // A pack mostly dead: a cold only copy of 1.5 MiB in it is moved to the
    // next pack by the sweep, read and written through the keeper's memory.
    const { reader, keeper, step } = await cacheOf({ budget: 16 * MIB, segmentBytes: MIB,
        disk: fixedViewsDisk(), packBytes: 8 * MIB });
    const body = Uint8Array.from({ length: 1.5 * MIB }, (_, i)=>i * 13);
    assert.equal(reader.put('dead', bytes(6.5 * MIB)), true);
    assert.equal(reader.put('big', body, ONLY), true);
    // dead goes to the disk a part a sweep, 4 MiB then the rest.
    step(200);
    step(200);
    assert.deepEqual([reader.look('dead'), reader.look('big')], ['cold', 'cold']);
    // The next pack opens behind a promise, as on OPFS.
    await new Promise(resolve=>setTimeout(resolve, 0));
    assert.equal(reader.put('next', bytes(MIB, 4)), true, 'the next pack');
    step(200);
    step(200);
    assert.equal(reader.look('next'), 'cold');
    reader.drop('dead');
    const moved = keeper.figures().compactedBytes;
    step(200);
    assert.ok(keeper.figures().compactedBytes > moved, 'the sweep moved the only copy');
    assert.ok(keeper.figures().ioScratchBytes <= MIB, `${keeper.figures().ioScratchBytes} bytes`);
    assert.equal(keeper.raise('big'), true);
    assert.deepEqual(reader.with('big', read=>read.slice()), body);
});

test('a body of its own segment cut short on the disk is no body there: it stays, and once saved '
    + 'whole a keeper opened again reads it back', async()=>{
    // 2.5 MiB, written to the pack in one write, cut in half.
    const inner = fixedViewsDisk();
    let cut = false;
    let pieces = 0;
    /** @type {import('./keeper.js').Disk} */
    const disk = {
        ...inner,
        async open(name){
            const file = await inner.open(name);
            return { ...file, write(view, where){
                if (cut && name.startsWith('pack') && ++pieces === 1)
                {
                    return file.write(view.subarray(0, view.length >>> 1), where);
                }
                return file.write(view, where);
            } };
        },
    };
    const body = Uint8Array.from({ length: 2.5 * MIB }, (_, i)=>i * 17 + (i >>> 12));
    const first = await cacheOf({ budget: 16 * MIB, segmentBytes: MIB, disk });
    cut = true;
    assert.equal(first.reader.put('big', body, ONLY), true);
    first.step(200);
    first.step(200);
    assert.equal(first.reader.look('big'), 'hot', 'an only copy the disk did not take whole stays');
    assert.ok(first.keeper.figures().diskFailures > 0, 'the cut said');
    cut = false;
    // The pack the cut body was refused by is left; the next opens behind a promise.
    for (let tries = 0; tries < 10 && first.reader.look('big') === 'hot'; tries++)
    {
        await new Promise(resolve=>setTimeout(resolve, 0));
        first.step(200);
    }
    assert.equal(first.reader.look('big'), 'cold', 'written whole once the disk takes it');
    assert.equal(first.keeper.save(), true);
    first.keeper.close();
    const second = await cacheOf({ budget: 16 * MIB, segmentBytes: MIB, disk });
    assert.deepEqual(second.reader.with('big', read=>read.slice(), { wait: true }), body,
        'read back whole by a keeper opened again');
});

test('the room lists of the shared segments are counted beside their memory, nine bytes a grain',
    async()=>{
    // A shared segment is taken with its first body, and its lists with it.
        const { keeper, reader } = await cacheOf({ budget: 256 * KIB, segmentBytes: 64 * KIB });
        const grains = 64 * KIB / 512;
        // Nine bytes a grain, a head and a tail an order, and the three counts.
        const each = grains * 9 + 2 * 4 * (Math.log2(grains) + 1) + 3 * 4;
        assert.equal(keeper.figures().metadataBytes, 0, 'no segment yet');
        reader.put('b/0', bytes(8192, 0));
        assert.equal(keeper.figures().metadataBytes, each);
        for (let n = 1; n < 20; n++)
        {
            reader.put(`b/${n}`, bytes(8192, n));
        }
        assert.equal(keeper.figures().metadataBytes % each, 0);
        assert.ok(keeper.figures().metadataBytes > each, 'a segment more is one more');
    });

test('a sweep cools a bounded part of the idle bodies, the rest at the'
    + ' sweeps after: none left moving',
async()=>{
    const { reader, keeper, step } = await cacheOf({ budget: 64 * MIB, segmentBytes: 16 * MIB,
        disk: fixedViewsDisk(), coldAfterMs: 100 });
    for (let n = 0; n < 4096; n++)
    {
        assert.equal(reader.put(`b/${n}`, bytes(4096, n)), true);
    }
    await new Promise(resolve=>setTimeout(resolve, 0));
    step(200);
    const first = keeper.figures().cold;
    assert.ok(first > 0 && first <= 1025,
        `${first} of 4096 cooled by one sweep, 4 MiB and one body`);
    const looks = Array.from({ length: 4096 }, (_, n)=>reader.look(`b/${n}`));
    assert.ok(looks.every(look=>look === 'hot' || look === 'cold'),
        'nothing left moving between sweeps');
    for (let sweeps = 0; sweeps < 8 && keeper.figures().cold < 4096; sweeps++)
    {
        step(200);
    }
    assert.equal(keeper.figures().cold, 4096, 'the rest at the sweeps after');
});

/**
 * A memory disk that counts the bytes written to it.
 *
 * @returns {{ disk: any, written: () => number }}
 */
const countedDisk = ()=>{
    const disk = memoryDisk();
    let written = 0;
    const open = disk.open.bind(disk);
    return {
        disk: { ...disk, async open(/** @type {string} */ name){
            const file = await open(name);
            return { ...file, write(/** @type {Uint8Array} */ view, /** @type {{ at: number }} */ where){
                written += view.length;
                return file.write(view, where);
            } };
        } },
        written: ()=>written,
    };
};

test(
    'a large body cools a bounded part a sweep, read where it lies meanwhile, and comes back whole',
    async()=>{
        const { disk, written } = countedDisk();
        const { reader, keeper, step } = await cacheOf({ budget: 64 * MIB, segmentBytes: MIB, disk,
            coldAfterMs: 10, goneAfterMs: 1e9 });
        const body = Uint8Array.from({ length: 20 * MIB }, (_, i)=>(i * 7) & 255);
        assert.equal(reader.put('big', body, ONLY), true);
        let sweeps = 0;
        for (let before = written(); reader.look('big') === 'hot'; before = written())
        {
            step(100);
            sweeps++;
            assert.ok(written() - before <= 5 * MIB,
                `sweep ${sweeps} wrote ${written() - before} bytes`);
            if (reader.look('big') === 'hot')
            {
                assert.equal(reader.with('big', read=>read[12345]), body[12345],
                    'read in place meanwhile');
            }
            assert.ok(sweeps < 20, 'cooled in the end');
        }
        assert.ok(sweeps >= 5, `${sweeps} sweeps for 20 MiB`);
        assert.equal(reader.look('big'), 'cold');
        assert.deepEqual(reader.with('big', read=>read.slice(), { wait: true }), body);
        assert.equal(keeper.figures().deadDiskBytes, 0);
    });

test('a large body written anew or dropped while a part of it is written'
    + ' leaves no copy of the old one',
async()=>{
    const { disk } = countedDisk();
    const { reader, keeper, step } = await cacheOf({ budget: 64 * MIB, segmentBytes: MIB, disk,
        coldAfterMs: 10, goneAfterMs: 1e9 });
    const old = new Uint8Array(12 * MIB).fill(1);
    const fresh = new Uint8Array(12 * MIB).fill(2);
    assert.equal(reader.put('big', old, ONLY), true);
    step(100);
    assert.equal(reader.look('big'), 'hot', 'a part written');
    // Written anew where it lies: the part written is the old body's.
    assert.equal(reader.put('big', fresh, ONLY), true);
    for (let sweeps = 0; reader.look('big') === 'hot' && sweeps < 20; sweeps++)
    {
        step(100);
    }
    assert.equal(reader.look('big'), 'cold');
    const back = reader.with('big', read=>[read[0], read[6 * MIB], read[12 * MIB - 1]],
        { wait: true });
    assert.deepEqual(back, [2, 2, 2], 'the new body, every part of it');
    assert.equal(keeper.figures().deadDiskBytes, 12 * MIB,
        'the old one\'s part dead on the disk');
    // Dropped meanwhile: nothing of it comes back.
    assert.equal(reader.put('gone', old, ONLY), true);
    step(100);
    reader.drop('gone');
    step(100);
    assert.equal(reader.look('gone'), null);
});

test('a take of the account is made whole where the bodies that can leave cover it,'
    + ' more than a sweep\'s pass',
async()=>{
    // 16 MiB of bodies of 1 MiB, each in a segment of its own: a guest
    // asking 8 MiB needs half of them gone, twice what a sweep cools. A take
    // refused here is a program's allocation failed with the room there to
    // be had: the program does not ask again. None is an only copy.
    const fill = (/** @type {{ reader: any }} */ { reader: into })=>{
        for (let n = 0; n < 16; n++)
        {
            into.put(`b/${n}`, bytes(MIB, n));
        }
    };
    const memory = createAccountMemory({ limit: 16 * MIB + 64 * KIB
            + await controlOf({ budget: 16 * MIB, segmentBytes: MIB }, fill),
    kinds: { cache: Infinity, guest: Infinity, control: Infinity } });
    const { keeper, reader } = await cacheOf({ account: memory, budget: 16 * MIB,
        segmentBytes: MIB });
    const guest = openAccount(memory, { room: wanted=>keeper.makeRoom(wanted) });
    fill({ reader });
    assert.equal(keeper.figures().placedBytes, 16 * MIB);
    assert.equal(guest.take(8 * MIB, 'guest'), true, 'made in one take');
    assert.equal(keeper.figures().placedBytes, 8 * MIB, 'no more went than it needed');
    assert.deepEqual([keeper.figures().roomMade, keeper.figures().roomRefused], [1, 0]);
    assert.ok(keeper.figures().roomFreedBytes >= 8 * MIB, 'what it gave back is counted');
});

test('a take the bodies that can leave cover whole is made for, though the keeper\'s own'
    + ' memory is over the limit',
async()=>{
    // A full 8 MiB cache in an account sized for it and the keeper's memory
    // to the byte, then 64 KiB more of the keeper's memory charged past the
    // limit (its index grew): a take of 1 MiB is one the cache's bodies make
    // room for whole.
    const fill = (/** @type {{ reader: any }} */ { reader: into })=>{
        for (let n = 0; n < 128; n++)
        {
            into.put(`b/${n}`, bytes(64 * KIB, n));
        }
    };
    const memory = createAccountMemory({ limit: 8 * MIB + await controlOf({ budget: 8 * MIB,
        segmentBytes: MIB }, fill), kinds: { cache: Infinity, guest: Infinity,
        control: Infinity } });
    const { keeper, reader } = await cacheOf({ account: memory, budget: 8 * MIB,
        segmentBytes: MIB });
    fill({ reader });
    assert.equal(keeper.figures().placedBytes, 8 * MIB);
    openAccount(memory).overdraw(64 * KIB, 'control');
    const figures = openAccount(memory).figures();
    assert.ok(figures.limit !== null && figures.used > figures.limit,
        'the keeper\'s own memory is over the limit');
    const guest = openAccount(memory, { room: wanted=>keeper.makeRoom(wanted) });
    assert.equal(guest.take(MIB, 'guest'), true, 'cooling the cache makes the room');
    assert.equal(keeper.figures().roomRefused, 0);
});

test('a reservation let go of outside a sweep\'s part is back at the next reserve:'
    + ' the sweep does not claim it',
async()=>{
    // 40000 records, so a sweep's 16384-record part cannot cover the index.
    // The cursor walks past two records, which are freed, reused for two
    // large reservations and let go of; a later sweep does not look at
    // them, and the reservation after it needs exactly their room.
    const { reader, keeper, step } = await cacheOf({ budget: 21 * MIB, segmentBytes: MIB,
        coldAfterMs: 1e9, goneAfterMs: 1e9 });
    const count = 40000;
    const half = MIB / 2;
    for (let n = 0; n < count; n++)
    {
        assert.equal(reader.put(`b/${n}`, bytes(16, n), ONLY), true, `b/${n}`);
    }
    step(1);
    reader.drop('b/0');
    reader.drop('b/1');
    step(1);
    step(1);
    assert.deepEqual([reader.look('b/0'), reader.look('b/1')], [null, null],
        'their records are free again');
    assert.ok(reader.reserve('gone/1', half, ONLY), 'a large reservation in a freed record');
    assert.ok(reader.reserve('gone/2', half, ONLY), 'and one in the other');
    reader.abandon('gone/1');
    reader.abandon('gone/2');
    assert.ok(keeper.figures().segmentBytes >= 20 * MIB, 'their room is still held');
    // A sweep beginning past the freed records: its part does not look at them.
    step(1);
    assert.ok(reader.reserve('need', MIB),
        'the room let go of is given back at the next reserve');
});


test('room asked over a debt is made for both or not begun: the bodies that cover the take alone'
    + ' but not the debt with it move none',
async()=>{
    // 512 KiB of bodies that can leave, the keeper's memory 448 KiB over the
    // limit: a take of 128 KiB is covered by the bodies alone, never with the debt.
    const fill = (/** @type {{ reader: any }} */ { reader: into })=>{
        for (let n = 0; n < 8; n++)
        {
            into.put(`b/${n}`, bytes(64 * KIB, n));
        }
    };
    const memory = createAccountMemory({ limit: 512 * KIB + await controlOf({ budget: 512 * KIB,
        segmentBytes: MIB }, fill), kinds: { cache: Infinity, guest: Infinity,
        control: Infinity } });
    const { keeper, reader } = await cacheOf({ account: memory, budget: 512 * KIB,
        segmentBytes: MIB });
    fill({ reader });
    openAccount(memory).overdraw(448 * KIB, 'control');
    const guest = openAccount(memory, { room: wanted=>keeper.makeRoom(wanted) });
    assert.equal(guest.take(128 * KIB, 'guest'), false, 'the debt and the take: past the bodies');
    assert.equal(keeper.figures().placedBytes, 512 * KIB, 'no body went for it');
    assert.equal(guest.take(32 * KIB, 'guest'), true, 'one the bodies cover with the debt is made');
});

test('a reserve over a debt the bodies that can leave cover with it is placed', async()=>{
    // The cache full, the keeper's memory over the limit: a body of its own
    // segment the cache's bodies make room for, the debt included, is placed
    // by their going.
    const fill = (/** @type {{ reader: any }} */ { reader: into })=>{
        for (let n = 0; n < 8; n++)
        {
            into.put(`b/${n}`, bytes(64 * KIB, n));
        }
    };
    const memory = createAccountMemory({ limit: 512 * KIB + await controlOf({ budget: 512 * KIB,
        segmentBytes: MIB }, fill), kinds: { cache: Infinity, control: Infinity } });
    const { keeper, reader } = await cacheOf({ account: memory, budget: 512 * KIB,
        segmentBytes: MIB });
    fill({ reader });
    openAccount(memory).overdraw(64 * KIB, 'control');
    // Past a quarter of a segment: a segment of its own, placed by budget.
    assert.equal(reader.put('new', bytes(320 * KIB, 9)), true, 'placed by bodies going');
    assert.equal(keeper.figures().refusedRoom, 0);
});

test('room let go of by a reservation abandoned or memory held is had before any body leaves, with'
    + ' no sweep between', async()=>{
    /** @type {[string, number, boolean][]} */
    const cases = [['its own segment', 4 * MIB, false], ['a shared block', 64 * KIB, false],
        ['held memory', 4 * MIB, true]];
    for (const [what, length, held] of cases)
    {
        const fill = (/** @type {{ reader: any }} */ { reader: into })=>{
            for (let n = 0; n < 4; n++)
            {
                into.put(`b/${n}`, bytes(MIB, n));
            }
        };
        const memory = createAccountMemory({ limit: 8 * MIB + await controlOf({ budget: 8 * MIB,
            segmentBytes: MIB }, fill), kinds: { cache: Infinity, guest: Infinity,
            control: Infinity } });
        const { keeper, reader } = await cacheOf({ account: memory, budget: 8 * MIB,
            segmentBytes: MIB });
        fill({ reader });
        const room = held ? reader.hold('scratch', length) : reader.reserve('scratch', length);
        assert.ok(room !== null, what);
        reader.abandon('scratch');
        const guest = openAccount(memory, { room: wanted=>keeper.makeRoom(wanted) });
        // What the account has, the room let go of included: no body has to go for it.
        const free = 8 * MIB - 4 * MIB;
        assert.equal(guest.take(free, 'guest'), true, what);
        assert.deepEqual([0, 1, 2, 3].map(n=>reader.look(`b/${n}`)),
            ['hot', 'hot', 'hot', 'hot'], `${what}: no body left for it`);
    }
});

test('a body written anew while read, or a writer overtaken, lets its room go once left, before any'
    + ' body leaves', async()=>{
    for (const how of ['its last reader leaves', 'its writer is overtaken'])
    {
        const fill = (/** @type {{ reader: any }} */ { reader: into })=>{
            for (let n = 0; n < 4; n++)
            {
                into.put(`b/${n}`, bytes(MIB, n));
            }
        };
        const memory = createAccountMemory({ limit: 8 * MIB + await controlOf({ budget: 8 * MIB,
            segmentBytes: MIB }, fill), kinds: { cache: Infinity, guest: Infinity,
            control: Infinity } });
        const { keeper, reader } = await cacheOf({ account: memory, budget: 8 * MIB,
            segmentBytes: MIB });
        fill({ reader });
        if (how === 'its last reader leaves')
        {
            reader.put('x', bytes(2 * MIB, 9));
            reader.with('x', ()=>{
                assert.equal(reader.put('x', bytes(2 * MIB, 8)), true);
            });
        }
        else
        {
            // Another thread's reader writes the name anew while this one writes it.
            const other = createReader({ shared: keeper.shared,
                keeper: { ownThread: true, reserve: keeper.reserve,
                    raise: name=>keeper.raise(name), raiseLater: ()=>{},
                    drop: ()=>{} } });
            const first = /** @type {Uint8Array} */ (other.reserve('x', 2 * MIB));
            first.fill(9);
            assert.equal(reader.put('x', bytes(2 * MIB, 8)), true, 'a newer write of the name');
            assert.equal(other.commit('x'), true, 'the first was in time, overtaken');
        }
        // 4 MiB of bodies, 2 MiB of x, 2 MiB let go of: a take of 2 MiB moves no body.
        const guest = openAccount(memory, { room: wanted=>keeper.makeRoom(wanted) });
        assert.equal(guest.take(2 * MIB, 'guest'), true, how);
        assert.deepEqual([0, 1, 2, 3].map(n=>reader.look(`b/${n}`)),
            ['hot', 'hot', 'hot', 'hot'], `${how}: no body left for it`);
        assert.equal(reader.with('x', body=>body[0]), 8);
    }
});

test('a cold body raised has the room readers let go of before any body leaves for it', async()=>{
    const { keeper, reader, step } = await cacheOf({ budget: 8 * MIB, segmentBytes: MIB,
        disk: memoryDisk(), coldAfterMs: 10 });
    assert.equal(reader.put('cold', bytes(MIB, 7)), true);
    step(100);
    keeper.sweep();
    assert.equal(reader.look('cold'), 'cold');
    for (let n = 0; n < 4; n++)
    {
        assert.equal(reader.put(`b/${n}`, bytes(MIB, n)), true);
    }
    assert.ok(reader.reserve('scratch', 4 * MIB) !== null);
    reader.abandon('scratch');
    assert.equal(keeper.raise('cold'), true);
    assert.deepEqual([0, 1, 2, 3].map(n=>reader.look(`b/${n}`)),
        ['hot', 'hot', 'hot', 'hot'], 'no body left for it');
    assert.equal(reader.with('cold', body=>body[0]), 7);
});

test('room whose own preparation the account cannot hold as well is refused before any body leaves',
    async()=>{
    // Four bodies that can leave, the account full, and 2000 records the
    // index has made: the list of the oldest makeRoom picks the bodies by,
    // 12 bytes a record, is first made by this take and charged to the
    // keeper's kind. A take the bodies cover to the unit, but not with that
    // list, moves nothing; one the list's size smaller is made.
        const fill = (/** @type {{ reader: any }} */ { reader: into })=>{
            for (let n = 0; n < 2000; n++)
            {
                into.put(`t/${n}`, bytes(16, 1));
                into.drop(`t/${n}`);
            }
            for (let n = 0; n < 4; n++)
            {
                into.put(`b/${n}`, bytes(MIB, n));
            }
        };
        const memory = createAccountMemory({ limit: 4 * MIB + await controlOf({ budget: 4 * MIB,
            segmentBytes: MIB }, fill), kinds: { cache: Infinity, guest: Infinity,
            control: Infinity } });
        const { keeper, reader } = await cacheOf({ account: memory, budget: 4 * MIB,
            segmentBytes: MIB });
        fill({ reader });
        const account = openAccount(memory);
        const { limit, used } = account.figures();
        assert.equal(keeper.figures().listBytes, 0, 'no list made yet');
        const guest = openAccount(memory, { room: wanted=>keeper.makeRoom(wanted) });
        const all = /** @type {number} */ (limit) - used + 4 * MIB;
        assert.equal(guest.take(all, 'guest'), false, 'the list takes a unit of it');
        assert.deepEqual([0, 1, 2, 3].map(n=>reader.look(`b/${n}`)),
            ['hot', 'hot', 'hot', 'hot'], 'no body left for a take refused');
        assert.equal(guest.take(all - 8 * ACCOUNT_UNIT, 'guest'), true, 'the rest is made');
    });

test('a reserve whose room\'s own preparation the account cannot hold as well moves no body',
    async()=>{
        const fill = (/** @type {{ reader: any }} */ { reader: into })=>{
            for (let n = 0; n < 2000; n++)
            {
                into.put(`t/${n}`, bytes(16, 1));
                into.drop(`t/${n}`);
            }
            for (let n = 0; n < 4; n++)
            {
                into.put(`b/${n}`, bytes(MIB, n));
            }
        };
        const memory = createAccountMemory({ limit: 4 * MIB + await controlOf({ budget: 4 * MIB,
            segmentBytes: MIB }, fill), kinds: { cache: Infinity, control: Infinity } });
        const { reader } = await cacheOf({ account: memory, budget: 4 * MIB, segmentBytes: MIB });
        fill({ reader });
        // A body of its own segment that all four bodies leaving make room for, but not with
        // the list of the oldest that finds them.
        assert.equal(reader.put('new', bytes(4 * MIB, 9)), false);
        assert.deepEqual([0, 1, 2, 3].map(n=>reader.look(`b/${n}`)),
            ['hot', 'hot', 'hot', 'hot'], 'no body left for a reserve refused');
    });

test('a body the budget has no room for takes no segment: refusals leave the memory and the'
    + ' segments as they were', async()=>{
    const { keeper, reader } = await cacheOf({ budget: 1024 * KIB, segmentBytes: 256 * KIB });
    // Only copies with no disk: none can leave.
    for (let i = 0; reader.put(`f${i}`, bytes(24 * KIB, i), ONLY); i++)
    {
        assert.ok(i < 64, 'the budget fills');
    }
    const before = keeper.figures();
    const memory = keeper.shared.memory.buffer.byteLength;
    assert.ok(before.segmentsMade <= 5, `${before.segmentsMade} segments for a budget of four`);
    for (let i = 0; i < 20; i++)
    {
        assert.equal(reader.reserve(`r${i}`, 32 * KIB), null);
        assert.equal(reader.hold(`h${i}`, 32 * KIB), null);
    }
    const after = keeper.figures();
    assert.equal(after.segmentsMade, before.segmentsMade);
    assert.equal(after.segmentsMade - after.segmentsLetGo, after.segments, 'each holds memory');
    assert.equal(keeper.shared.memory.buffer.byteLength, memory);
});

test('seeded runs on a budget too tight for them: every segment taken and not let go of holds'
    + ' memory of the budget, and the memory grows no further than the budget', async()=>{
    for (let seed = 1; seed <= 8; seed++)
    {
        let state = seed * 2654435761 >>> 0;
        const next = ()=>{
            state ^= state << 13;
            state ^= state >>> 17;
            state ^= state << 5;
            return (state >>> 0) / 2 ** 32;
        };
        const { keeper, reader, step } = await cacheOf({ budget: 512 * KIB,
            segmentBytes: 128 * KIB });
        let most = 0;
        for (let n = 0; n < 600; n++)
        {
            const name = `n${Math.floor(next() * 40)}`;
            const length = 1 + Math.floor(next() ** 2 * 96 * KIB);
            const roll = next();
            if (roll < 0.35)
            {
                reader.put(name, bytes(length, n), next() < 0.5 ? ONLY : 0);
            }
            else if (roll < 0.5)
            {
                if (reader.reserve(name, length) !== null && next() < 0.5)
                {
                    reader.commit(name);
                }
            }
            else if (roll < 0.6)
            {
                reader.hold(name, length);
            }
            else if (roll < 0.75)
            {
                reader.abandon(name);
            }
            else if (roll < 0.9)
            {
                reader.drop(name);
            }
            else
            {
                step(Math.floor(next() * 120));
            }
            const held = keeper.figures();
            assert.equal(held.segmentsMade - held.segmentsLetGo, held.segments,
                `seed ${seed}, step ${n}: a segment that holds nothing`);
            most = Math.max(most, keeper.shared.memory.buffer.byteLength);
        }
        assert.ok(most <= 4 * 1024 * KIB, `seed ${seed}: the memory reached ${most} bytes`);
    }
});

test('a body of its own segment written anew smaller, the budget full, is written in that segment,'
    + ' its pages past the new body given back', async()=>{
    const { keeper, reader } = await cacheOf({ budget: 512 * KIB, segmentBytes: 256 * KIB });
    assert.equal(reader.put('x', bytes(512 * KIB, 1), ONLY), true);
    assert.equal(reader.put('x', bytes(400 * KIB, 2), ONLY), true, 'a segment of its own, smaller');
    assert.deepEqual(reader.with('x', body=>[body.length, body[0], body[body.length - 1]]),
        [400 * KIB, 2, 2]);
    assert.equal(keeper.figures().segmentBytes, 400 * KIB, 'the pages past it given back');
    assert.equal(reader.put('x', bytes(100 * KIB, 3), ONLY), true, 'a body for a shared one');
    assert.equal(keeper.figures().segmentBytes, 100 * KIB);
    assert.equal(reader.put('y', bytes(300 * KIB, 4), ONLY), true, 'the room given back is had');
    assert.equal(keeper.figures().refusedRoom, 0);
});

test('a take of the account is made from the bodies above the one each shared segment cannot'
    + ' let go: the segment\'s pages past the body that stays given back', async()=>{
    // Four segments of 1 MiB on a machine's pages, each opened by a body that cannot
    // leave - a reservation not committed (a bundle's block waiting on the network) or
    // a body another thread reads - then 15 bodies of 64 KiB above it that may. A guest
    // grow past what the account has left asks room that only those bodies make:
    // refused, it is a program's malloc failed.
    const segmentBytes = MIB;
    const block = 64 * KIB;
    const pagesMemory = new WebAssembly.Memory({ initial: 1, maximum: 257, shared: true });
    const pages = openPages({ identity: identity(), memory: pagesMemory, at: 0, first: 1,
        count: 256 });
    const memory = createAccountMemory({ limit: 32 * MIB,
        kinds: { cache: 4 * MIB, guest: Infinity, control: Infinity } });
    const { keeper, reader } = await cacheOf({ account: memory, segmentBytes, disk: null,
        memory: pageArena(pagesMemory, pages) });
    /** @type {(() => void)[]} */
    const reads = [];
    for (let s = 0; s < 4; s++)
    {
        if (s % 2 === 0)
        {
            assert.ok(reader.reserve(`pin/${s}`, block), `pin/${s}`);
        }
        else
        {
            assert.equal(reader.put(`pin/${s}`, bytes(block, 200 + s)), true);
            reads.push(readElsewhere(keeper, `pin/${s}`));
        }
        for (let n = 1; n < segmentBytes / block; n++)
        {
            assert.equal(reader.put(`b/${s}/${n}`, bytes(block, n)), true, `b/${s}/${n}`);
        }
    }
    assert.equal(keeper.figures().segments, 4);
    assert.equal(keeper.figures().placedBytes, 4 * MIB);
    const guest = openAccount(memory, { room: wanted=>keeper.makeRoom(wanted) });
    const figures = guest.figures();
    assert.equal(guest.take(/** @type {number} */ (figures.limit) - figures.used, 'guest'), true);
    const free = pages.free();
    assert.equal(guest.take(2 * MIB, 'guest'), true, 'the bodies above the pins make it');
    assert.deepEqual([keeper.figures().roomMade, keeper.figures().roomRefused], [1, 0]);
    assert.ok(pages.free() - free >= 2 * MIB / PAGE_BYTES, 'their pages back in the memory');
    for (let s = 0; s < 4; s += 2)
    {
        assert.ok(reader.commit(`pin/${s}`), `pin/${s} written where it was reserved`);
        assert.equal(reader.with(`pin/${s + 1}`, body=>body[0]), 201 + s, 'read where it lies');
    }
    reads.forEach(leave=>leave());
    // A segment trimmed grows again into the pages it gave back.
    guest.give(4 * MIB, 'guest');
    for (let n = 1; n < segmentBytes / block; n++)
    {
        assert.equal(reader.put(`again/${n}`, bytes(block, n)), true, `again/${n}`);
    }
});
