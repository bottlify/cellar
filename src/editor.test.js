/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A multi-threaded video editor, its scenario walked on the declared API
 * only: decoder threads put frames straight into the keeper's shared
 * segments, a window of frames stays hot while the rest go to the disk, an
 * effect cuts a frame into stripes written in place by four threads, a seek
 * passes stale work by, and one Account holds the frames, the queues and the
 * keeper's own memory. The test checks every byte and the account, including
 * a seek in the middle of a stripe; the effect threads' comparison is the
 * separate benchmark `scripts/bench-editor.mjs`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import {
    createAccountMemory, createJournalMemory, createReader, createRingMemory, createTableMemory,
    memoryBytes, openAccount, openJournal, openKeeper, openRing, openTable, reserveFlags,
} from './index.js';
import { memoryDisk } from './disk.fixture.js';

const MIB = 1 << 20;
/** A frame of 320 x 180 at 32 bits a pixel, as a decoder hands one over. */
const WIDTH = 320;
const HEIGHT = 180;
const FRAME = WIDTH * HEIGHT * 4;
const CACHE = 8 * MIB;

/**
 * A team of `count` effect threads: each job hands each one its stripe of a
 * view. Started once, so a comparison of threads is not a comparison of
 * their startup.
 *
 * @param {number} count @param {import('./table.js').TableMemory} tableMemory
 */
const team = async(count, tableMemory)=>{
    /** @type {Worker[]} */
    const workers = [];
    for (let n = 0; n < count; n++)
    {
        workers.push(new Worker(new URL('./editor.worker.fixture.js', import.meta.url),
            { workerData: { table: tableMemory } }));
    }
    /**
     * @param {Uint8Array} view @param {number} epoch @param {number} repeats
     */
    const run = (view, epoch, repeats)=>{
        const stripe = Math.ceil(view.length / count);
        /** @type {Promise<any>[]} */
        const answers = [];
        workers.forEach((worker, n)=>{
            answers.push(new Promise((resolve, reject)=>{
                const cleanup = ()=>{
                    worker.off('message', onMessage);
                    worker.off('error', onError);
                };
                /** @param {any} message */
                function onMessage(message){
                    cleanup();
                    resolve(message);
                }
                /** @param {Error} error */
                function onError(error){
                    cleanup();
                    reject(error);
                }
                worker.on('message', onMessage);
                worker.on('error', onError);
            }));
            worker.postMessage({ frame: 0, view, epoch, repeats,
                start: n * stripe, end: Math.min(view.length, (n + 1) * stripe) });
        });
        return Promise.all(answers);
    };
    return { run, stop: ()=>Promise.all(workers.map(worker=>worker.terminate())) };
};

/**
 * Runs `count` effect threads over `view`, each writing its stripe `repeats`
 * times: what they answered.
 *
 * @param {number} count @param {Uint8Array} view @param {number} epoch
 * @param {number} repeats @param {import('./table.js').TableMemory} tableMemory
 */
const effects = async(count, view, epoch, repeats, tableMemory)=>{
    const crew = await team(count, tableMemory);
    try
    {
        return await crew.run(view, epoch, repeats);
    }
    finally
    {
        await crew.stop();
    }
};

test('a video editor on the declared API: frames in place, a window on disk,'
    + ' stripes, a seek, one budget',
{ timeout: 120_000 }, async()=>{
    let clock = 0;
    const account = createAccountMemory({ limit: 16 * MIB,
        kinds: { frames: CACHE, queues: 2 * MIB, control: Infinity } });
        /** @type {any[]} */
    const readers = [];
    const keeper = await openKeeper({ account, kind: 'frames', segmentBytes: MIB,
        disk: memoryDisk(), coldAfterMs: 100, goneAfterMs: 1e9, releaseAfterMs: 1e9,
        now: ()=>clock, announce: message=>{
            for (const each of readers)
            {
                each.adopt(message);
            }
        } });
    const calls = {
        reserve: keeper.reserve,
        raise: (/** @type {string} */ name)=>keeper.raise(name),
        raiseLater: (/** @type {string} */ name)=>{
            keeper.raise(name);
        },
        drop: (/** @type {string} */ name)=>{
            keeper.drop(name);
        },
    };
    const reader = createReader({ shared: keeper.shared, segments: keeper.segmentBuffers(),
        keeper: calls });
    readers.push(reader);
    await keeper.ready();
    const queues = openAccount(account);
    // The queues' own memory, charged to their kind as a host charges it.
    const ringMemory = createRingMemory(1 << 16);
    const tableMemory = createTableMemory({ rows: 1, columns: ['epoch', 'progress'],
        counting: ['progress'] });
    const journalMemory = createJournalMemory({ records: 64, bytes: 1 << 12 });
    for (const memory of [ringMemory, tableMemory, journalMemory])
    {
        assert.equal(queues.take(memoryBytes(memory), 'queues'), true);
    }
    const table = openTable(tableMemory);
    const journal = openJournal(journalMemory);
    const ring = openRing(ringMemory);
    const segments = new Set(keeper.segmentBuffers().filter(buffer=>buffer !== null));

    try
    {
        // Decoders put frames straight into the segments: a reservation's
        // view is the shared memory, and a commit publishes it by name.
        const second = createReader({ shared: keeper.shared,
            segments: keeper.segmentBuffers(), keeper: calls });
        readers.push(second);
        const decoders = [reader, second];
        for (let n = 0; n < 8; n++)
        {
            const decoder = decoders[n % 2];
            const body = decoder.reserve(`frame/${n}`, FRAME);
            assert.ok(body, `frame/${n}`);
            assert.equal(body.buffer instanceof SharedArrayBuffer, true,
                'a frame is shared memory');
            body.fill(n + 1);
            assert.equal(decoder.commit(`frame/${n}`), true);
        }
        for (let n = 0; n < 8; n++)
        {
            assert.equal(reader.with(`frame/${n}`, (/** @type {Uint8Array} */ body)=>{
                assert.equal(body.buffer instanceof SharedArrayBuffer, true,
                    'read where it lies');
                return body[0];
            }), n + 1);
        }

        // A window stays hot; the rest of the frames go cold on the disk.
        const stay = reserveFlags({ idle: 'stay' });
        for (let n = 0; n < 3; n++)
        {
            const body = reader.reserve(`win/${n}`, FRAME, stay);
            assert.ok(body);
            body.fill(200 + n);
            assert.equal(reader.commit(`win/${n}`), true);
        }
        const old = reader.reserve('old/0', FRAME);
        assert.ok(old);
        old.fill(99);
        assert.equal(reader.commit('old/0'), true);
        clock += 100;
        for (let sweeps = 0; sweeps < 10 && reader.look('old/0') !== 'cold'; sweeps++)
        {
            keeper.sweep();
        }
        assert.equal(reader.look('old/0'), 'cold', 'a frame out of the window went to the disk');
        for (let n = 0; n < 3; n++)
        {
            assert.equal(reader.look(`win/${n}`), 'hot', 'the window stayed hot');
        }
        assert.deepEqual(reader.with('old/0', (/** @type {Uint8Array} */ body)=>[body[0], body.length],
            { wait: true }), [99, FRAME], 'and came back whole');

        // The budget: frames stream through several decoders, the hot
        // memory plateaus at the keeper's share of the account.
        let peakHot = 0;
        for (let n = 0; n < 160; n++)
        {
            const body = decoders[n % 2].reserve(`stream/${n}`, FRAME);
            assert.ok(body, `stream/${n}`);
            body.fill((n & 255) + 1);
            assert.equal(decoders[n % 2].commit(`stream/${n}`), true);
            if (n % 8 === 7)
            {
                clock += 100;
                keeper.sweep();
            }
            peakHot = Math.max(peakHot, keeper.figures().hotBytes);
        }
        const streamed = keeper.figures();
        assert.ok(peakHot <= CACHE + MIB, `${peakHot} bytes hot at the most`);
        assert.ok(streamed.hotBytes <= CACHE + MIB, `${streamed.hotBytes} hot`);
        assert.ok(streamed.hot <= Math.ceil(CACHE / FRAME) + 4, `${streamed.hot} hot bodies`);
        const report = queues.figures();
        assert.ok(report.kinds.frames.bytes <= CACHE, `${report.kinds.frames.bytes} of frames`);
        assert.ok(report.kinds.queues.bytes <= 2 * MIB, `${report.kinds.queues.bytes} of queues`);
        assert.ok(report.used <= 16 * MIB, `${report.used} held of the account`);

        // Effects: the frame is cut into stripes the threads write in
        // place; the preview reads the same shared bytes.
        table.set(0, 0, 7);
        const output = reader.reserve('fx/0', FRAME, stay);
        assert.ok(output);
        const started = performance.now();
        const striped = await effects(4, output, 7, 20, tableMemory);
        const fourMs = performance.now() - started;
        assert.deepEqual(striped.map(answer=>[answer.stale, answer.shared]),
            [[false, true], [false, true], [false, true], [false, true]]);
        assert.equal(striped.reduce((sum, answer)=>sum + answer.sum, 0), FRAME * 7,
            'every byte of every stripe');
        assert.equal(reader.commit('fx/0'), true);
        const preview = reader.with('fx/0', (/** @type {Uint8Array} */ body)=>{
            assert.equal(body.buffer instanceof SharedArrayBuffer, true,
                'previewed where it lies');
            return body.every(byte=>byte === 7);
        });
        assert.equal(preview, true, 'every byte the current epoch');

        // A seek passes the work queued under the epoch before it by. The
        // stale job is given a known buffer and must leave it as it was.
        const staleOutput = reader.reserve('fx/stale', FRAME, stay);
        assert.ok(staleOutput);
        staleOutput.fill(0xAA);
        table.set(0, 0, 1);
        const stale = await effects(1, staleOutput, 0, 1, tableMemory);
        assert.equal(stale[0].stale, true, 'work from before the seek wrote nothing');
        assert.equal(staleOutput.every(byte=>byte === 0xAA), true, 'its buffer is untouched');
        table.set(0, 0, 1);
        const fresh = await effects(4, staleOutput, 1, 1, tableMemory);
        assert.ok(fresh.every(answer=>!answer.stale));
        assert.equal(fresh.reduce((sum, answer)=>sum + answer.sum, 0), FRAME,
            'every stripe the new epoch');
        assert.equal(reader.commit('fx/stale'), true);
        assert.equal(reader.with('fx/stale', (/** @type {Uint8Array} */ body)=>
            body.every(byte=>byte === 1)), true);

        // A seek in the middle of the work: the first round is written,
        // the epoch moves, and the thread stops before the buffer is
        // published. The owner waits for it, then abandons the output.
        table.set(0, 0, 10);
        const seekOutput = reader.reserve('fx/seek', FRAME, stay);
        assert.ok(seekOutput);
        seekOutput.fill(0xAA);
        const gate = new SharedArrayBuffer(8);
        const flags = new Int32Array(gate);
        const seeking = new Worker(new URL('./editor.worker.fixture.js', import.meta.url),
            { workerData: { table: tableMemory } });
        try
        {
            const answered = new Promise((resolve, reject)=>{
                seeking.once('message', resolve);
                seeking.once('error', reject);
            });
            seeking.postMessage({ frame: 0, view: seekOutput, epoch: 10, start: 0, end: FRAME,
                repeats: 20, gate });
            assert.equal(Atomics.wait(flags, 0, 0, 5000), 'ok', 'the effect began');
            table.set(0, 0, 11);
            Atomics.store(flags, 1, 1);
            Atomics.notify(flags, 1);
            const stopped = await answered;
            assert.equal(stopped.stale, true, 'the seek stopped the work');
            assert.equal(seekOutput[0], 10, 'the round before the seek is in the buffer');
            assert.equal(reader.look('fx/seek'), null, 'and was never published');
        }
        finally
        {
            await seeking.terminate();
            reader.abandon('fx/seek');
        }

        // Progress and a per-thread profile: a Table and a Journal.
        table.add(0, 1, FRAME * 4);
        assert.equal(table.get(0, 1), FRAME * 4);
        const draft = journal.draft(24);
        const fields = new DataView(draft.buffer, draft.byteOffset, draft.byteLength);
        fields.setUint32(0, 4, true);
        fields.setFloat64(8, fourMs, true);
        const sequence = journal.commit();
        assert.deepEqual(journal.read(sequence, record=>[record.getUint32(0, true),
            record.getFloat64(8, true)]), [4, fourMs]);

        // The ring carried the descriptors: the same 12 bytes back.
        const descriptorBytes = new Uint8Array(12);
        const descriptorFields = new DataView(descriptorBytes.buffer);
        descriptorFields.setUint32(0, 7, true);
        descriptorFields.setUint32(4, 0, true);
        descriptorFields.setUint32(8, FRAME, true);
        assert.equal(ring.write(descriptorBytes), true);
        const descriptor = ring.peek();
        assert.ok(descriptor);
        assert.deepEqual([...new Uint32Array(descriptor.buffer, descriptor.byteOffset, 3)],
            [7, 0, FRAME]);
        ring.release();
        assert.ok(segments.size > 0, 'the frames lie in the keeper\'s segments');
    }
    finally
    {
        ring.close();
        keeper.close();
    }
});


