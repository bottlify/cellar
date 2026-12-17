/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Frames backed by a source (`frames.source`): a file mapped as it lies, each
 * frame filled from it on its first access through the fault path that zeroes a
 * frame or reads one back. A frame its program may not write is clean - put out
 * with nothing written and filled again; one it may write is its own from its
 * first fill and goes to the page file like any.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { FRAME_BYTES, FRAME_OUT } from './frame-table.js';
import { closeTable, fileByte, fileSource, layoutOf, memoryFor, openSpace, keeperFile,
    spaceOf, whole } from './frames.fixture.js';
import { Fenced, LockHeld } from './identity.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';

const F = FRAME_BYTES;

/**
 * A space whose page file counts the frames written to it.
 *
 * @param {number} frames @param {number} ram
 */
const counting = async(frames, ram)=>{
    const writes = { count: 0 };
    const s = await spaceOf(frames, ram, { wrap: file=>({ ...file,
        evict: (name, view)=>{
            writes.count++;
            return file.evict(name, view);
        } }) });
    return { s, writes };
};

/**
 * Whether the bytes of frame `frame` read through the table are the file's.
 *
 * @param {Awaited<ReturnType<typeof spaceOf>>} s @param {number} frame
 */
const isFile = (s, frame)=>{
    for (let at = 0; at < F; at += 251)
    {
        if (s.read(frame * F + at) !== fileByte(frame, at))
        {
            return false;
        }
    }
    return s.read(frame * F + F - 1) === fileByte(frame, F - 1);
};

test('a source\'s frame is filled from it on its first access; clean, it goes with nothing'
    + ' written and comes back filled again', async()=>{
    const { s, writes } = await counting(8, 4);
    const { counts, source } = fileSource();
    assert.equal(s.space.source(2 * F, 3 * F, source), 'ok');
    assert.equal(s.space.figures().sourced, 3);
    assert.equal(s.taken(), 0, 'mapped with no page');
    assert.notEqual(s.table[3] & FRAME_OUT, 0, 'the first access faults');
    assert.equal(counts.fills, 0);
    assert.ok(isFile(s, 3), 'the bytes are the file\'s at the frame\'s offset');
    assert.equal(counts.fills, 1, 'one fill, of the frame touched');
    assert.equal(s.taken(), 1);
    assert.equal(s.space.figures().filled, 1);
    assert.equal(s.space.map(2 * F, 3 * F), 'ok', 'mapped already: map backs none of it');
    assert.equal(s.taken(), 1);
    assert.equal(s.space.evictNow(3 * F, F), 1);
    assert.equal(s.taken(), 0, 'its page given back');
    assert.ok(isFile(s, 3), 'filled again, the same bytes');
    assert.equal(counts.fills, 2);
    s.space.trim(4);
    s.space.trim(4);
    assert.equal(s.space.evictCold(4), 1, 'the clock puts it out as any frame');
    assert.equal(writes.count, 0, 'the page file never written for a clean frame');
    assert.equal(s.onDisk(), 0);
    const figures = s.space.figures();
    assert.deepEqual([figures.pagesOut, figures.pagesIn, figures.evictions], [0, 0, 0]);
});

test('a clean frame ages as any: used, it outlives cold frames that are written out; cold, it'
    + ' leaves first, with no write, and comes back the same', async()=>{
    const { s, writes } = await counting(32, 4);
    const { counts, source } = fileSource();
    assert.equal(s.space.map(0, 3 * F), 'ok');
    for (let frame = 0; frame < 3; frame++)
    {
        s.write(frame * F + 5, 60 + frame);
    }
    assert.equal(s.space.source(4 * F, F, source), 'ok');
    assert.ok(isFile(s, 4));
    assert.equal(s.space.figures().takeableNow, 0, 'clean is not offered');
    // Rounds of pressure, the clean frame used between them, as code that runs.
    for (let round = 0; round < 6; round++)
    {
        s.space.trim(4);
        assert.equal(s.read(4 * F + 9), fileByte(4, 9));
        assert.equal(s.space.map((8 + round) * F, F), 'ok');
    }
    assert.equal(counts.fills, 1, 'the used clean frame never let go of');
    assert.equal(s.space.figures().discarded, 0);
    assert.ok(writes.count >= 6, `${writes.count} cold frames written out, one a round`);
    // Now cold, the others used: the clean frame is the one the clock takes, unwritten.
    s.space.trim(4);
    const resident = [];
    for (let frame = 0; frame < 32; frame++)
    {
        if (frame !== 4 && (s.table[frame] & FRAME_OUT) === 0 && s.space.fault(frame) !== 'real')
        {
            resident.push(frame);
        }
    }
    assert.equal(resident.length, 3, `${resident} resident beside it`);
    const written = writes.count;
    assert.equal(s.space.map(20 * F, F), 'ok');
    assert.equal(writes.count, written, 'nothing written for it');
    assert.equal(s.space.figures().discarded, 1, 'the clean frame let go of');
    assert.notEqual(s.table[4] & FRAME_OUT, 0);
    assert.ok(isFile(s, 4), 'filled again, the same bytes');
    assert.equal(counts.fills, 2);
    for (let frame = 0; frame < 3; frame++)
    {
        assert.equal(s.read(frame * F + 5), 60 + frame, 'each written out read back whole');
    }
});

test('a frame its program may write goes to the page file and comes back from it with the'
    + ' program\'s writes, never from the source again', async()=>{
    const { s, writes } = await counting(16, 4);
    const { source } = fileSource(frame=>frame === 3);
    /** Fills of frame 3, the one its program may write. */
    let fills = 0;
    assert.equal(s.space.source(2 * F, 2 * F, { ...source, fill: (frame, bytes)=>{
        fills += frame === 3 ? 1 : 0;
        return source.fill(frame, bytes);
    } }), 'ok');
    assert.equal(s.read(3 * F + 9), fileByte(3, 9), 'filled from the source first');
    assert.equal(s.space.figures().takeableNow, 0, 'dirty from its first fill: not clean');
    s.write(3 * F + 9, 200);
    assert.equal(s.space.evictNow(3 * F, F), 1);
    s.space.settle();
    assert.equal(writes.count, 1, 'written out');
    assert.equal(s.onDisk(), 1);
    assert.equal(s.read(3 * F + 9), 200, 'read back with the program\'s write');
    assert.equal(s.read(3 * F + 10), fileByte(3, 10));
    assert.equal(fills, 1, 'not filled from the source again');
    assert.equal(s.space.figures().pagesIn, 1);
    // Under pressure the same: the RAM taken by four frames more, frame 2 dropped
    // clean, frame 3 written out.
    assert.equal(s.read(2 * F), fileByte(2, 0));
    assert.equal(s.space.map(8 * F, 4 * F), 'ok');
    assert.equal(writes.count, 2, 'frame 3 written again, frame 2 not');
    assert.equal(s.read(3 * F + 9), 200);
    assert.equal(s.read(2 * F + 9), fileByte(2, 9));
    assert.equal(fills, 1, 'frame 3 never filled from the source again');
    assert.equal(s.space.figures().pagesIn, 2);
});

test('discard, offer and unmap of a source\'s frames: what went is the source\'s again', async()=>{
    const { s, writes } = await counting(16, 4);
    const { counts, source } = fileSource(frame=>frame === 3);
    assert.equal(s.space.source(2 * F, 2 * F, source), 'ok');
    assert.equal(s.space.source(2 * F, F, source), 'ok', 'backed already: given again');
    assert.equal(s.space.figures().sourced, 2, 'and not mapped twice');
    assert.equal(s.space.map(6 * F, F), 'ok');
    assert.equal(s.space.source(6 * F, F, source), 'failed', 'mapped otherwise: refused');
    assert.equal(s.space.source(5 * F, 2 * F, source), 'failed', 'part of it mapped: refused');
    assert.equal(s.space.figures().refused, 2);
    // Discard: a clean frame's contents are made again; a written one's go with it.
    assert.ok(isFile(s, 2));
    s.write(3 * F, 1);
    assert.equal(s.space.discard(2 * F, 2 * F), 2);
    assert.equal(writes.count, 0);
    assert.ok(isFile(s, 2));
    assert.equal(s.read(3 * F), fileByte(3, 0), 'the written frame the source\'s again');
    // Offer: a clean frame taken loses nothing; a written one's writes are lost.
    s.write(3 * F, 1);
    assert.equal(s.space.offer(2 * F, 2 * F), 2);
    assert.equal(s.space.map(8 * F, 3 * F), 'ok', 'the RAM full: both offered taken');
    assert.equal(writes.count, 0, 'nothing written');
    assert.equal(s.space.reclaim(2 * F, F), true, 'clean: made again, nothing lost');
    assert.equal(s.space.reclaim(3 * F, F), false, 'written: lost');
    assert.ok(isFile(s, 2));
    assert.equal(s.read(3 * F), fileByte(3, 0), 'what went reads the source\'s bytes');
    // Unmap forgets the source: mapped again, the frames are zeroed.
    const fills = counts.fills;
    assert.equal(s.space.unmap(2 * F, 2 * F), true);
    assert.equal(s.space.map(2 * F, 2 * F), 'ok');
    assert.equal(s.read(2 * F + 1), 0);
    assert.equal(counts.fills, fills);
    assert.equal(s.space.figures().takeableNow, 0, 'plain frames now');
});

test('a clean frame its program makes its own keeps its writes: written out, read back, never'
    + ' filled again', async()=>{
    const { s, writes } = await counting(16, 4);
    const { counts, source } = fileSource();
    assert.equal(s.space.source(2 * F, 2 * F, source), 'ok');
    assert.ok(isFile(s, 3), 'filled clean');
    // The program made its image's page writable and writes it (VirtualProtect, a write).
    assert.equal(s.space.own(2 * F, 2 * F), 2, 'the filled one and the one not filled yet');
    assert.equal(s.space.own(2 * F, 2 * F), 0, 'its own already');
    s.write(3 * F + 9, 200);
    assert.equal(s.space.evictNow(3 * F, F), 1);
    s.space.settle();
    assert.equal(writes.count, 1, 'written out, not let go of');
    assert.equal(s.read(3 * F + 9), 200, 'read back with the program\'s write');
    assert.equal(s.read(3 * F + 10), fileByte(3, 10));
    assert.equal(counts.fills, 1, 'never filled from the source again');
    // The one not filled yet: filled as its own, though its source says it may not be written.
    assert.equal(s.read(2 * F + 4), fileByte(2, 4));
    assert.equal(counts.fills, 2);
    s.write(2 * F + 4, 7);
    assert.equal(s.space.evictNow(2 * F, F), 1);
    s.space.settle();
    assert.equal(writes.count, 2);
    assert.equal(s.read(2 * F + 4), 7);
    assert.equal(counts.fills, 2);
    assert.equal(s.space.figures().owned, 2);
    // Its contents let go of: filled again, and its own again.
    assert.equal(s.space.discard(3 * F, F), 1);
    assert.equal(s.read(3 * F + 9), fileByte(3, 9), 'the source\'s again');
    s.write(3 * F + 9, 201);
    assert.equal(s.space.evictNow(3 * F, F), 1);
    s.space.settle();
    assert.equal(writes.count, 3, 'written out: still its own');
    assert.equal(s.read(3 * F + 9), 201);
    // Frames no source's, or of none mapped: left as they are.
    assert.equal(s.space.map(8 * F, F), 'ok');
    assert.equal(s.space.own(8 * F, 4 * F), 0);
});

/**
 * The frames' lock word of a space of `frames` frames over `ram` pages, laid out by the
 * fixture: the head's second word.
 *
 * @param {WebAssembly.Memory} memory @param {number} frames @param {number} ram
 */
const lockOf = (memory, frames, ram)=>({ words: new Int32Array(memory.buffer),
    index: layoutOf(frames, ram).stateAt / 4 + 1 });

test('own with nothing to do takes no lock: a range owned already, of no source, or unmapped'
    + ' answers 0 while another thread holds the frames\' lock; one with a frame to make its own'
    + ' takes it', async()=>{
    const s = await spaceOf(16, 4);
    const { source } = fileSource();
    assert.equal(s.space.source(2 * F, 2 * F, source), 'ok');
    assert.equal(s.space.map(8 * F, F), 'ok');
    assert.equal(s.space.own(2 * F, F), 1);
    // A live thread inside the lock, for longer than a call waits (the bound).
    const x = openSpace(s.memory, 16, 4, keeperFile(s.keeper));
    const { words, index } = lockOf(s.memory, 16, 4);
    Atomics.store(words, index, x.identity.id);
    const started = performance.now();
    assert.equal(s.space.own(2 * F, F), 0, 'its own already');
    assert.equal(s.space.own(8 * F, F), 0, 'no source\'s');
    assert.equal(s.space.own(10 * F, 6 * F), 0, 'not mapped');
    assert.equal(s.space.own(2 * F + 5, 3), 0, 'a few bytes of a frame owned');
    assert.ok(performance.now() - started < 500, 'none waited for the lock');
    assert.throws(()=>s.space.own(2 * F, 2 * F), LockHeld, 'frame 3 is to be made its own');
    Atomics.store(words, index, 0);
    assert.equal(s.space.own(2 * F, 2 * F), 1);
    assert.equal(s.space.figures().owned, 2);
});

test('sourceOf: the source an address\'s frame is backed by, with its range, from the frames\''
    + ' own records; null where none backs it', async()=>{
    const s = await spaceOf(16, 4);
    const one = fileSource().source;
    const two = fileSource().source;
    assert.equal(s.space.sourceOf(2 * F), null, 'not mapped');
    assert.equal(s.space.source(2 * F, 3 * F, one), 'ok');
    assert.equal(s.space.source(8 * F, F, two), 'ok');
    assert.equal(s.space.map(10 * F, F), 'ok');
    assert.deepEqual(s.space.sourceOf(3 * F + 7), { source: one, from: 2 * F, length: 3 * F });
    assert.deepEqual(s.space.sourceOf(5 * F - 1), { source: one, from: 2 * F, length: 3 * F });
    assert.equal(s.space.sourceOf(5 * F), null, 'past it');
    assert.equal(s.space.sourceOf(8 * F)?.source, two);
    assert.equal(s.space.sourceOf(10 * F), null, 'mapped, no source\'s');
    // Owned, a frame is still its source's: filled from it until it is unmapped.
    assert.equal(s.space.own(3 * F, F), 1);
    assert.equal(s.space.sourceOf(3 * F)?.source, one);
    // Another opening unmaps the range and maps it plain: its records say no source.
    const x = openSpace(s.memory, 16, 4, keeperFile(s.keeper));
    assert.equal(x.space.sourceOf(3 * F), null, 'an opening given no source knows none');
    assert.equal(x.space.unmap(2 * F, 3 * F), true);
    s.space.settle();
    assert.equal(x.space.map(2 * F, 3 * F), 'ok');
    assert.equal(s.space.sourceOf(3 * F), null, 'the frame is no source\'s now');
    assert.throws(()=>s.space.sourceOf(16 * F), RangeError);
    assert.throws(()=>s.space.sourceOf(-1), RangeError);
});

test('own racing another thread: a frame owned, unmapped or the caller said gone between the'
    + ' look and the lock is looked at again under it', async()=>{
    for (const meanwhile of ['owned', 'unmapped', 'gone'])
    {
        const s = await spaceOf(16, 4);
        const { source } = fileSource();
        assert.equal(s.space.source(2 * F, 2 * F, source), 'ok');
        /** @type {() => void} */
        let race = ()=>{};
        // The race made exact: the lock met held by a thread said gone, its repair runs
        // inside the take - after the look - and calls the account's gone, where the
        // other thread acts.
        const o = openSpace(s.memory, 16, 4, keeperFile(s.keeper),
            { before: { at: 'pages.gone', run: ()=>race() } });
        assert.equal(o.space.source(2 * F, 2 * F, source), 'ok');
        const y = openSpace(s.memory, 16, 4, keeperFile(s.keeper));
        const { words, index } = lockOf(s.memory, 16, 4);
        Atomics.store(words, index, y.identity.id);
        s.identities.fence(y.identity.id);
        race = ()=>{
            race = ()=>{};
            if (meanwhile === 'owned')
            {
                assert.equal(s.space.own(2 * F, F), 1);
            }
            else if (meanwhile === 'unmapped')
            {
                assert.equal(s.space.unmap(2 * F, F), true);
            }
            else
            {
                s.identities.fence(o.identity.id);
            }
        };
        if (meanwhile === 'gone')
        {
            assert.throws(()=>o.space.own(2 * F, F), Fenced);
            s.identities.gone(o.identity.id);
            assert.equal(s.space.own(2 * F, F), 1, 'left as it was: still clean');
        }
        else
        {
            assert.equal(o.space.own(2 * F, F), 0, `${meanwhile}: nothing left to make its own`);
            assert.equal(s.space.figures().owned, meanwhile === 'owned' ? 1 : 0);
        }
        s.space.settle();
        whole(s, meanwhile);
    }
});

test('a frame made its own while it is filled, or before a fill that failed, is filled as its'
    + ' own', async()=>{
    const { s, writes } = await counting(16, 4);
    const { source } = fileSource();
    let failing = true;
    assert.equal(s.space.source(2 * F, F, { ...source, fill: (frame, bytes)=>{
        if (failing)
        {
            failing = false;
            assert.equal(s.space.own(frame * F, F), 1, 'being filled: made its own');
            throw new Error('the file could not be read');
        }
        return source.fill(frame, bytes);
    } }), 'ok');
    assert.equal(s.space.fault(2), 'failed');
    // Filled again: still its own, made so before.
    assert.equal(s.read(2 * F + 1), fileByte(2, 1));
    s.write(2 * F + 1, 9);
    assert.equal(s.space.evictNow(2 * F, F), 1);
    s.space.settle();
    assert.equal(writes.count, 1);
    assert.equal(s.read(2 * F + 1), 9);
    // Made its own inside a fill that goes on: the fill comes out its own.
    assert.equal(s.space.source(4 * F, F, { ...source, fill: (frame, bytes)=>{
        assert.equal(s.space.own(frame * F, F), 1);
        return source.fill(frame, bytes);
    } }), 'ok');
    assert.equal(s.read(4 * F), fileByte(4, 0));
    s.write(4 * F, 3);
    assert.equal(s.space.evictNow(4 * F, F), 1);
    s.space.settle();
    assert.equal(writes.count, 2, 'written out');
    assert.equal(s.read(4 * F), 3);
});

test('a fill whose bytes are not there yet answers later: the frame unfilled, its page given'
    + ' back, nothing lost; the next access fills it', async()=>{
    const { s, writes } = await counting(8, 4);
    const { counts, source } = fileSource();
    let there = false;
    assert.equal(s.space.source(2 * F, 2 * F, { ...source,
        fill: (frame, bytes)=>(there ? source.fill(frame, bytes) : 'later') }), 'ok');
    assert.equal(s.space.own(3 * F, F), 1);
    assert.equal(s.space.fault(2), 'later');
    assert.equal(s.space.pin(2 * F, 2 * F), 'later', 'a range with a frame to come: none pinned');
    const figures = s.space.figures();
    assert.deepEqual([figures.fillLater, figures.fillFailed, figures.filled, figures.pinned],
        [3, 0, 0, 0]);
    assert.equal(s.taken(), 0, 'its pages given back');
    assert.notEqual(s.table[2] & FRAME_OUT, 0, 'still unfilled');
    there = true;
    assert.equal(s.space.fault(2), 'ok');
    assert.ok(isFile(s, 2));
    assert.equal(counts.fills, 1);
    // One frame failing and one to come: the range failed, whichever comes first.
    assert.equal(s.space.source(5 * F, 2 * F, { ...source,
        fill: frame=>(frame === 5 ? false : 'later') }), 'ok');
    assert.equal(s.space.pin(5 * F, 2 * F), 'failed');
    // A frame made its own before its fill came later is filled as its own all the same.
    assert.equal(s.read(3 * F + 2), fileByte(3, 2));
    s.write(3 * F + 2, 11);
    assert.equal(s.space.evictNow(3 * F, F), 1);
    s.space.settle();
    assert.equal(writes.count, 1, 'written out: its own');
    assert.equal(s.read(3 * F + 2), 11);
});

test('a range with a frame to come and a frame that fails answers failed, whatever lies between'
    + ' them: pin, view and pageIn alike', async()=>{
    const s = await spaceOf(16, 8);
    const { source } = fileSource();
    // [later, resident, failed] and [failed, resident, later].
    for (const [first, later, failing] of [[2, 2, 4], [6, 8, 6]])
    {
        assert.equal(s.space.source(first * F, 3 * F, { ...source, fill: (frame, bytes)=>{
            if (frame === later)
            {
                return 'later';
            }
            return frame === failing ? false : source.fill(frame, bytes);
        } }), 'ok');
        assert.equal(s.read((first + 1) * F), fileByte(first + 1, 0), 'the middle one resident');
        assert.equal(s.space.pin(first * F, 3 * F), 'failed', `pin from ${first}`);
        assert.equal(s.space.pageIn(first * F, 3 * F), 'failed', `pageIn from ${first}`);
        assert.equal(s.space.view(first * F, 3 * F), 'failed', `view from ${first}`);
        assert.equal(s.space.pin(later * F, F), 'later', 'the frame to come alone: later');
    }
    assert.equal(s.space.figures().pinned, 0, 'none pinned');
});

test('a fill that fails, and a frame touched where no source was given, fail and are counted',
    async()=>{
        const s = await spaceOf(8, 4);
        const { source } = fileSource();
        assert.equal(s.space.source(2 * F, F, { ...source, fill: ()=>false }), 'ok');
        assert.equal(s.space.fault(2), 'failed');
        assert.equal(s.space.figures().fillFailed, 1);
        assert.equal(s.taken(), 0, 'its page given back');
        assert.equal(s.space.source(2 * F, F, { ...source, fill: ()=>{
            throw new Error('the file is gone');
        } }), 'ok');
        assert.equal(s.space.fault(2), 'failed');
        assert.equal(s.space.figures().fillFailed, 2);
        // Another opening, given no source here.
        const other = openSpace(s.memory, 8, 4, keeperFile(s.keeper));
        assert.equal(other.space.fault(2), 'failed');
        assert.equal(s.space.figures().fillFailed, 3);
        assert.equal(other.space.source(2 * F, F, source), 'ok', 'given it: an opening of its');
        assert.equal(other.space.fault(2), 'ok');
        assert.equal(s.read(2 * F + 7), fileByte(2, 7), 'filled by the other\'s source');
        assert.equal(s.space.figures().resident, 1);
    });

/*
 * A PE image's base relocations: 4-byte fixups in 4 KiB page blocks, several a
 * frame, one straddling the edge of two frames (0xFFFE). Each frame's fill writes
 * its own bytes of each fixup, reading the value from the file across the edge.
 */
const FIXUPS = [0x10, 0x1004, 0x2ffe, 0xfff8, 0xfffe, 0x10020, 0x11ffe, 0x1fff0];
const DELTA = 0x12345678;
const IMAGE_FRAME = 2;

/** The file's byte `at` of the image: its frames lie from the image's first. @param {number} at */
const imageFileByte = at=>fileByte(IMAGE_FRAME + Math.floor(at / F), at % F);

/** The image as it is once relocated, worked out whole: what every fill must make. */
const relocated = ()=>{
    const image = new Uint8Array(2 * F);
    for (let at = 0; at < image.length; at++)
    {
        image[at] = imageFileByte(at);
    }
    const view = new DataView(image.buffer);
    for (const at of FIXUPS)
    {
        view.setUint32(at, (view.getUint32(at, true) + DELTA) >>> 0, true);
    }
    return image;
};

/**
 * The host's fill: the file's bytes, then the fixups - each one's bytes that lie in
 * the frame, or (`straddling` false, the mutant) only the fixups wholly in it.
 *
 * @param {boolean} straddling @returns {import('./frames.js').FrameSource}
 */
const relocating = straddling=>({
    fill: (frame, bytes)=>{
        const from = (frame - IMAGE_FRAME) * F;
        for (let at = 0; at < F; at++)
        {
            bytes[at] = imageFileByte(from + at);
        }
        for (const at of FIXUPS)
        {
            let value = 0;
            for (let k = 3; k >= 0; k--)
            {
                value = value * 256 + imageFileByte(at + k);
            }
            value = (value + DELTA) >>> 0;
            if (!straddling && (at < from || at + 4 > from + F))
            {
                continue;
            }
            for (let k = 0; k < 4; k++)
            {
                if (at + k >= from && at + k < from + F)
                {
                    bytes[at + k - from] = (value >>> (8 * k)) & 255;
                }
            }
        }
        return true;
    },
    writable: ()=>false,
});

/**
 * Whether the image's frames read the relocated image now: through a view, every
 * byte, and the fixups through the table.
 *
 * @param {Awaited<ReturnType<typeof spaceOf>>} s @param {Uint8Array} image
 */
const imageRight = (s, image)=>{
    const pieces = s.space.view(IMAGE_FRAME * F, 2 * F);
    assert.ok(Array.isArray(pieces));
    const seen = new Uint8Array(2 * F);
    let at = 0;
    for (const piece of pieces)
    {
        seen.set(piece, at);
        at += piece.length;
    }
    s.space.release(IMAGE_FRAME * F, 2 * F);
    return Buffer.compare(seen, image) === 0
        && FIXUPS.every(one=>[0, 1, 2, 3].every(k=>s.read(IMAGE_FRAME * F + one + k)
            === image[one + k]));
};

/**
 * The image's frames filled in `order`, then right, and right again after each was
 * put out and filled alone: whether every check held.
 *
 * @param {boolean} straddling @param {number[]} order
 */
const fillsRight = async(straddling, order)=>{
    const s = await spaceOf(8, 4);
    const image = relocated();
    assert.equal(s.space.source(IMAGE_FRAME * F, 2 * F, relocating(straddling)), 'ok');
    for (const frame of order)
    {
        s.read((IMAGE_FRAME + frame) * F);
    }
    let right = imageRight(s, image);
    for (const frame of order)
    {
        assert.equal(s.space.evictNow((IMAGE_FRAME + frame) * F, F), 1);
        assert.equal(s.taken(), 1, 'one frame put out, the other kept');
        s.read((IMAGE_FRAME + frame) * F + 0xfffe);
        right &&= imageRight(s, image);
    }
    assert.equal(s.space.figures().filled, 4);
    return right;
};

test('a fixup that straddles two frames is whole after fills in either order and after'
    + ' either frame is put out and filled again', async()=>{
    assert.ok(await fillsRight(true, [0, 1]), 'the first frame filled first');
    assert.ok(await fillsRight(true, [1, 0]), 'the second frame filled first');
    // The check is not hollow: a fill that leaves out its part of the straddling fixup
    // fails it, whichever frame is filled first.
    assert.equal(await fillsRight(false, [0, 1]), false);
    assert.equal(await fillsRight(false, [1, 0]), false);
});

test('a fault that fills from a source makes no more than one that reads a frame back',
    async()=>{
        const memory = memoryFor(8, 4);
        // A page file and a source that make nothing: what is measured is the frames'.
        const opened = openSpace(memory, 8, 4, { evict: ()=>true, restore: ()=>true,
            drop: ()=>undefined });
        closeTable(opened.table);
        const { space } = opened;
        assert.equal(space.source(0, F, { fill: ()=>true, writable: ()=>false }), 'ok');
        assert.equal(space.map(F, F), 'ok');
        const empty = ()=>undefined;
        // Each: the frame put out (no write; written to the page file), then faulted in.
        const filled = await bytesPerCall(()=>{
            space.evictNow(0, F);
            if (space.fault(0) !== 'ok')
            {
                throw new Error('not filled');
            }
            return undefined;
        }, { calls: 4000, empty });
        const where = allocatedWhere();
        const restored = await bytesPerCall(()=>{
            space.evictNow(F, F);
            space.settle();
            if (space.fault(1) !== 'ok')
            {
                throw new Error('not read back');
            }
            return undefined;
        }, { calls: 4000, empty });
        assert.ok(space.figures().filled >= 4000 && space.figures().pagesIn >= 4000);
        assert.ok(filled <= restored + 16, `${filled.toFixed(1)} bytes a fill (${where}),`
            + ` ${restored.toFixed(1)} a read back: ${allocatedWhere()}`);
    });

test('registering a source keeps the private copy on disk until discard', async()=>{
    const s = await spaceOf(8, 2);
    assert.equal(s.space.source(0, F, fileSource(()=>true).source), 'ok');
    s.write(0, 77);
    assert.equal(s.space.evictNow(0, F), 1);
    assert.equal(s.space.figures().onDisk, 1);
    assert.equal(s.space.source(0, F, fileSource().source), 'ok');
    assert.equal(s.read(0), 77);
    s.space.discard(0, F);
    assert.equal(s.read(0), fileByte(0, 0));
    s.keeper.close();
});
