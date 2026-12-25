/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Shared segments on a machine's pages, taken between a program's frames: the
 * keeper's own memory for them follows what is placed in them, and held memory,
 * which never leaves, packs into as few segments as it fills.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { cacheOf } from './cache.fixture.js';
import { createAccountMemory, openAccount } from './account.js';
import { PAGE_BYTES, openPages, pageArena } from './pages.js';
import { identity } from './identity.fixture.js';

const KIB = 1024;
const MIB = 1024 * KIB;

/**
 * A 64 MiB machine whose program takes a frame at every step, the lowest free page,
 * between the cache's bodies that can leave and small held memory.
 *
 * @param {number} [steps]
 */
const interleaved = async(steps = 160)=>{
    const count = 64 * MIB / PAGE_BYTES;
    const pagesMemory = new WebAssembly.Memory({ initial: 1, maximum: count + 1, shared: true });
    const pages = openPages({ identity: identity(), memory: pagesMemory, at: 0, first: 1, count });
    const memory = createAccountMemory({ limit: 64 * MIB,
        kinds: { cache: Infinity, guest: Infinity, control: Infinity } });
    const { keeper, reader, step } = await cacheOf({ account: memory, segmentBytes: 16 * MIB,
        disk: null, memory: pageArena(pagesMemory, pages) });
    const guest = openAccount(memory, {});
    let held = 0;
    for (let i = 0; i < steps; i++)
    {
        assert.equal(reader.put(`b/${i}`, new Uint8Array(96 * KIB).fill(i)), true, `b/${i}`);
        if (i % 2 === 0)
        {
            const length = 20 * KIB + (i % 7) * 2 * KIB;
            assert.ok(reader.hold(`h/${i}`, length), `h/${i}`);
            held += length;
        }
        // A program's frame the account has no room for is its malloc failed, not
        // the keeper's: counted by the lists' share below.
        for (let g = 0; g < 2 && guest.take(PAGE_BYTES, 'guest'); g++)
        {
            assert.ok(pages.take(), 'a frame');
        }
    }
    return { keeper, reader, step, held };
};

test('the room lists of shared segments taken between frames follow what is placed, not the'
    + ' segments\' size', async()=>{
    const { keeper } = await interleaved();
    const figures = keeper.figures();
    assert.ok(figures.metadataBytes * 8 <= figures.placedBytes,
        `${figures.metadataBytes} bytes of lists for ${figures.placedBytes} placed`
        + ` in ${figures.segments} segments`);
});

test('held memory taken between frames packs into the segments it fills: those of bodies that'
    + ' leave go whole', async()=>{
    const { keeper, reader, step, held } = await interleaved();
    for (let i = 0; i < 160; i++)
    {
        reader.drop(`b/${i}`);
    }
    // Empty a while, a segment is let go of at a sweep.
    step(100);
    step(100);
    const figures = keeper.figures();
    // However many they are, as the frames lie: their bytes are what is held, near enough.
    assert.ok(figures.segmentBytes <= held * 1.25,
        `${figures.segmentBytes} bytes of segments for ${held} held`);
});

test('a shared segment the frames around it hold to a few pages has a page of room lists, not'
    + ' those of the whole segment', async()=>{
    // Frames on every fifth page of a 16 MiB machine: no run of five pages is free.
    const count = 16 * MIB / PAGE_BYTES;
    const pagesMemory = new WebAssembly.Memory({ initial: 1, maximum: count + 1, shared: true });
    const pages = openPages({ identity: identity(), memory: pagesMemory, at: 0, first: 1, count });
    const memory = createAccountMemory({ limit: 64 * MIB,
        kinds: { cache: Infinity, control: Infinity } });
    const { keeper, reader } = await cacheOf({ account: memory, segmentBytes: 16 * MIB,
        disk: null, memory: pageArena(pagesMemory, pages) });
    const taken = [];
    for (let page = pages.take(); page !== null; page = pages.take())
    {
        taken.push(page.page);
    }
    taken.filter((_, i)=>i % 5 !== 0).forEach(page=>pages.give(page));
    for (let i = 0; i < 24; i++)
    {
        assert.ok(reader.hold(`h/${i}`, 28 * KIB), `h/${i}`);
    }
    const figures = keeper.figures();
    assert.ok(figures.segments > 1, 'segments the frames hold apart');
    assert.ok(figures.metadataBytes <= figures.segments * PAGE_BYTES,
        `${figures.metadataBytes} bytes of lists for ${figures.segments} segments`);
});
