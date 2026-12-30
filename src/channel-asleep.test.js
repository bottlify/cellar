/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A channel's request wakes the thread that serves it out of a wait for something else: two
 * threads, one asleep for what the other gives only once it was answered some thousand times.
 */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { replacing, test } from './test.fixture.js';
import { SLEEPS_ON_WORD, channelBytes, createChannel, openClient, openServer } from './channel.js';
import { createDoorbell, openDoorbell, serveWhileWaiting } from './bell.js';
import { createRingMemory, openRing, ringBytes } from './ring.js';
import { createLinkMemory, linkBytes, openLink } from './link.js';
import { createMemory } from './memory.js';

const ASKS = 4000;
const SHAPE = { slots: 4, slotBytes: 64 };

/**
 * A worker that asks `ASKS` times over `asks`, then runs `ends` (with `import`ed `channel`, `ring`
 * and `bell`), and says how long each took.
 *
 * @param {Uint8Array} asks @param {string} ends @param {Record<string, unknown>} data
 */
const asker = (asks, ends, data)=>new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { asks, base, ...data } = workerData;
    const of = name=>import(new URL(name + '.js', base).href);
    Promise.all([of('channel'), of('ring'), of('bell')]).then(([channel, ring, bell])=>{
        const client = channel.openClient(asks);
        const took = [];
        for (let n = 0; n < ${ASKS}; n++)
        {
            const from = performance.now();
            client.ask(new Uint8Array([n]));
            took.push(performance.now() - from);
        }
        ${ends}
        parentPort.postMessage(took);
    });`, { eval: true, workerData: { asks, base: import.meta.url, ...data } });

test('asks to a thread asleep for a ring\'s room, for its bell, and for a doorbell, over buffers of'
    + ' one memory made before and after it grew: each wakes it', async()=>{
    const run = await createMemory({ memory: { hot: 32 << 20 }, threads: 4 });
    const at = run.place(ringBytes({ capacity: 256 }));
    const calls = createRingMemory({ capacity: 256, memory: run.memory, at });
    const doorbell = createDoorbell({ memory: run.memory, at: run.place(64) });
    const ring = openRing(calls);
    const bell = openDoorbell(doorbell);
    while (ring.write(new Uint8Array(100)))
    {
        // Filled.
    }
    /** @type {[string, string, () => unknown][]} */
    const waits = [
        ['a ring\'s room', 'ring.openRing(data.calls).drain(()=>{});',
            ()=>ring.writeWaiting(new Uint8Array(100), 30_000)],
        ['a doorbell', 'bell.openDoorbell(data.doorbell).ring();',
            ()=>bell.wait(bell.seen(), 30_000) !== 'timed-out'],
    ];
    for (const [what, ends, wait] of waits)
    {
        const asks = createChannel({ ...SHAPE, memory: run.memory,
            at: run.place(channelBytes(SHAPE)) });
        const server = openServer(asks);
        let answered = 0;
        const unserve = serveWhileWaiting(()=>{
            server.serve(request=>{
                answered++;
                return request;
            }, { timeoutMs: 0 });
        });
        const worker = asker(new Uint8Array(run.memory.buffer, asks.byteOffset, asks.length), ends,
            { calls, doorbell });
        const said = once(worker, 'message');
        // Woken by each ask's look of its own accord, it answers them all inside one wait.
        assert.equal(wait(), true, what);
        assert.equal(answered, ASKS);
        const [took] = await said;
        await worker.terminate();
        const slept = took.filter((/** @type {number} */ ms)=>ms > 0.5).length;
        // A slice each, 1.1 ms, before; now those alone whose thread had no core.
        assert.ok(slept < ASKS / 20, `${what}: ${slept} of ${ASKS} asks waited a slice`);
        assert.equal(Atomics.load(new Int32Array(asks.buffer, asks.byteOffset), SLEEPS_ON_WORD), 0,
            'awake');
        unserve();
        server.close();
    }
    run.close();
});

test('a serving end writes nothing in its channel\'s memory once the client is said finished,'
    + ' closed by the client alone', async()=>{
    const memory = new SharedArrayBuffer(channelBytes(SHAPE) + 64);
    const asks = createChannel({ ...SHAPE, memory, at: 0 });
    const bell = openDoorbell(createDoorbell({ memory, at: channelBytes(SHAPE) }));
    const server = openServer(asks);
    const client = openClient(asks);
    client.close();
    assert.equal(await server.clientFinished(), true);
    // Another's from here on, whose bytes no wait of this thread's may touch.
    asks.fill(7);
    const seen = new Set();
    const unserve = serveWhileWaiting(()=>void asks.forEach((byte, at)=>byte !== 7
        && seen.add(at)));
    bell.wait(bell.seen(), 20, 0);
    unserve();
    server.close();
    asks.forEach((byte, at)=>byte !== 7 && seen.add(at));
    assert.deepEqual([...seen], []);
});

test('a range given back is written by no wait of its giver\'s, though a bell in it is served'
    + ' yet: a run of pages, a small one, a worker\'s link', async t=>{
    const run = await createMemory({ memory: { hot: 32 << 20 }, threads: 4 });
    const bell = openDoorbell(createDoorbell({ memory: run.memory, at: run.place(64) }));
    const module = JSON.stringify(new URL('./memory.js', import.meta.url).href);
    const worker = new Worker(`import(${module})
        .then(async({ joined })=>(await joined()).parent.serve());`, { eval: true });
    t.after(()=>worker.terminate());
    const { link } = await run.attach(worker);
    const serving = link.serve().catch(()=>{});
    const linked = /** @type {{ index: number }} */ (link.bell.memory);
    const large = run.place(100_000);
    const small = run.place(64);
    /** @type {[string, any, () => unknown][]} */
    const ranges = [
        ['a run', createDoorbell({ memory: run.memory, at: large + 512 }), ()=>run.give(large)],
        ['a small range', createDoorbell({ memory: run.memory, at: small }), ()=>run.give(small)],
        ['a link', linked, ()=>run.end(worker)],
    ];
    for (const [what, served, gives] of ranges)
    {
        const unserve = serveWhileWaiting(()=>{}, { bell: served });
        await gives();
        const words = new Int32Array(run.memory.buffer, served.index * 4, 4);
        const was = [...words];
        /** @type {string[]} */
        const seen = [];
        const real = Atomics.wait;
        replacing(Atomics, 'wait', (/** @type {[any, number, any, number?]} */ ...args)=>{
            seen.push(words.join());
            return real(...args);
        }, ()=>bell.wait(bell.seen(), 20, 0));
        unserve();
        assert.ok(seen.length > 1);
        assert.deepEqual([...new Set([...seen, words.join()])], [was.join()], what);
    }
    await serving;
    run.close();
});

test('where a thread sleeps is told while a wait serves alone, and no more once its channel is'
    + ' closed or dropped', ()=>{
    const memory = new SharedArrayBuffer(channelBytes(SHAPE) + 64);
    const asks = createChannel({ ...SHAPE, memory, at: 0 });
    const word = new Int32Array(memory);
    const said = ()=>Atomics.load(word, SLEEPS_ON_WORD);
    const bell = openDoorbell(createDoorbell({ memory, at: channelBytes(SHAPE) }));
    const server = openServer(asks);
    /** What the word says as the thread goes to sleep. @param {() => void} wait */
    const asleep = wait=>{
        /** @type {Set<number>} */
        const seen = new Set();
        const real = Atomics.wait;
        replacing(Atomics, 'wait', (/** @type {[any, number, any, number?]} */ ...args)=>{
            // No sleep but the look whether this thread may.
            args[3] !== 0 && seen.add(said());
            return real(...args);
        }, wait);
        assert.equal(said(), 0, 'awake');
        return [...seen];
    };
    const waits = ()=>void bell.wait(bell.seen(), 60, 0);
    // Nobody serves in this thread's waits: a wake would serve nobody.
    assert.deepEqual(asleep(waits), [0]);
    const place = channelBytes(SHAPE) / 4 + 1;
    let turns = 0;
    let unserve = serveWhileWaiting(()=>{
        // At its turn; a wait inside one serves nobody, and leaves what the outer said.
        assert.equal(said(), -1);
        turns++ === 0 && bell.wait(bell.seen(), 1);
        assert.equal(said(), -1);
    });
    assert.deepEqual(asleep(waits), [-1, place]);
    unserve();
    // One in another memory names no place of this one.
    unserve = serveWhileWaiting(()=>{});
    const other = openDoorbell(createDoorbell());
    assert.deepEqual(asleep(()=>void other.wait(other.seen(), 60, 0)), [0]);
    server.close();
    word.fill(7);
    bell.wait(bell.seen(), 3);
    assert.ok(word.subarray(0, channelBytes(SHAPE) / 4).every(one=>one === 7), 'nothing written');
    unserve();
});

test('asked something as it serves, a thread takes another turn before it sleeps', ()=>{
    const memory = new SharedArrayBuffer(channelBytes(SHAPE) + 64);
    const asks = createChannel({ ...SHAPE, memory, at: 0 });
    const server = openServer(asks);
    const bell = openDoorbell(createDoorbell({ memory, at: channelBytes(SHAPE) }));
    const word = new Int32Array(memory);
    let turns = 0;
    const unserve = serveWhileWaiting(()=>{
        // What a request of another thread does between the turn's look and the turn's end.
        turns++ === 0 && Atomics.compareExchange(word, SLEEPS_ON_WORD, -1, -2);
    }, { sliceMs: 1000 });
    bell.wait(bell.seen(), 200, 0);
    assert.equal(turns, 2);
    unserve();
    server.close();
});

test('a link\'s asks wake the thread that serves it out of a wait for a ring\'s room, where its'
    + ' bell was named; servers of one doorbell say it once, till the last goes', async()=>{
    const run = await createMemory({ memory: { hot: 32 << 20 }, threads: 4 });
    const doorbell = createDoorbell({ memory: run.memory, at: run.place(64) });
    const { a, b } = createLinkMemory({ words: 2, memory: run.memory,
        at: run.place(linkBytes({ words: 2 })), bellA: doorbell });
    let answered = 0;
    const link = openLink(a, { t: { add: (/** @type {number} */ x)=>{
        answered++;
        return x + 1;
    } } });
    const unserve = serveWhileWaiting(()=>{
        link.pump();
    }, { bell: link.bell.memory });
    const second = serveWhileWaiting(()=>{}, { bell: doorbell });
    const calls = createRingMemory({ capacity: 256, memory: run.memory,
        at: run.place(ringBytes({ capacity: 256 })) });
    const ring = openRing(calls);
    while (ring.write(new Uint8Array(100)))
    {
        // Filled.
    }
    second();
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        const of = name=>import(new URL(name + '.js', workerData.base).href);
        Promise.all([of('link'), of('ring')]).then(([{ openLink }, { openRing }])=>{
            const link = openLink(workerData.b, {});
            const took = [];
            for (let n = 0; n < ${ASKS}; n++)
            {
                const from = performance.now();
                link.ask('t', 'add', [n]);
                took.push(performance.now() - from);
            }
            openRing(workerData.calls).drain(()=>{});
            parentPort.postMessage(took);
        });`, { eval: true, workerData: { b, calls, base: import.meta.url } });
    const said = once(worker, 'message');
    assert.equal(ring.writeWaiting(new Uint8Array(100), 30_000), true);
    assert.equal(answered, ASKS);
    const [took] = await said;
    await worker.terminate();
    const slept = took.filter((/** @type {number} */ ms)=>ms > 0.5).length;
    assert.ok(slept < ASKS / 20, `${slept} of ${ASKS} asks waited a slice`);
    unserve();
    assert.equal(Atomics.load(new Int32Array(doorbell.buffer), doorbell.index + 2), 0);
    run.close();
});

test('two words a host laid out as a doorbell have nothing past them read or written, rung and'
    + ' served by, where one made has', ()=>{
    for (const made of [true, false])
    {
        const memory = new SharedArrayBuffer(128);
        const words = new Int32Array(memory);
        const memoryOf = made ? createDoorbell({ memory, at: 0 }) : { buffer: memory, index: 0 };
        made || words.fill(30_001, 2);
        const bell = openDoorbell(memoryOf);
        /** @type {number[]} */
        const third = [];
        let turns = 0;
        const unserve = serveWhileWaiting(()=>{
            turns++;
            third.push(words[2]);
        }, { bell: memoryOf });
        const other = openDoorbell({ buffer: memory, index: 16 });
        bell.ring();
        other.wait(other.seen(), 50, 0);
        bell.ring();
        other.wait(other.seen(), 50, 0);
        unserve();
        assert.equal(turns, 2);
        assert.deepEqual(third, made ? [-1, -1] : [30_001, 30_001]);
        assert.ok(made || words.subarray(2, 16).every(word=>word === 30_001), 'the host\'s');
    }
});

test('a server that takes itself away inside its turn leaves nothing said in its doorbell', ()=>{
    const memory = new SharedArrayBuffer(128);
    const doorbell = createDoorbell({ memory, at: 0 });
    const words = new Int32Array(memory);
    const bell = openDoorbell(doorbell);
    const other = openDoorbell(createDoorbell({ memory, at: 64 }));
    let turns = 0;
    const unserve = serveWhileWaiting(()=>{
        turns++;
        // Counted among the sleepers, whose word is all that a ring looks at.
        assert.deepEqual([words[1], words[2]], [1, -1]);
        unserve();
        assert.deepEqual([words[1], words[2]], [0, 0]);
    }, { bell: doorbell });
    bell.ring();
    other.wait(other.seen(), 50, 0);
    assert.equal(turns, 1);
    assert.deepEqual([words[1], words[2]], [0, 0]);
});

test('an ask of a thread that says it sleeps where it does not wait long to wake it', ()=>{
    const asks = createChannel(SHAPE);
    const client = openClient(asks);
    const word = new Int32Array(asks.buffer);
    for (const at of [1000, 1, 2 ** 30])
    {
        // Gone between its word and its sleep, on a word past the buffer, on another's.
        Atomics.store(word, SLEEPS_ON_WORD, at);
        const from = performance.now();
        client.call(new Uint8Array(4)).catch(()=>{});
        assert.ok(performance.now() - from < 20);
    }
    client.close();
});
