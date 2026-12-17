/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The words, their lock and the ring of many writers on one thread: the
 * opening's refusals, each operation against a sequential model in JS and in
 * the guest's wasm alike, the lock's states and the host calls a guest makes,
 * and the ring's order, wrap, abandon, close and layout. The races are in
 * `words.itest.js`.
 */

import { test, asOnAPage } from './test.fixture.js';
import assert from 'node:assert/strict';
import { CannotWait, serveWhileWaiting } from './bell.js';
import { RingClosed, createRingMemory, openRing } from './ring.js';
import { WrongLayout } from './bytes.js';
import { LOCK_FREE, LOCK_HELD, LOCK_SLEEPERS, openWords, openWritersRing,
    wordsBytes } from './words.js';
import { guestOf, mixOf, recordOf } from './words-guest.fixture.js';

const wasmMemory = ()=>new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });

test('words are opened over shared memory, at a multiple of 4, inside it', ()=>{
    const memory = wasmMemory();
    assert.equal(wordsBytes({ count: 3 }), 16, 'three words and the count of waits');
    assert.throws(()=>openWords({ memory: /** @type {any} */ (new ArrayBuffer(64)), at: 0,
        count: 1 }), RangeError);
    assert.throws(()=>openWords({ memory, at: 2, count: 1 }), /not a multiple of 4/);
    assert.throws(()=>openWords({ memory, at: 65536 - 4, count: 1 }), RangeError);
    assert.throws(()=>openWords({ memory, at: 0, count: 0 }), RangeError);
    assert.throws(()=>openWords({ memory, at: 0, count: 1.5 }), RangeError);
    const words = openWords({ memory, at: 65536 - 8, count: 1 });
    assert.equal(words.byteOf(0), 65536 - 8);
    assert.equal(words.sleepsByte, 65536 - 4);
    for (const index of [-1, 1, 0.5, NaN])
    {
        assert.throws(()=>words.load(index), RangeError, `word ${index}`);
        assert.throws(()=>words.or(index, 1), RangeError);
    }
});

test('another opening of the same place is the same words', ()=>{
    const memory = wasmMemory();
    const a = openWords({ memory, at: 128, count: 4 });
    const b = openWords(structuredClone(a.place));
    a.store(2, 7);
    assert.equal(b.load(2), 7);
    assert.equal(new Int32Array(memory.buffer)[32 + 2], 7, 'at its byte of the memory');
});

test('every operation answers what a sequential model does, in JS and in the guest\'s wasm', ()=>{
    const memory = wasmMemory();
    const words = openWords({ memory, at: 64, count: 8 });
    const guest = guestOf(memory, {});
    const model = new Int32Array(8);
    let state = 0x2545f491;
    const next = ()=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state | 0;
    };
    for (let step = 0; step < 20_000; step++)
    {
        const index = (next() >>> 0) % 8;
        const value = next() & ((next() & 1) === 0 ? 0xff : -1);
        const expected = (next() & 1) === 0 ? model[index] : next();
        const op = (next() >>> 0) % 7;
        const inWasm = (next() & 1) === 0;
        const at = words.byteOf(index);
        const was = model[index];
        let answer;
        let wanted;
        switch (op)
        {
            case 0:
                answer = inWasm ? guest.load(at) : words.load(index);
                wanted = was;
                break;
            case 1:
                inWasm ? guest.store(at, value) : words.store(index, value);
                model[index] = value;
                break;
            case 2:
                answer = inWasm ? guest.or(at, value) : words.or(index, value);
                model[index] = was | value;
                wanted = was;
                break;
            case 3:
                answer = inWasm ? guest.and(at, value) : words.and(index, value);
                model[index] = was & value;
                wanted = was;
                break;
            case 4:
                answer = inWasm ? guest.xchg(at, value) : words.xchg(index, value);
                model[index] = value;
                wanted = was;
                break;
            case 5:
                answer = inWasm ? guest.add(at, value) : words.add(index, value);
                model[index] = (was + value) | 0;
                wanted = was;
                break;
            default:
                answer = inWasm ? guest.cmpxchg(at, expected, value)
                    : words.cmpxchg(index, expected, value);
                model[index] = was === expected ? value : was;
                wanted = was;
        }
        assert.equal(answer, wanted, `step ${step}: op ${op} on word ${index}`);
        assert.equal(words.load(index), model[index], `step ${step}: the word after`);
    }
});

test('a wait ends when its word moves, at its deadline, and throws where it may not block',
    async()=>{
        const memory = wasmMemory();
        const words = openWords({ memory, at: 0, count: 2 });
        assert.equal(words.wait(0, 1), 'moved', 'not the value seen: no sleep');
        assert.equal(words.wait(0, 0, 5), 'timed-out');
        assert.equal(await words.waitAsync(0, 0, 5), 'timed-out');
        const moving = words.waitAsync(1, 0, 5000);
        words.store(1, 9);
        assert.equal(words.wake(1), true, 'a wait counted asleep: notified');
        assert.equal(await moving, 'woke');
        assert.equal(words.wake(1), false, 'none asleep: no notify');
        assert.throws(()=>asOnAPage(()=>words.wait(0, 0, 1000)), CannotWait);
        assert.equal(words.view[2], 0, 'a wait that could not be left no count behind');
    });

test('a wait serves the thread\'s hook while it sleeps', ()=>{
    const words = openWords({ memory: wasmMemory(), at: 0, count: 1 });
    let served = 0;
    const unserve = serveWhileWaiting(()=>{
        served++;
        if (served === 3)
        {
            words.store(0, 1);
        }
    });
    try
    {
        assert.equal(words.wait(0, 0, 5000), 'woke', 'slept between turns of the hook');
    }
    finally
    {
        unserve();
    }
    assert.equal(served, 3, 'what it served moved the word, and the wait ended');
});

test('the lock: its three states, by a host\'s compare-exchange and a guest\'s xchg', ()=>{
    const memory = wasmMemory();
    const words = openWords({ memory, at: 0, count: 2 });
    const lock = words.lock(0);
    assert.equal(lock.byte, 0);
    assert.equal(lock.tryTake(), true);
    assert.equal(lock.state(), LOCK_HELD);
    assert.equal(lock.tryTake(), false);
    assert.equal(lock.take(5), false, 'held: the time ran out');
    assert.equal(lock.state(), LOCK_SLEEPERS, 'a taker that waited left its mark');
    lock.release();
    assert.equal(lock.state(), LOCK_FREE);
    assert.throws(()=>lock.release(), /was free/, 'a release of a lock nobody held');
    assert.equal(lock.state(), LOCK_FREE);
    words.store(0, 7);
    assert.throws(()=>lock.release(), /not a lock/);
    assert.equal(words.load(0), 7, 'a word that is no lock is left as it was');
    words.store(0, 0);
    lock.take();
    assert.throws(()=>asOnAPage(()=>lock.take(1000)), CannotWait);
    lock.release();
});

test('a taker asleep on the lock serves the thread\'s hook, and takes it once the hook frees it',
    ()=>{
        const words = openWords({ memory: wasmMemory(), at: 0, count: 1 });
        const lock = words.lock(0);
        lock.take();
        let served = 0;
        const unserve = serveWhileWaiting(()=>{
            if (++served === 3)
            {
                lock.release();
            }
        });
        try
        {
            assert.equal(lock.take(5000), true);
        }
        finally
        {
            unserve();
        }
        assert.equal(served, 3);
        assert.equal(lock.state(), LOCK_SLEEPERS, 'taken by a taker that slept: a release wakes');
        lock.release();
    });

test('a take on the event loop timed out as the lock is given back answers whether it took it',
    async()=>{
        const words = openWords({ memory: wasmMemory(), at: 0, count: 1 });
        const lock = words.lock(0);
        lock.take();
        // Its wait has timed out by the time it is looked at; the release lands
        // between that wait and the take's last exchange.
        const taking = lock.takeAsync(0);
        lock.release();
        const taken = await taking;
        assert.equal(taken, lock.state() !== LOCK_FREE, 'true exactly where it holds it');
        assert.equal(taken, true, 'the last exchange found it free');
        lock.release();
        assert.equal(lock.tryTake(), true);
        lock.release();
        // Held throughout, it is not taken and holds nothing.
        lock.take();
        assert.equal(await lock.takeAsync(0), false);
        assert.equal(lock.state(), LOCK_SLEEPERS);
        lock.release();
        assert.equal(lock.state(), LOCK_FREE);
    });

test('an uncontended guest takes and gives back the lock with no host call', ()=>{
    const memory = wasmMemory();
    const words = openWords({ memory, at: 0, count: 2 });
    const lock = words.lock(0);
    const calls = { contended: 0, wakeOne: 0 };
    const guest = guestOf(memory, {
        contended: ()=>{
            calls.contended++;
            if (!lock.contended(5))
            {
                throw new Error('held');
            }
        },
        wakeOne: ()=>{
            calls.wakeOne++;
            lock.wakeOne();
        },
    });
    guest.section(lock.byte, words.byteOf(1), 100_000);
    assert.equal(words.load(1), 100_000);
    assert.deepEqual(calls, { contended: 0, wakeOne: 0 });
    // A guest that finds the lock held calls the host, which hands it the lock.
    lock.take();
    words.store(0, LOCK_SLEEPERS);
    assert.throws(()=>guest.take(lock.byte), /held/, 'nobody gives it back here');
    assert.equal(calls.contended, 1);
});

test('a guest\'s release that finds sleepers calls the host to wake one', ()=>{
    const memory = wasmMemory();
    const words = openWords({ memory, at: 0, count: 2 });
    const lock = words.lock(0);
    let woken = 0;
    const guest = guestOf(memory, { wakeOne: ()=>{
        woken++;
        lock.wakeOne();
    } });
    guest.take(lock.byte);
    guest.release(lock.byte);
    assert.equal(woken, 0, 'held with no sleeper: no call');
    guest.take(lock.byte);
    words.store(0, LOCK_SLEEPERS);
    guest.release(lock.byte);
    assert.equal(woken, 1);
    assert.equal(lock.state(), LOCK_FREE);
});

/** A ring of many writers in a wasm memory, and a guest over it. @param {number} capacity */
const writersRing = (capacity, align = /** @type {4 | 8} */ (4))=>{
    const memory = new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true });
    const place = createRingMemory({ mode: 'writers', capacity, memory, at: 1024,
        align });
    return { memory, place, ring: openWritersRing(place) };
};

test('records of JS and guest writers are read in the order they were reserved', ()=>{
    const { memory, ring } = writersRing(1024);
    const { read, reserved, closed, bellSleeps, data, capacity } = ring.layout;
    let rooms = 0;
    const guest = guestOf(memory, { room: ()=>{
        rooms++;
        return 0;
    } });
    /** @type {number[]} */
    const order = [];
    let sequence = 0;
    for (let round = 0; round < 300; round++)
    {
        for (let k = 0; k < 4; k++)
        {
            const { tag, length } = recordOf(k & 1, sequence);
            if ((k & 1) === 0)
            {
                const at = ring.reserve(length);
                if (at < 0)
                {
                    break;
                }
                new DataView(ring.bytes.buffer, ring.bytes.byteOffset + at).setInt32(4, tag, true);
                ring.commit();
            }
            else if (guest.write(read, reserved, closed, bellSleeps, data, capacity, length, tag)
                !== 0)
            {
                break;
            }
            order.push(tag);
            sequence++;
        }
        ring.drain(record=>{
            assert.equal(new DataView(record.buffer, record.byteOffset).getInt32(4, true),
                order.shift());
        });
    }
    assert.equal(order.length, 0);
    assert.ok(sequence > 1000 && rooms > 10, 'the ring wrapped and filled many times');
    assert.ok(new Uint8Array(ring.bytes).every(byte=>byte === 0), 'every byte read was zeroed');
});

test('the reader stops at a record reserved and not published, and goes on once it is', ()=>{
    const { place, ring } = writersRing(256);
    const other = openWritersRing(place);
    const first = ring.reserve(4);
    other.write([1, 2, 3]);
    assert.equal(ring.drain(()=>{}), 0, 'the first not published: the second waits behind it');
    assert.equal(ring.stalled(), true);
    ring.bytes.set([9, 9, 9, 9], first);
    ring.commit();
    /** @type {number[][]} */
    const got = [];
    assert.equal(ring.drain(record=>got.push([...record])), 2);
    assert.deepEqual(got, [[9, 9, 9, 9], [1, 2, 3]]);
    assert.equal(ring.stalled(), false);
});

test('a record given up is skipped, and its room comes back', ()=>{
    const { ring } = writersRing(128);
    assert.ok(ring.reserve(20) >= 0);
    ring.abandon();
    ring.abandon();
    ring.write([5]);
    /** @type {number[][]} */
    const got = [];
    assert.equal(ring.drain(record=>got.push([...record])), 1);
    assert.deepEqual(got, [[5]]);
    assert.equal(ring.held(), 0);
});

test('a record whose bytes go while its write waits throws, and the ring goes on past it',
    async()=>{
        for (const way of ['async', 'blocking'])
        {
            const { place, ring } = writersRing(256);
            const other = openWritersRing(place);
            let filled = 0;
            while (ring.write([1, 2, 3, 4, 5, 6, 7, 8]))
            {
                filled++;
            }
            const buffer = new ArrayBuffer(8);
            const record = new Uint8Array(buffer);
            // Its bytes taken from it while it waits for room, then room made: the
            // reservation is had, and the copy into it throws.
            const gone = ()=>{
                structuredClone(buffer, { transfer: [buffer] });
                ring.drain(()=>{}, 1);
            };
            if (way === 'async')
            {
                const writing = ring.writeWaitingAsync(record, 1000);
                gone();
                await assert.rejects(writing, TypeError, `${way}: the copy of a detached record`);
            }
            else
            {
                const unserve = serveWhileWaiting(gone);
                try
                {
                    assert.throws(()=>ring.writeWaiting(record, 1000), TypeError,
                        `${way}: the copy of a detached record`);
                }
                finally
                {
                    unserve();
                }
            }
            assert.equal(ring.drain(()=>{}), filled - 1, `${way}: every record before it read`);
            assert.equal(ring.stalled(), false, `${way}: nothing left unpublished`);
            assert.equal(ring.held(), 0, `${way}: its room given back`);
            assert.equal(other.write([9, 9, 9]), true);
            assert.equal(ring.write([7]), true, `${way}: the opening may reserve again`);
            /** @type {number[][]} */
            const got = [];
            ring.drain(bytes=>got.push([...bytes]));
            assert.deepEqual(got, [[9, 9, 9], [7]], `${way}: the records after it read`);
        }
    });

test('a ring of bodies at multiples of 8 wraps whole', ()=>{
    const { ring } = writersRing(128, 8);
    assert.equal(ring.layout.align, 8);
    let written = 0;
    let read = 0;
    for (let round = 0; round < 200; round++)
    {
        const length = 1 + (round % 37);
        const record = Uint8Array.from({ length }, (_, i)=>(written + i) & 0xff);
        if (ring.write(record))
        {
            written++;
        }
        if (round % 3 === 0)
        {
            ring.drain(got=>{
                assert.equal(got.byteOffset % 8, 0);
                assert.equal(got[0], read & 0xff);
                read++;
            });
        }
    }
    ring.drain(()=>read++);
    assert.equal(read, written);
});

test('lengths outside a record\'s domain and a second reservation are refused', ()=>{
    const { ring } = writersRing(128);
    assert.throws(()=>ring.reserve(0), RangeError, 'a length word of 0 is a record not ready');
    assert.throws(()=>ring.reserve(ring.maxRecord + 1), RangeError);
    assert.throws(()=>ring.waitRoom(0), RangeError);
    assert.throws(()=>ring.commit(), /nothing reserved/);
    ring.reserve(4);
    assert.throws(()=>ring.reserve(4), /reserved again/);
    ring.commit();
});

test('a full ring: a write is refused, a waiting one times out, the guest\'s room trap waits',
    async()=>{
        const { ring } = writersRing(128);
        const record = new Uint8Array(41);
        assert.equal(ring.write(record), true);
        assert.equal(ring.write(record), true);
        assert.equal(ring.write(record), false, 'two of 48 bytes in 128: no room for a third');
        assert.equal(ring.writeWaiting(record, 5), false);
        assert.equal(await ring.writeWaitingAsync(record, 5), false);
        assert.equal(ring.waitRoom(41, 5), false);
        ring.drain(()=>{});
        assert.equal(ring.waitRoom(41, 5), true);
        ring.write(record);
        ring.write(record);
        assert.throws(()=>asOnAPage(()=>ring.waitRoom(41, 1000)), CannotWait);
    });

test('a close: writers refused, the reader reads what came before and its wait ends', async()=>{
    const { memory, ring } = writersRing(256);
    const { read, reserved, closed, bellSleeps, data, capacity } = ring.layout;
    const guest = guestOf(memory, {});
    ring.write([1]);
    ring.close();
    assert.throws(()=>ring.write([2]), RingClosed);
    assert.throws(()=>ring.waitRoom(4), RingClosed);
    assert.equal(guest.write(read, reserved, closed, bellSleeps, data, capacity, 8, 0), -1,
        'the guest looks at the closed word first');
    assert.equal(ring.wait(1000), true);
    assert.equal(await ring.waitAsync(1000), true);
    assert.equal(ring.drain(()=>{}), 1);
    assert.equal(ring.closed(), true);
});

test('a reader asleep is woken by a guest\'s publish through the host\'s trap', async()=>{
    const { memory, ring } = writersRing(256);
    const { read, reserved, closed, bellSleeps, data, capacity } = ring.layout;
    let rung = 0;
    const guest = guestOf(memory, { wakeReader: ()=>{
        rung++;
        ring.wakeReader();
    } });
    const { tag, length } = recordOf(0, 0);
    assert.equal(guest.write(read, reserved, closed, bellSleeps, data, capacity, length, tag), 0);
    assert.equal(rung, 0, 'nobody asleep: no host call');
    ring.drain(()=>{});
    const waiting = ring.waitAsync(5000);
    assert.equal(guest.write(read, reserved, closed, bellSleeps, data, capacity, length, tag), 0);
    assert.equal(rung, 1, 'a wait counted: the guest called the host');
    assert.equal(await waiting, true);
});

test('its layout is where the ring\'s words lie, and the guest\'s record is the JS one\'s', ()=>{
    const { memory, place, ring } = writersRing(256);
    const words = new Int32Array(memory.buffer);
    assert.equal(ring.layout.data, place.data.byteOffset);
    assert.equal(ring.layout.capacity, 256);
    ring.write(new Uint8Array(12));
    assert.equal(words[ring.layout.reserved / 4], 16, 'a head of 4 and a body of 12 reserved');
    ring.close();
    assert.equal(words[ring.layout.closed / 4], 1);
    assert.equal(mixOf(1, 2), Math.imul(3, 0x9e3779b1 | 0) & 0x3fffffff);
});

test('a ring of many writers is no ring of one, and the other way round', ()=>{
    const place = createRingMemory({ mode: 'writers', capacity: 256 });
    assert.throws(()=>openRing(place), WrongLayout);
    assert.throws(()=>openWritersRing(createRingMemory({ capacity: 256 })), WrongLayout);
    assert.throws(()=>createRingMemory({ mode: /** @type {any} */ ('other'), capacity: 64 }),
        RangeError);
});
