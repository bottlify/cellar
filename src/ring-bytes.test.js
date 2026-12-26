/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The ring's byte mode: a stream with no records, read at any offset from the
 * read position without consuming, consumed by any count - what an audio
 * thread reading PCM does, and any parser of a stream.
 */

import { replacing, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { LAYOUT_WORD, RingClosed, createRingMemory, openByteRing, openRing, startBytesAt }
    from './ring.js';
import { createDoorbell } from './bell.js';

/** A byte ring and its memory. @param {number} [capacity] */
const ringOf = (capacity = 64)=>{
    const memory = createRingMemory({ capacity, bell: createDoorbell(), mode: 'bytes' });
    return { memory, writer: openByteRing(memory), reader: openByteRing(memory) };
};

/** The `length` bytes from `at` of the read position, through `peek`. @param {ReturnType<typeof openByteRing>} reader @param {number} at @param {number} length */
const peekBytes = (reader, at, length)=>{
    const offset = reader.peek(at, length);
    if (offset < 0)
    {
        return null;
    }
    return Uint8Array.from({ length }, (_, k)=>reader.bytes[(offset + k) & (reader.capacity - 1)]);
};

test('bytes written are read at any offset without consuming, then consumed by any count',
    ()=>{
        const { memory, writer, reader } = ringOf(64);
        assert.equal(writer.free(), 64);
        assert.equal(writer.write(Uint8Array.from({ length: 10 }, (_, k)=>k)), true);
        assert.equal(reader.available(), 10);
        assert.deepEqual(peekBytes(reader, 3, 4), Uint8Array.of(3, 4, 5, 6));
        assert.equal(reader.available(), 10, 'a peek consumes nothing');
        assert.equal(reader.peek(8, 3), -1, 'past what is there');
        const scratch = new Uint8Array(4);
        assert.equal(reader.copy(scratch, 6), true);
        assert.deepEqual(scratch, Uint8Array.of(6, 7, 8, 9));
        assert.equal(reader.copy(new Uint8Array(5), 6), false, 'not that many there');
        reader.consume(7);
        assert.equal(reader.available(), 3);
        assert.deepEqual(peekBytes(reader, 0, 3), Uint8Array.of(7, 8, 9));
        assert.throws(()=>reader.consume(4), RangeError, 'more than there is');
        assert.equal(writer.write(new Uint8Array(62)), false, 'no room: nothing written');
        assert.equal(writer.free(), 61);
        assert.throws(()=>openRing(memory), /not a ring of this layout/,
            'a byte ring is no ring of records');
    });

test('wraps at every offset: writes, peeks and consumes that straddle the end', ()=>{
    for (let start = 0; start < 64; start++)
    {
        const { writer, reader } = ringOf(64);
        writer.write(new Uint8Array(start));
        reader.consume(start);
        const data = Uint8Array.from({ length: 50 }, (_, k)=>(k * 7 + start) & 255);
        assert.equal(writer.write(data), true);
        for (let at = 0; at < 50; at += 7)
        {
            assert.deepEqual(peekBytes(reader, at, Math.min(13, 50 - at)),
                data.subarray(at, at + Math.min(13, 50 - at)), `from ${start}, at ${at}`);
        }
        const scratch = new Uint8Array(20);
        reader.copy(scratch, 30);
        assert.deepEqual(scratch, data.subarray(30, 50));
        reader.consume(33);
        assert.deepEqual(peekBytes(reader, 0, 17), data.subarray(33));
    }
});

test('a reservation that wraps is two pieces of the buffer; commit publishes what was written',
    ()=>{
        const { writer, reader } = ringOf(64);
        writer.write(new Uint8Array(60));
        reader.consume(60);
        const at = writer.reserve(10);
        assert.equal(at, 60);
        for (let k = 0; k < 10; k++)
        {
            writer.bytes[(at + k) & 63] = 100 + k;
        }
        assert.equal(reader.available(), 0, 'nothing seen before the commit');
        assert.throws(()=>writer.reserve(1), /reserved again/);
        writer.commit(8);
        assert.deepEqual(peekBytes(reader, 0, 8), Uint8Array.of(100, 101, 102, 103, 104, 105,
            106, 107));
        assert.equal(writer.reserve(57), -1, 'no room: nothing held');
        assert.equal(writer.reserve(56) >= 0, true);
        writer.abandon();
    });

test('elements of any width go in and out in their own type, across the end, in place',
    ()=>{
        for (let start = 0; start < 64; start += 4)
        {
            const { writer, reader } = ringOf(64);
            writer.write(new Uint8Array(start));
            reader.consume(start);
            const samples = Float32Array.from({ length: 12 }, (_, k)=>k / 3 - start);
            assert.equal(writer.write(samples), true, 'a Float32Array written as it is');
            assert.equal(reader.available(), 48);
            const out = new Float32Array(10);
            assert.equal(reader.copy(out, 8), true);
            assert.deepEqual(out, samples.subarray(2), `from ${start}`);
            const view = reader.viewOf(Float32Array);
            assert.equal(reader.viewOf(Float32Array), view, 'one view, made once');
            const at = reader.peek(4, 4);
            assert.equal(view[at >>> 2], samples[1], 'read in place after peek');
            const words = new Int16Array(3);
            reader.copy(words, 0);
            assert.deepEqual(words, new Int16Array(samples.buffer, 0, 3));
        }
        const { writer, reader } = ringOf(64);
        writer.write(Uint8Array.of(1, 2, 3, 4, 5, 6));
        assert.throws(()=>reader.copy(new Float32Array(1), 1), RangeError,
            'an offset no float starts at');
        assert.throws(()=>reader.copy(new Float32Array(1), 0, 2), RangeError,
            'a length no whole float');
        assert.throws(()=>writer.write(new Float32Array(1)), RangeError,
            'the stream is at no float');
        assert.equal(writer.free(), 58, 'nothing held by the refusal');
    });

test('the counts wrap at 2^32', ()=>{
    const { memory, writer, reader } = ringOf(64);
    const control = /** @type {Int32Array} */ (memory.control);
    // Both counts 20 bytes short of 2^32.
    startBytesAt(control, 2 ** 32 - 20);
    const data = Uint8Array.from({ length: 50 }, (_, k)=>k + 1);
    assert.equal(writer.write(data), true);
    assert.equal(reader.available(), 50);
    assert.deepEqual(peekBytes(reader, 10, 30), data.subarray(10, 40));
    reader.consume(45);
    assert.equal(reader.available(), 5);
    assert.equal(writer.free(), 59);
    assert.deepEqual(peekBytes(reader, 0, 5), data.subarray(45));
});

test('closed: the reader still reads what was written before; the writer is refused', ()=>{
    const { writer, reader } = ringOf(64);
    writer.write(Uint8Array.of(1, 2, 3));
    reader.close();
    assert.equal(writer.closed(), true);
    assert.throws(()=>writer.write(Uint8Array.of(4)), RingClosed);
    assert.equal(reader.available(), 3);
    assert.deepEqual(peekBytes(reader, 0, 3), Uint8Array.of(1, 2, 3));
    reader.consume(3);
});

test('a writer waiting for room is woken by a consume, through its room bell as records are',
    async()=>{
        const roomBell = createDoorbell();
        const memory = createRingMemory({ capacity: 64, bell: createDoorbell(), roomBell,
            mode: 'bytes' });
        const reader = openByteRing(memory);
        const writer = openByteRing(memory);
        writer.write(new Uint8Array(60));
        const source = `
            const { workerData, parentPort } = require('node:worker_threads');
            import(workerData.url).then(({ openByteRing })=>{
                const ring = openByteRing(workerData.memory);
                const started = performance.now();
                const written = ring.writeWaiting(new Uint8Array(30), 10000);
                parentPort.postMessage({ written, ms: performance.now() - started });
            });`;
        const worker = new Worker(source, { eval: true, workerData: { memory,
            url: new URL('./ring.js', import.meta.url).href } });
        await new Promise(resolve=>setTimeout(resolve, 50));
        const seen = writer.room();
        writer.wantRoom(true);
        reader.consume(40);
        assert.notEqual(writer.room(), seen,
            'a consume moves the room count, as in a ring of records');
        const said = /** @type {{ written: boolean, ms: number }} */ (await new Promise(
            (resolve, reject)=>{
                worker.once('message', resolve);
                worker.once('error', reject);
            }));
        await worker.terminate();
        assert.equal(said.written, true);
        assert.ok(said.ms < 5000, `woken in ${said.ms.toFixed(0)} ms`);
        assert.equal(reader.available(), 50);
    });

test('10 ms PCM chunks written, peeked and consumed in uneven pieces allocate nothing',
    async()=>{
        const { writer, reader } = ringOf(1 << 16);
        const chunk = new Uint8Array(3840);
        const scratch = new Uint8Array(1000);
        let around = 0;
        const empty = ()=>{
            around++;
            return undefined;
        };
        let step = 0;
        const bytes = await bytesPerCall(()=>{
            if (!writer.write(chunk))
            {
                throw new Error('no room');
            }
            // Read in pieces that do not match the chunks, peeking ahead first.
            for (let left = 3840; left > 0;)
            {
                const piece = Math.min(left, 700 + (step++ % 5) * 50);
                if (reader.peek(0, piece) < 0 || !reader.copy(scratch, 0, piece))
                {
                    throw new Error('not there');
                }
                reader.consume(piece);
                left -= piece;
            }
            return undefined;
        }, { calls: 4000, empty });
        assert.ok(around > 0);
        assert.ok(bytes < 16, `${bytes.toFixed(1)} bytes a chunk: ${allocatedWhere()}`);
        const samples = new Float32Array(960);
        const out = new Float32Array(250);
        const floats = await bytesPerCall(()=>{
            if (!writer.write(samples))
            {
                throw new Error('no room');
            }
            for (let left = 3840; left > 0;)
            {
                const piece = Math.min(left, 4 * (175 + (step++ % 5) * 12));
                if (!reader.copy(out, 0, piece))
                {
                    throw new Error('not there');
                }
                reader.consume(piece);
                left -= piece;
            }
            return undefined;
        }, { calls: 4000, empty });
        assert.ok(floats < 16, `${floats.toFixed(1)} bytes a chunk of floats: ${allocatedWhere()}`);
    });

test('the counts of bytes written and consumed go on past 2^31 and 2^32, said unsigned: never'
    + ' negative, whatever the word reads as an int32', ()=>{
    const { memory, writer, reader } = ringOf(64);
    const control = memory.control instanceof Int32Array ? memory.control
        : new Int32Array(memory.control);
    // An empty ring whose counts are 8 bytes before each wrap.
    for (const [at, said] of [[2 ** 30 - 8, 2 ** 30 + 8], [2 ** 31 - 8, 2 ** 31 + 8],
        [3 * 2 ** 30 - 8, 3 * 2 ** 30 + 8], [2 ** 32 - 8, 8]])
    {
        startBytesAt(control, at);
        assert.equal(writer.written(), at);
        assert.equal(writer.write(Uint8Array.from({ length: 16 }, (_, k)=>k + 1)), true);
        assert.equal(writer.written(), said);
        assert.equal(reader.available(), 16);
        assert.deepEqual(peekBytes(reader, 0, 16), Uint8Array.from({ length: 16 }, (_, k)=>k + 1));
        reader.consume(16);
        assert.equal(reader.consumed(), said);
        assert.equal(writer.free(), 64);
        // What `Atomics.load` answers past 2^30 either way is a number on the heap in Chrome.
        assert.ok(control.every((word, index)=>index === LAYOUT_WORD || index < 2 || Math.abs(word)
            <= 2 ** 30), control.join());
    }
});

test('a count read as its writer goes from one quarter of 2^32 to the next is never one off', ()=>{
    const { memory, writer } = ringOf(64);
    const control = /** @type {Int32Array} */ (memory.control);
    for (const at of [2 ** 30, 2 ** 31, 3 * 2 ** 30, 2 ** 32])
    {
        startBytesAt(control, at - 4);
        const store = Atomics.store;
        /** @type {number[]} */
        const seen = [];
        replacing(Atomics, 'store', (/** @type {[any, number, any]} */ ...args)=>{
            const done = store(...args);
            seen.push(writer.written());
            return done;
        }, ()=>writer.write(new Uint8Array(8)));
        assert.ok(seen.length >= 2 && seen.every(count=>count === at - 4
            || count === (at + 4) % 2 ** 32), `${at}: ${seen}`);
    }
});
