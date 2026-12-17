/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createRingMemory, openRing } from './ring.js';
import { createDoorbell } from './bell.js';

/**
 * Two rings between an engine thread and a graphics thread: commands (A, engine to
 * graphics) whose room bell is the engine's doorbell, and answers (B, graphics to
 * engine) that ring the same doorbell. A wait for room in A that reads B wakes on
 * room freed in A and on an answer written to B alike.
 */
const pair = ()=>{
    const engine = createDoorbell();
    return { engine, a: createRingMemory({ capacity: 1024, roomBell: engine }),
        b: createRingMemory({ capacity: 1024, bell: engine }) };
};

const SIZE = 96;

/** A record of `SIZE` bytes saying `n` in its first word. @param {number} n */
const recordOf = n=>{
    const record = new Uint8Array(SIZE);
    new DataView(record.buffer).setUint32(0, n, true);
    return record;
};

/**
 * Writes records saying `from` up into `ring` until one more, and `leave` bytes past it,
 * would not fit: how many.
 *
 * @param {import('./ring.js').Ring} ring @param {number} from @param {number} [leave]
 */
const fill = (ring, from, leave = 0)=>{
    let n = from;
    while (ring.reserve(SIZE + leave) >= 0)
    {
        ring.abandon();
        ring.write(recordOf(n++));
    }
    return n - from;
};

/** The worker writing commands, waiting for room in A while it reads B. */
const ENGINE = `
    const { workerData: d, parentPort } = require('node:worker_threads');
    const EARLY = ${0xf0000000};
    Promise.all([import(d.ring), import(d.bell)]).then(([R, B])=>{
        const a = R.openRing(d.a);
        const b = R.openRing(d.b);
        const engine = B.openDoorbell(d.engine);
        let answers = 0;
        let next = 0;
        let disorder = 0;
        let served = 0;
        let hooked = 0;
        const readB = ()=>{
            served++;
            answers += b.drain(record=>{
                const n = new DataView(record.buffer, record.byteOffset).getUint32(0, true);
                // Those B held before the commands answer none of them.
                if (n < EARLY)
                {
                    disorder += n === next ? 0 : 1;
                    next = n + 1;
                }
            });
        };
        if (d.hook)
        {
            B.serveWhileWaiting(()=>{ hooked++; }, { sliceMs: 1 });
        }
        const options = { serve: readB };
        const command = new Uint8Array(d.size);
        const view = new DataView(command.buffer);
        const started = performance.now();
        const go = new Int32Array(d.go);
        Atomics.store(go, 0, 1);
        Atomics.notify(go, 0);
        for (let n = d.from; n < d.from + d.count; n++)
        {
            view.setUint32(0, n, true);
            if (n % 2 === 0)
            {
                if (!a.writeWaiting(command, Infinity, options))
                {
                    throw new Error('timed out');
                }
            }
            else
            {
                a.record.hold();
                const at = a.record.reserveWaiting(d.size, Infinity, d.size, options);
                a.bytes.set(command, at);
                a.record.wrote(d.size);
                a.record.end();
            }
        }
        const servedWriting = served;
        const waitedMs = performance.now() - started;
        while (answers < d.answers)
        {
            const seen = engine.seen();
            readB();
            if (answers < d.answers)
            {
                engine.wait(seen);
            }
        }
        parentPort.postMessage({ answers, disorder, servedWriting, hooked, waitedMs });
    });`;

/** The worker reading commands, each answered into B by a plain blocking write. */
const GRAPHICS = `
    const { workerData: d, parentPort } = require('node:worker_threads');
    import(d.ring).then(R=>{
        const a = R.openRing(d.a);
        const b = R.openRing(d.b);
        if (d.lateMs > 0)
        {
            // Late from when the engine begins to write, whenever each thread started.
            const go = new Int32Array(d.go);
            Atomics.wait(go, 0, 0);
            Atomics.wait(go, 1, 0, d.lateMs);
        }
        let taken = 0;
        while (taken < d.commands)
        {
            const seen = a.bell.seen();
            const got = a.drain(record=>{
                taken++;
                if (d.answer && !b.writeWaiting(record, Infinity))
                {
                    throw new Error('timed out');
                }
            });
            if (got === 0)
            {
                a.bell.wait(seen);
            }
        }
        parentPort.postMessage({ taken });
    });`;

/**
 * Both workers run on `data`; what each posted, or null where neither had finished by
 * `watchMs`: both stopped, so a deadlock fails the test then and never hangs it.
 *
 * @param {any} data @param {number} watchMs
 */
const run = async(data, watchMs)=>{
    const urls = { ring: new URL('./ring.js', import.meta.url).href,
        bell: new URL('./bell.js', import.meta.url).href, go: new SharedArrayBuffer(8) };
    const workers = [ENGINE, GRAPHICS].map(source=>new Worker(source,
        { eval: true, workerData: { ...urls, ...data } }));
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let watch;
    try
    {
        const done = Promise.all(workers.map(worker=>new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        })));
        const stopped = new Promise(resolve=>{
            watch = setTimeout(()=>resolve(null), watchMs);
        });
        return /** @type {any[] | null} */ (await Promise.race([done, stopped]));
    }
    finally
    {
        clearTimeout(watch);
        await Promise.all(workers.map(worker=>worker.terminate()));
    }
};

test('a wait for room in one ring that serves another, on the same thread, ends a cycle of'
    + ' two writers each waiting on the other, woken by the events themselves', async()=>{
    const { engine, a, b } = pair();
    const ringA = openRing(a);
    const ringB = openRing(b);
    // B full of answers nobody asked for; A full but for one command.
    const early = fill(ringB, 0xf0000000);
    const before = fill(ringA, 0, SIZE + 8);
    const count = 3000;
    const posted = await run({ a, b, engine, size: SIZE, from: before, count,
        answers: early + before + count, commands: before + count, answer: true, lateMs: 0,
        hook: false }, 5000);
    assert.ok(posted !== null, 'both threads finished: no deadlock, no timeout reached');
    const [{ answers, disorder, servedWriting }, { taken }] = posted;
    assert.equal(taken, before + count, 'every command read');
    assert.equal(answers, early + before + count, 'every answer read');
    assert.equal(disorder, 0, 'the answers in the order of their commands');
    assert.ok(servedWriting > 0, 'B served while the engine waited for room in A');
});

test('a wait for room that serves sleeps until an event rings its bell, not a timer', async()=>{
    const { engine, a, b } = pair();
    const before = fill(openRing(a), 0);
    // The graphics thread starts reading 300 ms late, and answers nothing.
    const posted = await run({ a, b, engine, size: SIZE, from: before, count: 1,
        answers: 0, commands: before + 1, answer: false, lateMs: 300,
        hook: false }, 5000);
    assert.ok(posted !== null, 'finished');
    const [{ servedWriting, waitedMs }] = posted;
    assert.ok(waitedMs >= 250, `the wait lasted until the reader came (${waitedMs} ms)`);
    // A turn a millisecond would have served it some 300 times.
    assert.ok(servedWriting >= 1 && servedWriting <= 3,
        `served before it slept, and ${servedWriting} times in ${waitedMs} ms`);
});

test('a wait for room that serves, on a thread with a hook of its own, serves both before'
    + ' each sleep, its sleeps bounded by the hook\'s slice', async()=>{
    const { engine, a, b } = pair();
    const before = fill(openRing(a), 0);
    const posted = await run({ a, b, engine, size: SIZE, from: before, count: 1,
        answers: 0, commands: before + 1, answer: false, lateMs: 300,
        hook: true }, 5000);
    assert.ok(posted !== null, 'finished');
    const [{ servedWriting, hooked, waitedMs }] = posted;
    assert.ok(waitedMs >= 250, `the wait lasted until the reader came (${waitedMs} ms)`);
    assert.ok(hooked >= 50, `the thread's hook ran in slices of 1 ms (${hooked} times)`);
    assert.ok(Math.abs(servedWriting - hooked) <= 2,
        `the wait's server beside it each turn (${servedWriting} and ${hooked})`);
});

test('a wait for room that serves on a ring with no room bell is refused, said', ()=>{
    const ring = openRing(createRingMemory({ capacity: 1024 }));
    const options = { serve: ()=>{} };
    assert.throws(()=>ring.writeWaiting(new Uint8Array(8), 0, options), /roomBell/);
    assert.throws(()=>ring.record.reserveWaiting(8, 0, 8, options), /roomBell/);
    const served = openRing(createRingMemory({ capacity: 1024, roomBell: createDoorbell() }));
    assert.throws(()=>served.reserveWaiting(8, 0, /** @type {any} */ ({ serve: 1 })),
        TypeError);
});

test('a wait for room given what it serves by its 2.0 name before it, whileWaiting, refuses it'
    + ' naming serve, on every wait for room', ()=>{
    const ring = openRing(createRingMemory({ capacity: 1024, roomBell: createDoorbell() }));
    const old = /** @type {any} */ ({ whileWaiting: ()=>{} });
    assert.throws(()=>ring.reserveWaiting(8, 0, old), /\{ serve \}/);
    assert.throws(()=>ring.writeWaiting(new Uint8Array(8), 0, old), /\{ serve \}/);
    assert.throws(()=>ring.record.reserveWaiting(8, 0, 8, old), /\{ serve \}/);
    assert.throws(()=>ring.record.writeWaiting(new Uint8Array(8), 0, old), /\{ serve \}/);
});

test('a wait for room that serves ends at the close, RingClosed, and gives back the want', ()=>{
    const memory = createRingMemory({ capacity: 1024, roomBell: createDoorbell() });
    const ring = openRing(memory);
    fill(ring, 0);
    let served = 0;
    const options = { serve: ()=>{
        if (++served === 1)
        {
            ring.close();
        }
    } };
    assert.throws(()=>ring.writeWaiting(recordOf(1), 2000, options), { name: 'RingClosed' });
    assert.equal(served, 1, 'woken by the close the server made, not by its time');
    // The want's word (`ROOM_WANTED`), as it was before the wait.
    assert.equal(Atomics.load(memory.control, 7), 0, 'room no longer wanted');
});

test('a wait for room takes the time its server took off its sleep', ()=>{
    const ring = openRing(createRingMemory({ capacity: 1024, roomBell: createDoorbell() }));
    fill(ring, 0);
    const busy = new Int32Array(new SharedArrayBuffer(4));
    // A server of 200 ms in a wait of 150: the wait's time is gone once it has run. A wait
    // that did not count it ends 150 ms later; the bound lies halfway, past a busy runner's
    // jitter (a bound 30 ms past the server failed a CI Mac by 0.2 ms).
    const options = { serve: ()=>{ Atomics.wait(busy, 0, 0, 200); } };
    const started = performance.now();
    assert.equal(ring.reserveWaiting(SIZE, 150, options), -1, 'no room came');
    const tookMs = performance.now() - started;
    assert.ok(tookMs < 200 + 75, `it ended as its server did, not a timeout later (${tookMs} ms)`);
});
