/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A space far larger than its memory, the case a 64-bit guest meets: 12 GiB of
 * frames over a plain memory32 of a few hot pages, the rest in the page file.
 * No memory64 is needed for it - only hot RAM past 4 GiB needs one. Its entries
 * are 4 bytes, their deltas mod 2^32 of an address's low 32 bits; its addresses
 * numbers past 2^32; its frames' words in state pages taken as its chunks are
 * used and given back as they empty.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { FRAME_BYTES, isUnmapped, placeOf } from './frame-table.js';
import { NULL_FRAME, STOPPED, fileByte, fileSource, keeperFile } from './frames.fixture.js';
import { accountOf, farSpaceOf } from './frames-space.fixture.js';
import { openKeeper } from './keeper.js';
import { memoryDisk } from './disk.fixture.js';

const F = FRAME_BYTES;
const G4 = 2 ** 32;
/** 12 GiB of frames. */
const FRAMES = 3 * 65536;
/** The hot pages. */
const HOT = 16;
/** The account under it: the hot pages and a state page a chunk. */
const ACCOUNT = accountOf(FRAMES, HOT);

/**
 * The space over a keeper on a disk in memory, its page file.
 *
 * @param {number} [limit]  the commit limit, in frames
 */
const farSpace = async(limit = 0)=>{
    const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 16,
        disk: memoryDisk() });
    await keeper.ready();
    return { keeper, NULL: NULL_FRAME,
        ...farSpaceOf({ frames: FRAMES, hot: HOT, pageFile: keeperFile(keeper), limit }) };
};

/** A byte the tests write at `address`, its own for every address. @param {number} address */
const byteAt = address=>(Math.floor(address / 7) + (address % 251)) & 255;

test('a 12 GiB space over 16 hot pages of a memory32: frames across 4 and 8 GiB mapped,'
    + ' written, sent to the page file and read back byte for byte; viewed and pinned'
    + ' across 4 GiB; its state pages kept until the space ends', async()=>{
    const far = await farSpace();
    const { space, read, write, pages } = far.open();
    assert.equal(space.entryBytes, 4, 'a memory32: 4-byte entries, past 4 GiB as well');
    const runs = [[0, 2], [65534, 4], [131070, 4], [FRAMES - 2, 2]];
    for (const [frame, length] of runs)
    {
        assert.equal(space.map(frame * F, length * F), 'ok', `frames ${frame} on`);
    }
    // Bytes in each run, and a 4-byte value straddling each boundary.
    const addresses = [5, G4 - 2, G4 - 1, G4, G4 + 1, 2 * G4 - 3, 2 * G4 + 7,
        FRAMES * F - 1, 65535 * F + 9, 131072 * F + 9];
    for (const address of addresses)
    {
        write(address, byteAt(address));
    }
    // Pressure: 40 frames more over the space, every one written; most go out.
    for (let k = 0; k < 40; k++)
    {
        const frame = 1000 + k * 4096;
        assert.equal(space.map(frame * F, F), 'ok');
        write(frame * F + k, k + 1);
    }
    assert.ok(space.figures().pagesOut >= 20, `${space.figures().pagesOut} pages out`);
    for (const address of addresses)
    {
        assert.equal(read(address), byteAt(address), `0x${address.toString(16)}`);
    }
    for (let k = 0; k < 40; k++)
    {
        assert.equal(read((1000 + k * 4096) * F + k), k + 1);
    }
    // A view across 4 GiB: the two frames' bytes in place, read back from the disk first.
    space.evictNow((65534) * F, 4 * F);
    const pieces = space.view(G4 - 2, 4);
    assert.ok(Array.isArray(pieces));
    const seen = pieces.flatMap(piece=>[...piece]);
    assert.deepEqual(seen, [G4 - 2, G4 - 1, G4, G4 + 1].map(byteAt));
    assert.ok(placeOf(far.table, G4) >= 0, 'pinned: resident, the fast path');
    assert.equal(space.release(G4 - 2, 4), true);
    assert.equal(space.pin(G4 - F, 2 * F), 'ok');
    assert.equal(space.release(G4 - F, 2 * F), true);
    const statePages = space.figures().statePages;
    assert.ok(statePages >= 6, `${statePages} state pages`);
    assert.equal(space.unmap(0, FRAMES * F), true);
    space.settle();
    assert.equal(space.figures().statePages, statePages, 'every state page kept');
    assert.equal(pages.free(), ACCOUNT - statePages, 'every other page given back');
    assert.equal(far.keeper.under('frames/').bodies, 0, 'every copy dropped');
    assert.ok(isUnmapped(far.table, 131072, far.NULL));
    space.close({ end: true });
    assert.equal(pages.free(), ACCOUNT, 'the state pages given back as the space ends');
});

test('an opening that dies making a state page past 8 GiB: gone leaves the space whole and'
    + ' going on', async()=>{
    const far = await farSpace();
    const living = far.open();
    assert.equal(living.space.map(G4, F), 'ok');
    const dead = far.open('placed');
    // Its first `placed` is the state page of the chunk at 8 GiB + 5 frames.
    assert.throws(()=>dead.space.map(2 * G4 + 5 * F, F), STOPPED);
    living.space.gone(dead.space.id);
    living.space.settle();
    const figures = living.space.figures();
    // It died once the directory named its page: the page is the chunk's, kept.
    assert.deepEqual([figures.lockedBy, figures.pages.unplaced, figures.statePages], [0, 0, 2],
        'the lock broken, its page kept as the chunk\'s beside the living one\'s');
    assert.equal(living.space.map(2 * G4 + 5 * F, F), 'ok');
    living.write(2 * G4 + 5 * F + 3, 42);
    assert.equal(living.read(2 * G4 + 5 * F + 3), 42);
    assert.equal(living.space.unmap(0, FRAMES * F), true);
    living.space.settle();
    assert.equal(living.space.figures().statePages, 2, 'the state pages kept');
    assert.equal(living.pages.free(), ACCOUNT - 2);
    living.space.close({ end: true });
    assert.equal(living.pages.free(), ACCOUNT);
});

test('a 12 GiB space with a commit limit of 8 GiB backs 8 GiB of it and no more', async()=>{
    const far = await farSpace(2 * 65536);
    const { space, read, pages } = far.open();
    const { source } = fileSource();
    assert.equal(space.map(0, 2 * G4, { deferred: true }), 'ok', '8 GiB backed, no page yet');
    assert.equal(pages.figures().committed, 2 * 65536);
    assert.equal(space.map(2 * G4, F), 'failed');
    assert.equal(space.figures().overCommit, 1);
    assert.equal(space.source(2 * G4, F, source), 'ok', 'a clean file\'s frame charges nothing');
    assert.equal(read(2 * G4 + 3), fileByte(2 * 65536, 3));
    assert.equal(space.unmap(2 * G4, F), true);
    assert.equal(read(G4 + 3), 0, 'a zeroed page past 4 GiB');
    assert.equal(space.unmap(G4, F), true);
    assert.equal(space.map(2 * G4, F), 'ok', 'one given back, one backed');
    assert.equal(pages.figures().committed, 2 * 65536);
    assert.equal(space.unmap(0, FRAMES * F), true);
    assert.equal(pages.figures().committed, 0);
});

test('releaseAll in a 64 GiB space over 16 hot pages looks at the RAM\'s pages, never the space\'s'
    + ' frames: pins on frames far apart let go of, the frames and charge kept', async()=>{
    const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 16,
        disk: memoryDisk() });
    await keeper.ready();
    const frames = 2 ** 20;
    const far = farSpaceOf({ frames, hot: HOT, pageFile: keeperFile(keeper) });
    const { space, read, write, pages } = far.open();
    const pinned = [0, 4095, 4096, 300_000, 700_001, frames - 1];
    for (const frame of pinned)
    {
        assert.equal(space.map(frame * F, F), 'ok');
        write(frame * F + 1, frame & 255);
        assert.equal(space.pin(frame * F, F), 'ok');
    }
    assert.equal(space.pin(frames * F - 1, 1), 'ok', 'the last frame pinned twice');
    const committed = pages.figures().committed;
    const looked = space.figures().looked;
    const taken = far.account - pages.free();
    assert.equal(space.releaseAll(), pinned.length + 1);
    // The pages are handed out from the first: the walk ends at the last one pinned.
    const seen = space.figures().looked - looked;
    assert.ok(seen <= taken, `looked at ${seen} pages, ${taken} taken of ${far.account}`);
    assert.deepEqual([space.figures().pinsNow, pages.figures().committed], [0, committed]);
    for (const frame of pinned)
    {
        assert.equal(read(frame * F + 1), frame & 255);
    }
    assert.equal(space.unmap(0, frames * F), true, 'nothing pinned holds a frame');
    assert.equal(space.close({ end: true }), true);
    assert.equal(pages.free(), far.account, 'every page back as the space ends');
    keeper.close();
});
