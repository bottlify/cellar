/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A ring's counts are bytes ever written and ever read, kept in 32-bit words:
 * past 4 GiB they wrap, and a ring that ran that long must read as one that
 * just began. Five gibibytes through a ring of 1 MiB, every record checked,
 * half of them copied in and half built in the ring.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { NOISE_BYTES, allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { Worker } from 'node:worker_threads';
import { createRingMemory, openRing, ringBytes } from './ring.js';

/**
 * `record` built in `ring` where it reserves, in room of more than it needs:
 * whether there was room.
 *
 * @param {import('./ring.js').Ring} ring @param {Uint8Array} record @param {number} n
 */
const built = (ring, record, n)=>{
    const at = ring.reserve(record.length + (n % 64));
    if (at < 0)
    {
        return false;
    }
    ring.bytes.set(record, at);
    ring.commit(record.length);
    return true;
};

test('records come out whole and in order past 4 GiB through the ring', { timeout: 40_000 }, ()=>{
    const ring = openRing(createRingMemory({ capacity: 1 << 20 }));
    // Not a divisor of the ring: records fall at every offset of it and wrap there.
    const length = 48_000 - 4;
    const record = new Uint8Array(length);
    const view = new DataView(record.buffer);
    const total = 5 * 2 ** 30;
    let sent = 0;
    let got = 0;
    let bytes = 0;
    /** @param {Uint8Array} taken */
    const check = taken=>{
        const at = new DataView(taken.buffer, taken.byteOffset, taken.length);
        assert.equal(taken.length, length);
        assert.equal(at.getUint32(0, true), got >>> 0, `record ${got}`);
        assert.equal(at.getUint32(length - 4, true), ~got >>> 0, `record ${got} whole`);
        got++;
    };
    while (bytes < total)
    {
        view.setUint32(0, sent, true);
        view.setUint32(length - 4, ~sent, true);
        // Every other record built in the ring, in room larger than it.
        if (sent % 2 === 0 ? ring.write(record) : built(ring, record, sent))
        {
            sent++;
            bytes += length;
            continue;
        }
        ring.drain(check);
    }
    ring.drain(check);
    assert.equal(got, sent);
    assert.ok(bytes > 2 ** 32, 'the counts wrapped');
});

/** Records the no-garbage gate writes a measured round (`bytesPerCall`). */
const CALLS = 20_000;

/**
 * A reader in a worker of records of 8 bytes, each the number of the record
 * and that number's double, until `total[0]` of them - a count the writer says
 * once it knows it: how many it read, or the first out of place.
 *
 * @param {import('./ring.js').RingMemory} memory @param {Int32Array} total
 * @returns {Promise<number>}
 */
const readerOf = (memory, total)=>{
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData.ring).then(({ openRing })=>{
            const ring = openRing(workerData.memory);
            let n = 0;
            const total = workerData.total;
            while (Atomics.load(total, 0) === 0 || n < Atomics.load(total, 0))
            {
                const seen = ring.bell.seen();
                const took = ring.drain(record=>{
                    const fields = new DataView(record.buffer, record.byteOffset, record.length);
                    if (record.length !== 8 || fields.getUint32(0, true) !== n
                        || fields.getUint32(4, true) !== n * 2)
                        throw new Error('record ' + n + ' out of place');
                    n++;
                });
                if (took === 0)
                    ring.bell.wait(seen, 10);
            }
            parentPort.postMessage(n);
        });`, { eval: true, workerData: { ring: new URL('./ring.js', import.meta.url).href, memory,
        total } });
    return new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    });
};

/**
 * The bytes a record written by `write` makes on this thread, a blocking writer
 * that waits for the reader in a worker: counted by the heap profiler
 * (`bytesPerCall`), not by collections, which a loop starved by the machine's
 * load meets by its time, not by what it makes.
 *
 * @param {(ring: import('./ring.js').Ring, n: number) => void} write
 */
async function bytesWriting(write){
    const memory = createRingMemory({ capacity: 1 << 16 });
    const ring = openRing(memory);
    const total = new Int32Array(new SharedArrayBuffer(4));
    const read = readerOf(memory, total);
    let n = 0;
    const bytes = await bytesPerCall(()=>{
        write(ring, n++);
    }, { calls: CALLS, empty: ()=>undefined });
    Atomics.store(total, 0, n);
    assert.equal(await read, n, 'every record read, in order');
    return bytes;
}

test('a writer makes nothing on the heap, copying records in or building them in the ring',
    { timeout: 40_000 },
    async()=>{
        // A view made for each record would be ~100 bytes on the heap a record.
        const record = new Uint8Array(8);
        const fields = new DataView(record.buffer);
        const copied = await bytesWriting((ring, n)=>{
            fields.setUint32(0, n, true);
            fields.setUint32(4, n * 2, true);
            assert.ok(ring.writeWaiting(record));
        });
        assert.ok(copied < NOISE_BYTES, `${copied.toFixed(2)} bytes a record copied in:`
            + ` ${allocatedWhere()}`);
        /** @type {DataView | undefined} */
        let inRing;
        const written = await bytesWriting((ring, n)=>{
            inRing ??= new DataView(ring.bytes.buffer, ring.bytes.byteOffset,
                ring.bytes.byteLength);
            const at = ring.reserveWaiting(8);
            inRing.setUint32(at, n, true);
            inRing.setUint32(at + 4, n * 2, true);
            ring.commit();
        });
        assert.ok(written < NOISE_BYTES, `${written.toFixed(2)} bytes a record built in the`
            + ` ring: ${allocatedWhere()}`);
        // Field by field, its length known at its end (`ring.record`).
        /** @type {DataView | undefined} */
        let inRecord;
        const fielded = await bytesWriting((ring, n)=>{
            inRecord ??= new DataView(ring.bytes.buffer, ring.bytes.byteOffset,
                ring.bytes.byteLength);
            inRecord.setUint32(ring.record.reserveWaiting(4), n, true);
            ring.record.wrote(4);
            inRecord.setUint32(ring.record.reserveWaiting(4), n * 2, true);
            ring.record.wrote(4);
            ring.record.end();
        });
        assert.ok(fielded < NOISE_BYTES, `${fielded.toFixed(2)} bytes a record built field by`
            + ` field: ${allocatedWhere()}`);
    });

test('the memory of a ring closed by either side is written by nobody once this one closed it too',
    async t=>{
        const ROUNDS = 4000;
        const memory = new SharedArrayBuffer(65536);
        // Its room bell in another ring's memory, as two rings of one conversation have.
        const bytes = ringBytes({ capacity: 64 });
        const turn = new Int32Array(memory, 32768, 2);
        const worker = new Worker(`
            const { workerData } = require('node:worker_threads');
            import(workerData.module).then(({ openRing, ringMemoryAt })=>{
                const turn = new Int32Array(workerData.memory, 32768, 2);
                for (let round = 1; round <= ${ROUNDS}; round++)
                {
                    while (Atomics.load(turn, 0) !== round);
                    const ring = openRing(ringMemoryAt(workerData.memory, 0));
                    Atomics.store(turn, 1, round);
                    ring.close();
                    Atomics.store(turn, 1, -round);
                }
            });`, { eval: true, workerData: { memory,
            module: new URL('./ring.js', import.meta.url).href } });
        t.after(()=>worker.terminate());
        const both = new Uint8Array(memory, 0, 4096 + bytes);
        let late = 0;
        for (let round = 1; round <= ROUNDS; round++)
        {
            const back = createRingMemory({ capacity: 64, memory, at: 4096 });
            const ring = openRing(createRingMemory({ capacity: 64, memory, at: 0,
                roomBell: back.bell }));
            Atomics.store(turn, 0, round);
            while (!ring.closed())
            {
                // Looked at as a thread that serves it does.
            }
            ring.close();
            // Another's from here on.
            both.fill(7);
            while (Atomics.load(turn, 1) !== -round)
            {
                // The other side is through its close.
            }
            late += both.every(byte=>byte === 7) ? 0 : 1;
            both.fill(0);
        }
        assert.equal(late, 0, `${late} of ${ROUNDS} rings written after both had closed them`);
    });
