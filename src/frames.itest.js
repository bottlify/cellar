/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The frames' gate: two threads over one space in one memory, the page file
 * a keeper on the main thread reached over channels, seeded programs of every
 * call checked against a plain model (`frames.worker.fixture.js`); then what
 * the memory says checked against itself - no page held twice, the pages'
 * account, the keeper's names and the table telling the same, nothing left.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { Worker } from 'node:worker_threads';
import { createChannel } from './channel.js';
import { FRAME_BYTES, frameAt, frameBits, isUnmapped, placeOf } from './frame-table.js';
import { NULL_FRAME, closeTable, fileByte, fileSource, keeperFile, memoryFor, openSpace,
    readByte } from './frames.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { openKeeper } from './keeper.js';
import { answerKeeper, serveKeeperChannel } from './remote.js';

const F = FRAME_BYTES;
const fixture = new URL('./frames.worker.fixture.js', import.meta.url);

/**
 * A space of `frames` over `ram` pages, its keeper here, served to `threads`
 * threads over a channel each.
 *
 * @param {number} frames @param {number} ram @param {number} threads
 */
const served = async(frames, ram, threads)=>{
    const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 16,
        disk: memoryDisk() });
    await keeper.ready();
    const memory = memoryFor(frames, ram);
    const here = openSpace(memory, frames, ram, keeperFile(keeper));
    closeTable(here.table);
    const channels = Array.from({ length: threads }, ()=>createChannel({ slots: 4,
        slotBytes: 256 }));
    const servers = channels.map(channel=>serveKeeperChannel(channel,
        answerKeeper({ keeper, pages: memory })));
    /** @param {Record<string, unknown>} data @returns {Promise<any>} */
    const run = (data, at = 0)=>new Promise((resolve, reject)=>{
        const worker = new Worker(fixture, { workerData: { memory, frames, ram,
            channel: channels[at], ...data } });
        worker.once('message', message=>{
            worker.terminate().then(()=>resolve(message), reject);
        });
        worker.once('error', reject);
    });
    const close = async()=>{
        for (const server of servers)
        {
            server.close();
            await server.ended;
        }
        keeper.close();
    };
    return { keeper, memory, ...here, run, close };
};

/** Accesses whose frame was evicted while they held its delta, over every seed. */
let evictedWhileHeld = 0;

for (const seed of [1, 2, 3, 4, 5, 6])
{
    test(`seed ${seed}: two threads map, source, write, read, view, pin, trim, evict and restore`
        + ' one space; every read is what was written or filled, and nothing is left', async()=>{
        const frames = 24;
        const ram = 10;
        const s = await served(frames, ram, 2);
        try
        {
            const a = Array.from({ length: 8 }, (_, k)=>k);
            const b = Array.from({ length: 8 }, (_, k)=>12 + k);
            const barrier = new SharedArrayBuffer(4);
            const sourced = new SharedArrayBuffer(frames * 4);
            const results = await Promise.all([
                s.run({ own: a, other: b, seed: seed * 7919, ops: 1500, barrier, sourced }, 0),
                s.run({ own: b, other: a, seed: seed * 104729, ops: 1500, barrier, sourced }, 1),
            ]);
            for (const { wrong } of results)
            {
                assert.deepEqual(wrong, []);
            }
            const figures = s.space.figures();
            assert.ok(figures.pagesOut > 0 && figures.pagesIn > 0 && figures.touched > 0,
                `frames went out and came back: ${JSON.stringify(figures)}`);
            assert.ok(results.every(({ counts })=>counts.views > 0 && counts.peeks > 0
                && counts.sourced > 0), 'views, peeks and frames of a source in each');
            // The table as the frames' states say, mid-run as at the end.
            assert.equal(s.space.audit().wrong, 0);
            for (const { counts } of results)
            {
                evictedWhileHeld += counts.moved;
            }
            // Nothing left: every frame given back, every page, every name.
            assert.deepEqual([figures.resident, figures.evicting, figures.writing, figures.onDisk,
                figures.restoring, figures.pinsNow, figures.giving], [0, 0, 0, 0, 0, 0, 0]);
            // The state page kept until the space ends.
            assert.equal(s.space.figures().statePages, 1, 'the state page kept');
            assert.equal(s.pages.free(), s.pages.count - 1);
            assert.equal(s.keeper.under('frames/').bodies, 0);
            for (let frame = 0; frame < frames; frame++)
            {
                assert.ok(isUnmapped(s.table, frame, NULL_FRAME), `frame ${frame}`);
            }
        }
        finally
        {
            await s.close();
        }
    });
}

test('the seeds met what the gate is for: frames evicted while a thread held their delta',
    ()=>{
        assert.ok(evictedWhileHeld > 0, `${evictedWhileHeld}`);
    });

test('mid-run, the table, the pages and the keeper tell the same: no page held twice', async()=>{
    const frames = 24;
    const ram = 10;
    const s = await served(frames, ram, 1);
    try
    {
        // A worker that keeps its frames: their states read once it has settled.
        const own = Array.from({ length: 12 }, (_, k)=>k);
        // Alone: the barrier counts it twice.
        const barrier = new SharedArrayBuffer(4);
        new Int32Array(barrier)[0] = 1;
        const [{ wrong }] = await Promise.all([s.run({ own, other: [20], seed: 99, ops: 400,
            keep: true, barrier }, 0)]);
        assert.deepEqual(wrong, []);
        const figures = s.space.figures();
        assert.equal(figures.resident, ram - s.pages.free() - figures.giving);
        assert.equal(s.keeper.under('frames/').bodies, figures.onDisk);
        const held = new Set();
        for (let frame = 0; frame < frames; frame++)
        {
            if ((frameBits(s.table, frame) & 1) === 0)
            {
                const page = frameAt(s.table, frame) / F;
                assert.ok(!held.has(page), `page ${page} mapped twice`);
                assert.ok(s.pages.taken(page), `page ${page} mapped, not taken`);
                held.add(page);
            }
        }
    }
    finally
    {
        await s.close();
    }
});

test('two threads faulting on one frame read it back once', async()=>{
    const s = await served(4, 4, 2);
    try
    {
        assert.equal(s.space.map(F, F), 'ok');
        s.space.evictNow(F, F);
        assert.equal(s.space.figures().onDisk, 1);
        const barrier = new SharedArrayBuffer(4);
        const answers = await Promise.all([0, 1].map(at=>s.run({ role: 'fault', frame: 1,
            barrier }, at)));
        assert.deepEqual(answers, ['ok', 'ok']);
        assert.equal(s.space.figures().pagesIn, 1, 'restored once');
        assert.equal(s.space.figures().resident, 1);
    }
    finally
    {
        await s.close();
    }
});

test('two threads read one source\'s range at once, each opening with its own source: each'
    + ' frame filled once, the file\'s bytes on both', async()=>{
    const s = await served(16, 24, 1);
    try
    {
        const first = 2;
        const length = 12;
        const { counts, source } = fileSource();
        assert.equal(s.space.source(first * F, length * F, source), 'ok');
        const barrier = new SharedArrayBuffer(4);
        const worker = s.run({ role: 'source', first, length, barrier });
        // This opening's own frame, the first, before the line, as the worker
        // reads the last: one thread could fill all twelve otherwise, and
        // whether both openings' sources fill was the scheduler's to say.
        readByte(s.memory, s.table, s.space, first * F);
        const line = new Int32Array(barrier);
        Atomics.add(line, 0, 1);
        while (Atomics.load(line, 0) < 2)
        {
            // Both at the line before either reads.
        }
        /** @type {string[]} */
        const wrong = [];
        for (let frame = first; frame < first + length; frame++)
        {
            for (const at of [0, 0x1234, 0xfffe, 0xffff])
            {
                const read = readByte(s.memory, s.table, s.space, frame * F + at);
                if (read !== fileByte(frame, at))
                {
                    wrong.push(`${frame}:${at} ${read}`);
                }
            }
        }
        const there = await worker;
        assert.deepEqual([wrong, there.wrong], [[], []]);
        assert.equal(counts.fills + there.fills, length, `${counts.fills} fills here,`
            + ` ${there.fills} there: each frame filled once`);
        assert.ok(counts.fills > 0 && there.fills > 0, `${counts.fills} fills here,`
            + ` ${there.fills} there: each opening's source filled its own frame`);
        assert.equal(s.space.figures().filled, length);
        assert.equal(s.space.figures().resident, length);
    }
    finally
    {
        await s.close();
    }
});

/**
 * A worker that opens the space and blocks for good inside its page file's
 * `evict` or `restore` (`stall`), as one terminated mid-I/O: posts its opening's
 * id, then that it is inside.
 */
const stalling = `
    const { workerData, parentPort } = require('node:worker_threads');
    import(workerData.fixture).then(({ openSpace })=>{
        const forever = new Int32Array(new SharedArrayBuffer(4));
        const stall = ()=>{
            parentPort.postMessage('inside');
            Atomics.wait(forever, 0, 0);
            return false;
        };
        const file = { evict: workerData.stall === 'evict' ? stall : ()=>true,
            restore: workerData.stall === 'restore' ? stall : ()=>true, drop: ()=>{} };
        const { space } = openSpace(workerData.memory, 4, 4, file);
        parentPort.postMessage(space.id);
        if (workerData.stall === 'evict')
        {
            space.evictNow(0, 65536);
        }
        else
        {
            space.fault(1);
        }
    });`;

for (const stall of /** @type {const} */ (['evict', 'restore']))
{
    test(`a thread ended inside its page file's ${stall}: gone gives back what it held`,
        async()=>{
            const s = await served(4, 4, 0);
            try
            {
                assert.equal(s.space.map(0, 2 * F), 'ok');
                new Uint8Array(s.memory.buffer)[placeOf(s.table, 7)] = 42;
                if (stall === 'restore')
                {
                    s.space.evictNow(F, F);
                    assert.equal(s.space.figures().onDisk, 1);
                }
                const worker = new Worker(stalling, { eval: true, workerData: { memory: s.memory,
                    stall, fixture: new URL('./frames.fixture.js', import.meta.url).href } });
                const said = /** @type {unknown[]} */ ([]);
                await new Promise((resolve, reject)=>{
                    worker.on('message', one=>{
                        said.push(one);
                        if (one === 'inside')
                        {
                            resolve(undefined);
                        }
                    });
                    worker.once('error', reject);
                });
                await worker.terminate();
                const opening = /** @type {number} */ (said[0]);
                const busy = s.space.figures();
                assert.equal(stall === 'evict' ? busy.writing : busy.restoring, 1,
                    'left busy by a thread that ended');
                const free = s.pages.free();
                assert.equal(s.space.gone(opening), 1);
                const after = s.space.figures();
                assert.deepEqual([after.writing, after.restoring, after.recovered], [0, 0, 1]);
                if (stall === 'evict')
                {
                    assert.equal(after.resident, 2, 'mapped again from its page');
                    assert.equal(new Uint8Array(s.memory.buffer)[placeOf(s.table, 7)], 42);
                }
                else
                {
                    assert.equal(after.onDisk, 1, 'on the disk again');
                    // Given back once quiet: a read cut short may have mapped it already.
                    s.space.settle();
                    assert.equal(s.pages.free(), free + 1, 'the page it read into given back');
                    assert.equal(s.space.fault(1), 'ok', 'read back by this thread');
                }
            }
            finally
            {
                await s.close();
            }
        });
}

test('a thread ended between taking a page and placing it: the frames\' gone gives it back',
    async()=>{
        const s = await served(4, 4, 0);
        try
        {
            const source = `
                const { workerData, parentPort } = require('node:worker_threads');
                import(workerData.fixture).then(({ openSpace })=>{
                    const { pages, space } = openSpace(workerData.memory, 4, 4, null);
                    // A map's window: the page taken, not yet its frame's.
                    pages.take();
                    parentPort.postMessage(space.id);
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
                });`;
            const worker = new Worker(source, { eval: true, workerData: { memory: s.memory,
                fixture: new URL('./frames.fixture.js', import.meta.url).href } });
            const opening = /** @type {number} */ (await new Promise((resolve, reject)=>{
                worker.once('message', resolve);
                worker.once('error', reject);
            }));
            await worker.terminate();
            assert.equal(s.pages.free(), s.pages.count - 1);
            assert.equal(s.space.figures().pages.unplaced, 1);
            s.space.gone(opening);
            assert.equal(s.pages.free(), s.pages.count, 'one call reaches the pages too');
            assert.equal(s.space.figures().pages.reclaimed, 1);
        }
        finally
        {
            await s.close();
        }
    });
