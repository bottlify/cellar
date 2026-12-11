/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A record built straight in a ring of records (`ring.record`), its length
 * known only at its end, spilling into parts where it outgrows the room or the
 * ring: read whole (`drain`, `peek`) or part by part where it lies
 * (`drainParts`), every byte compared.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { RingClosed, createRingMemory, openRing, ringMemoryAt } from './ring.js';

/** @param {number} seed */
function random(seed){
    let state = seed >>> 0 || 1;
    return ()=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) / 0x100000000;
    };
}

/** The byte at `p` of record `n`: no two records, and no two places near, alike. */
const byteOf = (/** @type {number} */ n, /** @type {number} */ p)=>(n * 131 + p * 7 + (p >>> 8))
    & 255;

/** @param {number} n @param {number} from @param {number} length */
const runOf = (n, from, length)=>{
    const run = new Uint8Array(length);
    for (let k = 0; k < length; k++)
    {
        run[k] = byteOf(n, from + k);
    }
    return run;
};

/**
 * Writes record `n`, `size` bytes, through `ring.record` in steps `next`
 * draws: fields reserved (in room larger than written, now and then) and
 * written where they lie, a field written wrong and taken back, and runs of
 * bytes that go across parts. `stall` is called where there is no room now:
 * a reader in this thread drains then; `wait` writes with the blocking calls
 * instead.
 *
 * @param {import('./ring.js').Ring} ring @param {number} n @param {number} size
 * @param {() => number} next @param {(() => void) | null} stall
 */
function writeRecord(ring, n, size, next, stall){
    const out = ring.record;
    let p = 0;
    let stuck = 0;
    /** Every field and run so far of a length aligned as the ring is: so the next lies aligned. */
    let lengthsAligned = true;
    // Half the records say their length first: read whole, they are gathered in one buffer.
    const said = next() < 0.5;
    if (said)
    {
        out.expect(size);
    }
    /** @param {number} least @param {number} [most] */
    const room = (least, most = least)=>{
        if (stall === null)
        {
            const at = out.reserveWaiting(least, 10_000, most);
            assert.ok(at >= 0, 'room within its time');
            return at;
        }
        for (;;)
        {
            const at = out.reserve(least, most);
            if (at >= 0)
            {
                const granted = out.granted();
                assert.ok(granted >= least && granted <= most && at + granted <= ring.capacity,
                    `room granted: ${granted} of ${least} to ${most}`);
                return at;
            }
            assert.ok(++stuck < 10_000, `record ${n}: no room ever came`);
            stall();
        }
    };
    if (size === 0)
    {
        room(0);
    }
    while (p < size)
    {
        const left = size - p;
        const roll = next();
        if (roll < 0.45)
        {
            // A field: whole in one part, as a reader of words in place needs it.
            const length = 1 + Math.floor(next() * Math.min(left, out.maxField,
                next() < 0.9 ? 64 : out.maxField));
            const extra = next() < 0.2 ? Math.floor(next() * 16) : 0;
            // Room past the record's end only where its length was not said.
            const asked = Math.min(length + extra, out.maxField, said ? left : Infinity);
            const at = room(asked, next() < 0.2 ? asked + Math.floor(next() * 4 * ring.capacity)
                : asked);
            if (lengthsAligned)
            {
                assert.equal((ring.bytes.byteOffset + at) % ring.align, 0,
                    `record ${n}: a field at an aligned length is aligned`);
            }
            assert.ok(at >= 0 && at + asked <= ring.capacity, 'a field\'s room is whole');
            if (next() < 0.1)
            {
                // Written wrong, then taken back: its place is still the writer's.
                ring.bytes.fill(0xee, at, at + length);
                out.wrote(length);
                assert.equal(out.offsetOf(p), at, 'the field just written is where it was');
                out.truncate(p);
                assert.equal(out.length(), p);
                const again = room(asked);
                assert.equal(again, at, 'taken back: the same room again');
            }
            for (let k = 0; k < length; k++)
            {
                ring.bytes[at + k] = byteOf(n, p + k);
            }
            out.wrote(length);
            p += length;
            lengthsAligned &&= length % ring.align === 0;
        }
        else
        {
            // A run of bytes of any length: across as many parts as it takes.
            const length = Math.floor(next() * (left + 1));
            const run = runOf(n, p, length);
            if (stall === null)
            {
                assert.ok(out.writeWaiting(run, 10_000), 'the run written within its time');
            }
            else
            {
                let done = 0;
                while (done < length)
                {
                    const wrote = out.write(run.subarray(done));
                    if (wrote === 0)
                    {
                        assert.ok(++stuck < 10_000, `record ${n}: no room ever came`);
                        stall();
                    }
                    done += wrote;
                }
            }
            p += length;
            lengthsAligned &&= length % ring.align === 0;
        }
        assert.equal(out.length(), p);
    }
    assert.equal(out.end(), size);
}

/**
 * A reader of records `sizes` says, checking each byte: whole records
 * (`drain`) or parts where they lie (`drainParts`). How many it read.
 *
 * @param {import('./ring.js').Ring} ring @param {number[]} sizes @param {'whole' | 'parts'} way
 */
function checker(ring, sizes, way){
    let n = 0;
    let p = 0;
    let parts = 0;
    const whole = (/** @type {Uint8Array} */ record)=>{
        assert.equal(record.length, sizes[n], `record ${n}'s length`);
        for (let k = 0; k < record.length; k++)
        {
            if (record[k] !== byteOf(n, k))
            {
                assert.fail(`record ${n}, byte ${k}: ${record[k]}, not ${byteOf(n, k)}`);
            }
        }
        n++;
    };
    /** @param {Uint8Array} bytes @param {number} at @param {number} length @param {string} end */
    const part = (bytes, at, length, end)=>{
        assert.notEqual(end, 'cut', `record ${n} cut`);
        assert.ok(at + length <= ring.capacity, 'a part lies whole in the ring');
        assert.equal((bytes.byteOffset + at) % ring.align, 0, 'a part\'s body is aligned');
        for (let k = 0; k < length; k++)
        {
            if (bytes[at + k] !== byteOf(n, p + k))
            {
                assert.fail(`record ${n}, byte ${p + k}: ${bytes[at + k]},`
                    + ` not ${byteOf(n, p + k)}`);
            }
        }
        p += length;
        parts++;
        if (end === 'last')
        {
            assert.equal(p, sizes[n], `record ${n}'s length`);
            n++;
            p = 0;
        }
    };
    return {
        drain: ()=>(way === 'whole' ? ring.drain(whole) : ring.drainParts(part)),
        read: ()=>n,
        parts: ()=>parts,
    };
}

test('records built in the ring in fields and runs, from none to several rings long, come out'
    + ' byte for byte - whole, or part by part where they lie', ()=>{
    for (let seed = 1; seed <= 40; seed++)
    {
        const next = random(seed);
        const capacity = 64 << Math.floor(next() * 6);
        const ring = openRing(createRingMemory({ capacity, align: seed % 4 < 2 ? 4 : 8 }));
        const way = seed % 2 === 0 ? 'whole' : 'parts';
        /** @type {number[]} */
        const sizes = [];
        const reader = checker(ring, sizes, way);
        let spilt = 0;
        for (let n = 0; n < 60; n++)
        {
            const roll = next();
            const size = roll < 0.1 ? 0 : Math.floor(next() * (roll < 0.6 ? ring.maxRecord
                : 3 * capacity));
            sizes.push(size);
            const before = reader.parts();
            writeRecord(ring, n, size, next, ()=>reader.drain());
            if (next() < 0.5)
            {
                reader.drain();
            }
            spilt += size > ring.maxRecord ? 1 : 0;
            if (way === 'parts' && size > ring.maxRecord)
            {
                reader.drain();
                assert.ok(reader.parts() - before >= 2, `record ${n} of ${size} bytes in parts`);
            }
        }
        reader.drain();
        assert.equal(reader.read(), sizes.length, `seed ${seed}: every record read`);
        assert.equal(ring.held(), 0);
        assert.equal(ring.figures().cuts, 0);
        assert.ok(spilt > 0, 'records longer than the ring were written');
    }
});

test('a ring aligned to 8: 8-byte elements lie in place in every part of a record several rings'
    + ' long, written and read as a Float64Array', ()=>{
    const memory = createRingMemory({ capacity: 512, align: 8 });
    const ring = openRing(memory);
    assert.equal(ring.align, 8);
    assert.equal(ring.maxRecord, 256 - 8);
    const doubles = new Float64Array(ring.bytes.buffer, ring.bytes.byteOffset,
        ring.capacity / 8);
    const out = ring.record;
    let got = 0;
    let parts = 0;
    /** @param {Uint8Array} bytes @param {number} at @param {number} length */
    const take = (bytes, at, length)=>{
        assert.equal((bytes.byteOffset + at) % 8, 0, 'a part\'s body at a multiple of 8');
        assert.equal(length % 8, 0, 'whole elements');
        const view = new Float64Array(bytes.buffer, bytes.byteOffset + at, length / 8);
        for (let k = 0; k < view.length; k++)
        {
            assert.equal(view[k], got * 0.5, `element ${got}`);
            got++;
        }
        parts++;
    };
    const COUNT = 1000;
    for (let k = 0; k < COUNT;)
    {
        // A record that begins off the start of the buffer: the ring has turned.
        let at = out.reserve(8, (COUNT - k) * 8);
        while (at < 0)
        {
            ring.drainParts(take);
            at = out.reserve(8, (COUNT - k) * 8);
        }
        assert.equal(at % 8, 0);
        const n = out.granted() >>> 3;
        for (let j = 0; j < n; j++)
        {
            doubles[(at >>> 3) + j] = (k + j) * 0.5;
        }
        out.wrote(n * 8);
        k += n;
    }
    out.end();
    ring.drainParts(take);
    assert.equal(got, COUNT);
    assert.ok(parts >= 4, `${parts} parts`);
    const placed = /** @type {SharedArrayBuffer} */ (memory.control.buffer);
    assert.equal(openRing(ringMemoryAt(placed, 0)).align, 8,
        'its alignment read from its layout where it is opened by its place');
    assert.throws(()=>createRingMemory({ capacity: 64, mode: 'bytes', align: 8 }), RangeError);
    assert.throws(()=>createRingMemory({ capacity: 64, align: /** @type {any} */ (2) }),
        RangeError);
});

test('a record built in place where there is room is one record, read where it was built', ()=>{
    const ring = openRing(createRingMemory({ capacity: 1024 }));
    const out = ring.record;
    const at = out.reserve(8);
    ring.bytes.fill(5, at, at + 8);
    out.wrote(8);
    const next = out.reserve(4);
    assert.equal(next, at + 8, 'the record grows where it lies');
    ring.bytes.fill(6, next, next + 4);
    out.wrote(4);
    assert.equal(ring.held(), 0, 'nothing published before the end');
    assert.equal(out.reserve(4, 100), at + 12, 'room for many fields, asked once');
    assert.equal(out.granted(), 100, 'as much as asked where the part has it');
    assert.equal(out.reserve(4, 4000), at + 12);
    assert.equal(out.granted(), ring.maxRecord - 12, 'no more than the longest part');
    assert.throws(()=>out.reserve(8, 4), RangeError, 'less room than the field');
    assert.equal(out.end(), 12);
    let parts = 0;
    ring.drainParts((bytes, from, length, end)=>{
        parts++;
        assert.equal(from, at, 'read where it was built');
        assert.equal(length, 12);
        assert.equal(end, 'last');
    });
    assert.equal(parts, 1);
});

test('a field that finds no room yet keeps the part it grows: once the reader made room, the'
    + ' record is still one part', ()=>{
    const ring = openRing(createRingMemory({ capacity: 256 }));
    const out = ring.record;
    // Two records unread ahead of the start: 64 bytes read, 192 held up to the end.
    ring.write(new Uint8Array(60));
    ring.drain(()=>{});
    ring.write(new Uint8Array(60));
    ring.write(new Uint8Array(124));
    const at = out.reserve(8);
    assert.equal(at, 4, 'the record begins at the start');
    out.wrote(8);
    assert.equal(out.reserve(100), -1, 'no room yet');
    assert.equal(ring.held(), 192, 'the part held is not published for want of room');
    assert.equal(ring.drain(()=>{}), 2);
    assert.equal(out.reserve(100), at + 8, 'the same part grows');
    out.wrote(100);
    out.end();
    /** @type {string[]} */
    const parts = [];
    ring.drainParts((bytes, from, length, end)=>void parts.push(`${end} ${from} ${length}`));
    assert.deepEqual(parts, ['last 4 108']);
});

test('a reader opened in the middle of a record leaves its rest, counted cut, and reads the next',
    ()=>{
        const memory = createRingMemory({ capacity: 256 });
        const ring = openRing(memory);
        ring.record.write(new Uint8Array(ring.maxRecord + 10));
        ring.drainParts(()=>{});
        ring.record.end();
        ring.write(Uint8Array.of(9));
        for (const way of ['whole', 'parts'])
        {
            const late = openRing(memory);
            /** @type {number[]} */
            const got = [];
            if (way === 'whole')
            {
                late.drain(record=>void got.push(record.length));
            }
            else
            {
                late.drainParts((bytes, at, length)=>void got.push(length));
            }
            assert.deepEqual(got, [1], `${way}: the rest left, the next record read`);
            assert.equal(late.figures().cuts, 1);
            if (way === 'whole')
            {
                ring.record.write(new Uint8Array(ring.maxRecord + 10));
                ring.drainParts(()=>{});
                ring.record.end();
                ring.write(Uint8Array.of(9));
            }
        }
    });

test('a first reservation that finds no room begins no record: the ring\'s own may follow', ()=>{
    const ring = openRing(createRingMemory({ capacity: 256 }));
    while (ring.write(new Uint8Array(4)))
    {
        // The ring filled.
    }
    assert.equal(ring.record.reserve(8), -1);
    assert.equal(ring.record.length(), 0);
    assert.throws(()=>ring.record.end(), /no record/);
    ring.drain(()=>{});
    assert.ok(ring.reserve(8) >= 0, 'no record held: a ring reservation is taken');
    ring.commit();
});

test('a field is refused past the longest record, wrote past the room, and an end, a truncate or'
    + ' a ring reservation out of turn', ()=>{
    const ring = openRing(createRingMemory({ capacity: 256 }));
    const out = ring.record;
    assert.throws(()=>out.end(), /no record/);
    assert.throws(()=>out.wrote(1), /no room/);
    for (const length of [out.maxField + 1, -1, 1.5, NaN, /** @type {any} */ ('4')])
    {
        assert.throws(()=>out.reserve(length), RangeError);
    }
    const at = out.reserve(8);
    assert.ok(at >= 0);
    assert.throws(()=>out.wrote(9), RangeError, 'past the room reserved');
    out.wrote(4);
    out.wrote(4);
    assert.throws(()=>out.wrote(1), RangeError, 'the room is spent');
    assert.throws(()=>ring.reserve(4), /record/, 'a ring reservation while a record is open');
    assert.throws(()=>ring.write(Uint8Array.of(1)), /record/);
    assert.throws(()=>out.truncate(9), RangeError, 'past the end');
    out.abandon();
    assert.equal(out.length(), 0);
    assert.equal(ring.reserve(4) >= 0, true, 'the room is the ring\'s again');
    assert.throws(()=>out.reserve(4), /reserved/, 'a record while a ring reservation is held');
    ring.abandon();
});

test('a place in a part already published cannot be written again: offsetOf says so', ()=>{
    const ring = openRing(createRingMemory({ capacity: 256 }));
    const out = ring.record;
    out.reserve(4);
    out.wrote(4);
    assert.equal(out.offsetOf(0) >= 0, true);
    // A run longer than a record: the first part goes out.
    out.write(new Uint8Array(ring.maxRecord));
    assert.equal(out.offsetOf(0), -1, 'its first part is the reader\'s');
    assert.throws(()=>out.truncate(0), RangeError);
    assert.equal(out.offsetOf(out.length()) >= 0, true, 'the end is the writer\'s');
    assert.ok(ring.held() > 0, 'the first part published before the end');
    out.end();
    let total = 0;
    ring.drain(record=>{
        total += record.length;
    });
    assert.equal(total, 4 + ring.maxRecord);
});

test('a record cut - given up after a part went, its writer replaced, or the ring closed under it'
    + ' - is counted and never handed whole; a reader of parts is told', ()=>{
    for (const way of ['whole', 'parts'])
    {
        const memory = createRingMemory({ capacity: 256 });
        const ring = openRing(memory);
        /** @type {string[]} */
        const seen = [];
        const read = ()=>(way === 'whole'
            ? ring.drain(record=>void seen.push(`whole ${record.length}`))
            // A part's length is where the buffer ended; a last part's is the record's.
            : ring.drainParts((bytes, at, length, end)=>void seen.push(end === 'part' ? end
                : `${end} ${length}`)));
        // Given up once a part went: the next record says the first is cut.
        ring.record.write(new Uint8Array(ring.maxRecord + 10));
        ring.record.abandon();
        read();
        ring.write(Uint8Array.of(1, 2));
        read();
        // Its writer replaced mid-record: the new one's first record cuts it.
        ring.record.write(new Uint8Array(ring.maxRecord + 10));
        const other = openRing(memory);
        other.write(Uint8Array.of(3));
        ring.record.abandon();
        read();
        // The ring closed with a record half in.
        ring.record.write(new Uint8Array(ring.maxRecord + 10));
        read();
        ring.close();
        read();
        assert.equal(ring.figures().cuts, 3, `${way}: three records cut`);
        assert.deepEqual(seen, way === 'whole' ? ['whole 2', 'whole 1']
            : ['part', 'cut 0', 'last 2', 'part', 'cut 0', 'last 1', 'part', 'cut 0']);
    }
});

test('a record in parts after one cut is read whole with nothing of the cut one in it', ()=>{
    const ring = openRing(createRingMemory({ capacity: 256 }));
    ring.record.write(runOf(1, 0, ring.maxRecord + 10));
    ring.record.abandon();
    assert.equal(ring.peek(), null, 'the first part gathered, the record not whole');
    ring.record.write(runOf(2, 0, ring.maxRecord + 10));
    /** @type {Uint8Array[]} */
    const got = [];
    ring.drain(record=>void got.push(record.slice()));
    ring.record.end();
    ring.drain(record=>void got.push(record.slice()));
    assert.deepEqual(got, [runOf(2, 0, ring.maxRecord + 10)]);
    assert.equal(ring.figures().cuts, 1);
});

test('a record read whole from parts is gathered in a buffer of its own, counted, and not kept',
    ()=>{
        const ring = openRing(createRingMemory({ capacity: 256 }));
        /** @type {Uint8Array[]} */
        const views = [];
        for (const n of [1, 2])
        {
            ring.record.write(runOf(n, 0, ring.maxRecord + 10 * n));
            ring.drain(record=>void views.push(record));
            ring.record.end();
            ring.drain(record=>void views.push(record));
        }
        ring.write(Uint8Array.of(7));
        ring.drain(()=>{});
        assert.equal(views.length, 2);
        assert.notEqual(views[0].buffer, views[1].buffer, 'no buffer kept for the next record');
        assert.equal(views[0].buffer.byteLength >= views[0].length, true);
        const { cuts, gathered, gatheredBytes, gatheredGrown } = ring.figures();
        assert.deepEqual({ cuts, gathered, gatheredBytes }, { cuts: 0, gathered: 2,
            gatheredBytes: 2 * ring.maxRecord + 30 }, 'a record that went whole is not gathered');
        assert.ok(gatheredGrown >= 2, 'records of no length said: grown as their parts came');
    });

test('a record whose length was said is gathered once, at that length, and must end there', ()=>{
    const ring = openRing(createRingMemory({ capacity: 256 }));
    const out = ring.record;
    const total = 3 * ring.capacity + 5;
    /** @type {Uint8Array[]} */
    const views = [];
    out.expect(total);
    for (let done = 0; done < total;)
    {
        done += out.write(runOf(3, done, total - done));
        ring.drain(record=>void views.push(record));
    }
    assert.ok(out.parts() === 0, 'nothing ended yet');
    out.end();
    assert.ok(out.parts() >= 4, `${out.parts()} parts`);
    ring.drain(record=>void views.push(record));
    assert.equal(views.length, 1);
    assert.deepEqual(views[0], runOf(3, 0, total));
    assert.equal(views[0].buffer.byteLength, total, 'made at the length said');
    assert.equal(ring.figures().gatheredGrown, 0, 'never grown');
    // Read by parts, the length said is in no part.
    /** @type {Uint8Array[]} */
    const parts = [];
    out.expect(total);
    for (let done = 0; done < total;)
    {
        done += out.write(runOf(4, done, total - done));
        ring.drainParts((bytes, at, length)=>void parts.push(bytes.slice(at, at + length)));
    }
    out.end();
    ring.drainParts((bytes, at, length)=>void parts.push(bytes.slice(at, at + length)));
    assert.deepEqual(Uint8Array.from(parts.flatMap(part=>[...part])), runOf(4, 0, total));
    // A record that fits says nothing: one part, read where it was built.
    out.expect(8);
    const at = out.reserve(8);
    out.wrote(8);
    out.end();
    ring.drainParts((bytes, from, length, end)=>{
        assert.deepEqual([from, length, end], [at, 8, 'last']);
    });
    // Past the length said, a reservation throws; short of it, the end does, the record cut.
    out.expect(10);
    out.reserve(8);
    out.wrote(8);
    assert.throws(()=>out.reserve(4), RangeError);
    assert.throws(()=>out.end(), RangeError);
    assert.equal(out.length(), 0, 'given up');
    assert.throws(()=>out.expect(-1), RangeError);
    out.reserve(4);
    assert.throws(()=>out.expect(4), /record begun/);
    out.abandon();
});

test('a part reader and a whole reader do not take over each other\'s record', ()=>{
    const ring = openRing(createRingMemory({ capacity: 256 }));
    ring.record.write(new Uint8Array(ring.maxRecord + 10));
    ring.drainParts(()=>{});
    ring.record.end();
    assert.throws(()=>ring.drain(()=>{}), /parts/);
    ring.drainParts(()=>{});
    ring.record.write(runOf(2, 0, ring.maxRecord + 10));
    assert.equal(ring.peek(), null, 'not whole yet');
    ring.record.end();
    assert.deepEqual(ring.peek(), runOf(2, 0, ring.maxRecord + 10), 'gathered whole');
    assert.deepEqual(ring.peek(), runOf(2, 0, ring.maxRecord + 10),
        'the same record, peeked again');
    assert.throws(()=>ring.drainParts(()=>{}), /whole/);
    ring.release();
    assert.equal(ring.peek(), null);
    assert.equal(ring.held(), 0);
});

test('a close under a record being written ends it with RingClosed, and nothing of it is held',
    ()=>{
        const ring = openRing(createRingMemory({ capacity: 256 }));
        const out = ring.record;
        out.reserve(8);
        out.wrote(8);
        ring.close();
        assert.throws(()=>out.end(), RingClosed);
        assert.equal(out.length(), 0, 'no record left open');
        assert.throws(()=>out.reserve(8), RingClosed);
    });

test('a writer on an event loop waits for room for a field and for a run, and a close ends its'
    + ' wait', async()=>{
    const ring = openRing(createRingMemory({ capacity: 256 }));
    const out = ring.record;
    assert.equal(ring.write(new Uint8Array(ring.maxRecord)), true);
    assert.equal(ring.write(new Uint8Array(ring.maxRecord)), true);
    assert.equal(out.reserve(8), -1, 'full');
    assert.equal(await out.reserveWaitingAsync(8, 5), -1, 'its time ran out');
    const waiting = out.reserveWaitingAsync(8);
    ring.drain(()=>{}, 1);
    const at = await waiting;
    assert.ok(at >= 0);
    assert.equal(ring.drain(()=>{}), 1, 'the other record read; this one is not out yet');
    out.wrote(8);
    const run = runOf(1, 8, 3 * ring.capacity);
    const writing = out.writeWaitingAsync(run);
    /** @type {Uint8Array[]} */
    const parts = [];
    for (let looks = 0; looks < 1000; looks++)
    {
        ring.drainParts((bytes, from, length)=>void parts.push(bytes.slice(from, from + length)));
        if (await Promise.race([writing, new Promise(resolve=>setTimeout(()=>resolve(null), 1))]))
        {
            break;
        }
    }
    assert.equal(await writing, true);
    out.end();
    ring.drainParts((bytes, from, length)=>void parts.push(bytes.slice(from, from + length)));
    const got = new Uint8Array(parts.reduce((sum, part)=>sum + part.length, 0));
    let to = 0;
    for (const part of parts)
    {
        got.set(part, to);
        to += part.length;
    }
    assert.deepEqual(got.subarray(8), run);
    while (ring.write(new Uint8Array(4)))
    {
        // The ring filled, wherever it stands.
    }
    out.write(new Uint8Array(4));
    const ended = out.writeWaitingAsync(new Uint8Array(ring.capacity));
    ring.close();
    await assert.rejects(ended, RingClosed);
});

/**
 * Records of `sizes` written here, blocking, read in a worker `way` - every
 * byte checked there.
 *
 * @param {number} seed @param {'whole' | 'parts'} way
 */
async function acrossThreads(seed, way){
    const next = random(seed);
    const memory = createRingMemory({ capacity: 4096 });
    const ring = openRing(memory);
    const sizes = Array.from({ length: 200 }, ()=>{
        const roll = next();
        return roll < 0.1 ? 0 : Math.floor(next() * (roll < 0.5 ? 512 : 4 * ring.capacity));
    });
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData.ring).then(({ openRing })=>{
            const { sizes, way } = workerData;
            const ring = openRing(workerData.memory);
            const byteOf = ${byteOf.toString()};
            let n = 0;
            let p = 0;
            const fail = text=>{ throw new Error(text); };
            const whole = record=>{
                if (record.length !== sizes[n]) fail('record ' + n + ' of ' + record.length);
                for (let k = 0; k < record.length; k++)
                    if (record[k] !== byteOf(n, k)) fail('record ' + n + ' byte ' + k);
                n++;
            };
            const part = (bytes, at, length, end)=>{
                if (end === 'cut') fail('record ' + n + ' cut');
                for (let k = 0; k < length; k++)
                    if (bytes[at + k] !== byteOf(n, p + k))
                        fail('record ' + n + ' byte ' + (p + k));
                p += length;
                if (end === 'last')
                {
                    if (p !== sizes[n]) fail('record ' + n + ' of ' + p);
                    n++;
                    p = 0;
                }
            };
            while (n < sizes.length)
            {
                const seen = ring.bell.seen();
                const took = way === 'whole' ? ring.drain(whole) : ring.drainParts(part);
                if (took === 0 && ring.bell.wait(seen, 10_000, 0) === 'timed-out')
                    fail('no record came after ' + n);
            }
            parentPort.postMessage({ read: n, cuts: ring.figures().cuts });
        });`, { eval: true, workerData: { ring: new URL('./ring.js', import.meta.url).href,
        memory, sizes, way } });
    const result = new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    });
    result.catch(()=>{});
    try
    {
        for (let n = 0; n < sizes.length; n++)
        {
            writeRecord(ring, n, sizes[n], next, null);
        }
        assert.deepEqual(await result, { read: sizes.length, cuts: 0 });
    }
    finally
    {
        await worker.terminate();
    }
}

test('records several rings long, written by a thread that blocks for room, are read byte for'
    + ' byte in another - whole', { timeout: 30_000 }, ()=>acrossThreads(11, 'whole'));

test('records several rings long, written by a thread that blocks for room, are read byte for'
    + ' byte in another - part by part', { timeout: 30_000 }, ()=>acrossThreads(12, 'parts'));
