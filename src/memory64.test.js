/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Hot RAM past 4 GiB: a memory64 made by its sizes alone, and the pages, the
 * frames (8-byte entries) and a keeper's page file over pages that lie past 4
 * GiB - reserved to 8 GiB, a few pages touched, the resident memory measured.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { FRAME_BYTES, mapFrame, placeOf } from './frame-table.js';
import { keeperFile, readByte, writeByte } from './frames.fixture.js';
import { framesBytes, openFrames } from './frames.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { openKeeper } from './keeper.js';
import { memoryDisk } from './disk.fixture.js';
import { MEMORY32_MOST, MEMORY64_MOST, growMemory, memoryKind, newBuffer, newMemory }
    from './memory64.js';
import { openPages, pageArena, pagesAccountBytes } from './pages.js';
import { createReader } from './reader.js';
import { openQuiet, quietBytes } from './quiet.js';
import { reaches, viewReaching, zero } from './bytes.js';
import { createMemory } from './memory.js';

const F = FRAME_BYTES;
const G4 = 2 ** 32;

/** This process's resident memory, in bytes: the engine's own count, on every platform. */
const rss = ()=>process.memoryUsage.rss();

test('a memory\'s kind follows its most: a memory64 past 4 GiB, a memory32 up to it; past'
    + ' 16 GiB refused, the limit named', ()=>{
    assert.throws(()=>newMemory({ bytes: F, most: MEMORY64_MOST + F }),
        new RegExp(`past the ${MEMORY64_MOST}`));
    assert.throws(()=>newMemory({ bytes: 100, most: F }), /whole 64 KiB pages/);
    const small = newMemory({ bytes: F, most: MEMORY32_MOST });
    assert.equal(small.kind, 'i32');
    assert.equal(memoryKind(small.memory), 'i32');
    growMemory(small.memory, 1);
    assert.equal(small.memory.buffer.byteLength, 2 * F);
    const large = newMemory({ bytes: F, most: MEMORY32_MOST + F });
    assert.equal(large.kind, 'i64');
    assert.equal(memoryKind(large.memory), 'i64');
    growMemory(large.memory, 1);
    assert.equal(large.memory.buffer.byteLength, 2 * F, 'grown by a BigInt, as its kind takes');
    assert.equal(reaches(large.memory, 3 * F), false, 'its length asked again, a BigInt grow');
});

test('a run\'s memory of 8 GiB hot and 8 GiB limit: a memory64, its pages placed past 4 GiB',
    async()=>{
        const run = await createMemory({ memory: { hot: 8 * 2 ** 30, limit: 8 * 2 ** 30 },
            threads: 4 });
        assert.deepEqual([run.address, run.entryBytes, run.hot, run.limit],
            ['i64', 8, 8 * 2 ** 30, 8 * 2 ** 30]);
        const high = run.pages.takeAt(run.pages.first + run.pages.count - 1, 1);
        assert.ok(high !== null && high.page * F > G4, 'a page past 4 GiB');
        run.pages.give(high.page);
        run.close();
    });

test('pages, frames of 8-byte entries and a keeper\'s page file over pages past 4 GiB of a'
    + ' memory64 a few pages past 4 GiB: views, Atomics, zero and viewReaching up there, the'
    + ' resident memory a few pages\'', async t=>{
    const before = rss();
    // 8 GiB at most, as a run's memory of 8 GiB hot is: its pages from just past 4 GiB.
    const { memory } = newMemory({ bytes: 2 * F, most: 2 * G4 });
    // The account, the identities, quiet and the frames' head in the first page; the
    // null frame the second; the RAM 32 pages from two pages past 4 GiB.
    const FRAMES = 64;
    const RAM = 32;
    const first = G4 / F + 2;
    const identitiesAt = Math.ceil(pagesAccountBytes(RAM) / 64) * 64;
    const quietAt = identitiesAt + Math.ceil(identitiesBytes(4) / 64) * 64;
    const tableAt = quietAt + Math.ceil(quietBytes(4) / 64) * 64;
    const headAt = tableAt + FRAMES * 8;
    assert.ok(headAt + framesBytes(FRAMES, RAM) <= F);
    const identity = openIdentities({ memory, at: identitiesAt, count: 4, boundMs: 5 }).join();
    const pages = openPages({ memory, at: 0, first, count: RAM, identity });
    const quiet = openQuiet({ memory, at: quietAt, slots: 4, identity });
    const table = new BigInt64Array(memory.buffer, tableAt, FRAMES);
    for (let frame = 0; frame < FRAMES; frame++)
    {
        mapFrame(table, F, frame, -1);
    }
    assert.throws(()=>openFrames({ memory, table: new Uint32Array(memory.buffer, tableAt, FRAMES),
        at: headAt, nullFrame: F, pages, quiet }), /4-byte entries over pages reaching/);
    const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 16,
        disk: memoryDisk() });
    await keeper.ready();
    const space = openFrames({ memory, table, at: headAt, nullFrame: F, pages, quiet,
        pageFile: keeperFile(keeper) });
    assert.equal(space.entryBytes, 8);
    // Every frame of the space written through the table: 64 frames over 32 pages,
    // half of them out at any time, each read back whole.
    for (let frame = 0; frame < FRAMES; frame++)
    {
        assert.equal(space.map(frame * F, F), 'ok');
        writeByte(memory, table, space, frame * F + frame, frame + 1);
        writeByte(memory, table, space, frame * F + F - 1, 255 - frame);
    }
    assert.ok(space.figures().pagesOut >= FRAMES - RAM, `${space.figures().pagesOut} out`);
    for (let frame = 0; frame < FRAMES; frame++)
    {
        assert.equal(readByte(memory, table, space, frame * F + frame), frame + 1);
        assert.equal(readByte(memory, table, space, frame * F + F - 1), 255 - frame);
    }
    const place = placeOf(table, (FRAMES - 1) * F);
    assert.ok(place > G4, `a frame's place ${place}, past 4 GiB`);
    // A view of two frames, pinned up there; Atomics on its words.
    const pieces = space.view(10 * F - 8, 16);
    assert.ok(Array.isArray(pieces));
    assert.ok(pieces.every(piece=>piece.byteOffset > G4));
    const words = new Int32Array(memory.buffer, pieces[0].byteOffset, 2);
    Atomics.store(words, 0, 7);
    assert.equal(Atomics.add(words, 0, 1), 7);
    assert.equal(space.release(10 * F - 8, 16), true);
    // zero and viewReaching past 4 GiB, over a frame pinned there.
    const held = space.view(3 * F, F);
    assert.ok(Array.isArray(held));
    const at = held[0].byteOffset + 3;
    zero(memory.buffer, at, 1000);
    const bytes = viewReaching(new Uint8Array(0), memory, at + 1000);
    assert.ok(bytes.subarray(at, at + 1000).every(byte=>byte === 0));
    assert.equal(space.release(3 * F, F), true);
    assert.equal(space.unmap(0, FRAMES * F), true);
    space.settle();
    // Its state page kept until the space ends.
    assert.equal(pages.free(), RAM - space.figures().statePages);
    const grown = rss() - before;
    assert.ok(memory.buffer.byteLength > G4, 'the memory reaches past 4 GiB');
    t.diagnostic(`${(grown / 2 ** 20).toFixed(0)} MiB resident more for a memory of`
        + ` ${(memory.buffer.byteLength / 2 ** 30).toFixed(2)} GiB reserved to 8`);
    assert.ok(grown < 256 * 2 ** 20, `${(grown / 2 ** 20).toFixed(0)} MiB resident more, for a`
        + ` memory of ${(memory.buffer.byteLength / 2 ** 30).toFixed(1)} GiB`);
    keeper.close();
});

test('a keeper whose segments lie past 4 GiB of a memory64 keeps each body where it put it:'
    + ' read there, dropped and its room given back, placed again', async()=>{
    // The keeper's pages from just past 4 GiB: every body's place is past it.
    const { memory } = newMemory({ bytes: 2 * F, most: 2 * G4 });
    const identity = openIdentities({ memory, at: Math.ceil(pagesAccountBytes(64) / 64) * 64,
        count: 4, boundMs: 5 }).join();
    const pages = openPages({ memory, at: 0, first: G4 / F + 2, count: 64, identity });
    const keeper = await openKeeper({ budget: 2 << 20, segmentBytes: 1 << 16, disk: null,
        memory: pageArena(memory, pages) });
    const reader = createReader({ shared: keeper.shared, keeper: { ownThread: true,
        reserve: keeper.reserve, raise: name=>keeper.raise(name),
        raiseLater: name=>{
            keeper.raise(name);
        },
        drop: name=>{
            keeper.drop(name);
        } } });
    const body = (/** @type {number} */ seed)=>Uint8Array.from({ length: 3000 }, (_, i)=>(i + seed) & 255);
    for (let round = 0; round < 3; round++)
    {
        for (let k = 0; k < 8; k++)
        {
            assert.equal(reader.put(`b/${k}`, body(k + round)), true);
        }
        for (let k = 0; k < 8; k++)
        {
            assert.deepEqual(reader.with(`b/${k}`, (/** @type {Uint8Array} */ view)=>{
                assert.ok(view.byteOffset > G4, `body ${k} at ${view.byteOffset}, past 4 GiB`);
                return view.slice();
            }), body(k + round), `body ${k} read where it was put`);
            reader.drop(`b/${k}`);
        }
        keeper.sweep();
    }
    assert.equal(keeper.under('b/').bodies, 0, 'every body dropped, its room given back');
    keeper.close();
});

test('a buffer the engine refuses is Cellar\'s RangeError, naming what was asked, the engine\'s'
    + ' own its cause', ()=>{
    for (const shared of [true, false])
    {
        const kind = shared ? 'SharedArrayBuffer' : 'ArrayBuffer';
        assert.throws(()=>newBuffer(2 ** 52, shared), (/** @type {any} */ e)=>e instanceof RangeError
            && e.message.startsWith(`memory: this engine made no ${kind} of ${2 ** 52} bytes:`)
            && e.cause instanceof RangeError && e.message.endsWith(e.cause.message));
    }
    assert.equal(newBuffer(8).byteLength, 8);
});
