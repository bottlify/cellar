/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { replacing, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { BELLS, CLOSED_WORD, COUNTS, ChannelClosed, ChannelFailed, ChannelNotAnswered,
    ChannelNotSent,
    createChannel, openClient, openServer } from './channel.js';
import { CannotWait } from './bell.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { openIdentities } from './identity.js';
import { tableOf } from './identity.fixture.js';

/** A handler answering each request with its bytes reversed. @param {Uint8Array} request */
const reversed = request=>request.slice().reverse();

test('a call is answered in order, read where the answer lies', async()=>{
    const memory = createChannel({ slots: 4, slotBytes: 64 });
    const client = openClient(memory);
    const server = openServer(memory);
    /** @type {boolean[]} */
    const inPlace = [];
    const answers = [1, 2, 3].map(n=>client.call([n, n + 1, n + 2], {
        read: answer=>{
            inPlace.push(answer.buffer === memory.buffer);
            return [...answer];
        },
    }));
    assert.equal(server.waiting(), 3);
    /** @type {boolean[]} */
    const requestsInPlace = [];
    assert.equal(server.serve(request=>{
        requestsInPlace.push(request.buffer === memory.buffer);
        return reversed(request);
    }, { timeoutMs: 0 }), 3);
    assert.deepEqual(await Promise.all(answers), [[3, 2, 1], [4, 3, 2], [5, 4, 3]]);
    assert.deepEqual(inPlace, [true, true, true], 'answers read in the channel, not copied out');
    assert.deepEqual(requestsInPlace, [true, true, true], 'requests read in the channel too');
    assert.equal(client.out(), 0);
});

test('no more calls go out than there are slots: the next waits for an answer', async()=>{
    const memory = createChannel({ slots: 2, slotBytes: 8 });
    const client = openClient(memory);
    const server = openServer(memory);
    const answers = [1, 2, 3].map(n=>client.call([n]));
    /** Until `count` wait to be served, however long the machine takes: no more is a failure. @param {number} count */
    const waitingFor = async count=>{
        for (const until = performance.now() + 10000; server.waiting() < count
            && performance.now() < until;)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        return server.waiting();
    };
    assert.equal(await waitingFor(2), 2, 'two in their slots');
    await new Promise(resolve=>setTimeout(resolve, 5));
    assert.equal(server.waiting(), 2, 'the third waits for room');
    server.serve(request=>[request[0] * 10], { timeoutMs: 0 });
    assert.equal(await waitingFor(1), 1, 'an answer read made room for it');
    server.serve(request=>[request[0] * 10], { timeoutMs: 0 });
    assert.deepEqual((await Promise.all(answers)).map(answer=>[...answer]), [[10], [20], [30]]);
});

test('a slot wraps past its count many times and past 2^32 requests', async()=>{
    const memory = createChannel({ slots: 4, slotBytes: 4 });
    // Both counters near the wrap, as a channel that ran long has them.
    const words = new Int32Array(memory.buffer, memory.byteOffset, memory.byteLength / 4);
    for (const counter of COUNTS)
    {
        words[counter] = -5;
    }
    const client = openClient(memory);
    const server = openServer(memory);
    for (let n = 0; n < 40; n++)
    {
        const answer = client.call([n & 255, n >>> 8]);
        server.serve(request=>[request[0], request[1], 7], { timeoutMs: 0 });
        assert.deepEqual([...await answer], [n & 255, n >>> 8, 7]);
    }
});

test('an empty answer, an empty request, a request too large', async()=>{
    const memory = createChannel({ slots: 1, slotBytes: 3 });
    const client = openClient(memory);
    const server = openServer(memory);
    const answer = client.call([]);
    server.serve(request=>{
        assert.equal(request.length, 0);
    }, { timeoutMs: 0 });
    assert.equal((await answer).length, 0);
    await assert.rejects(client.call([1, 2, 3, 4]), RangeError);
    assert.throws(()=>client.ask([1, 2, 3, 4]), RangeError);
    assert.equal(server.waiting(), 0, 'a request refused is not sent');
    assert.equal(client.out(), 0, 'nor waits for an answer');
    const next = client.call([5]);
    server.serve(request=>[request[0] + 1], { timeoutMs: 0 });
    assert.deepEqual([...await next], [6], 'the next request gets its own answer');
});

test('a request too large is refused at once, with the slots full, before it is copied or waits',
    async()=>{
        const memory = createChannel({ slots: 1, slotBytes: 3 });
        const client = openClient(memory);
        const server = openServer(memory);
        const first = client.call([1]);
        const started = performance.now();
        assert.throws(()=>client.ask([1, 2, 3, 4], { timeoutMs: 2000 }), RangeError);
        assert.ok(performance.now() - started < 1000, 'not after waiting for a slot');
        server.serve(request=>[request[0]], { timeoutMs: 0 });
        assert.deepEqual([...await first], [1]);
    });

test('serve with nothing waiting answers nothing within its timeout', ()=>{
    const memory = createChannel();
    assert.equal(openServer(memory).serve(reversed, { timeoutMs: 5 }), 0);
});

test('an ask not answered in time throws; its answer, when it comes, is dropped', async()=>{
    const memory = createChannel({ slots: 2, slotBytes: 4 });
    const client = openClient(memory);
    const server = openServer(memory);
    assert.throws(()=>client.ask([1], { timeoutMs: 5 }), /ask not answered in 5 ms/);
    server.serve(()=>[9], { timeoutMs: 0 });
    const next = client.call([2]);
    server.serve(request=>[request[0]], { timeoutMs: 0 });
    assert.deepEqual([...await next], [2],
        'the late answer went to nobody, the next to its caller');
});

test('closing ends every wait on either side', async()=>{
    const memory = createChannel();
    const client = openClient(memory);
    const server = openServer(memory);
    const pending = client.call([1]);
    client.close();
    await assert.rejects(pending, ChannelClosed);
    assert.equal(server.closed(), true);
    assert.equal(server.serve(reversed), 1, 'what was asked before is still answered');
    assert.throws(()=>server.serve(reversed), ChannelClosed);

    const idle = createChannel();
    const serving = openServer(idle).serveAsync(reversed);
    openClient(idle).close();
    await assert.rejects(serving, ChannelClosed);
});

test('the client leaves reusable memory only after the last sleeping call wakes', async()=>{
    const memory = createChannel();
    const client = openClient(memory);
    const server = openServer(memory);
    const done = server.clientFinished();
    const pending = client.call([1]);
    client.close();
    await assert.rejects(pending, ChannelClosed);
    assert.equal(await done, true);
    memory.fill(7);
    client.close();
    assert.throws(()=>client.ask([2]), ChannelClosed);
    await assert.rejects(client.call([3]), ChannelClosed);
    await Promise.resolve();
    assert.ok(memory.every(byte=>byte === 7));
});

test('closing from a synchronous reader finishes after its last read', async()=>{
    const memory = createChannel();
    const server = openServer(memory);
    const client = openClient(memory);
    const serving = server.serveAsync(reversed);
    const done = server.clientFinished();
    const byte = client.ask([4], { read: answer=>{
        client.close();
        return answer[0];
    } });
    assert.equal(byte, 4);
    await serving.catch(error=>assert.ok(error instanceof ChannelClosed));
    assert.equal(await done, true);
});

test('a server can stop waiting for a client that never opened', async()=>{
    const server = openServer(createChannel());
    const done = server.clientFinished();
    server.close();
    assert.equal(await done, false);
});

test('a reader that throws fails its own call alone', async()=>{
    const memory = createChannel({ slots: 2, slotBytes: 4 });
    const client = openClient(memory);
    const server = openServer(memory);
    const bad = client.call([1], {
        read: ()=>{
            throw new Error('unreadable');
        },
    });
    const good = client.call([2]);
    server.serve(reversed, { timeoutMs: 0 });
    await assert.rejects(bad, /unreadable/);
    assert.deepEqual([...await good], [2]);
});

test('a close moves the bells both sides sleep on: a wait that looked before the close and'
    + ' sleeps after it ends at once', ()=>{
    // Each side sleeps on its bell; a close that only notified would leave
    // one that looked at the closed word just before it asleep for its time.
    for (const closing of ['client', 'server'])
    {
        const memory = createChannel({ slots: 2, slotBytes: 8 });
        const words = new Int32Array(memory.buffer, memory.byteOffset, memory.byteLength / 4);
        const seen = BELLS.map(bell=>Atomics.load(words, bell));
        (closing === 'client' ? openClient(memory) : openServer(memory)).close();
        BELLS.forEach((bell, at)=>{
            assert.equal(Atomics.wait(words, bell, seen[at], 1000), 'not-equal',
                `${closing} closed: bell ${bell}`);
        });
    }
});

test('requests out together across the counts\' wrap each keep their own slot', async()=>{
    // Three slots put the requests counted 2^32 - 1 and 0 in one: refused.
    assert.throws(()=>createChannel({ slots: 3 }), /power of two/);
    for (const slots of [1, 2, 4, 8, 16])
    {
        const memory = createChannel({ slots, slotBytes: 4 });
        // The counts just short of 2^32, so the requests out at once straddle it.
        const words = new Int32Array(memory.buffer, memory.byteOffset, memory.byteLength / 4);
        for (const counter of COUNTS)
        {
            words[counter] = -1 - Math.floor(slots / 2);
        }
        const client = openClient(memory);
        const server = openServer(memory);
        for (let round = 0; round < 3; round++)
        {
            const answers = Array.from({ length: slots }, (_, n)=>client.call([round, n]));
            server.serve(request=>[request[0], request[1], 9], { timeoutMs: 0 });
            assert.deepEqual((await Promise.all(answers)).map(answer=>[...answer]),
                Array.from({ length: slots }, (_, n)=>[round, n, 9]),
                `${slots} slots, round ${round}`);
        }
    }
});

test('a closed channel takes no request: an ask or a call after the close publishes nothing',
    async()=>{
        for (const closing of ['client', 'server'])
        {
            const memory = createChannel({ slots: 4, slotBytes: 8 });
            const client = openClient(memory);
            const server = openServer(memory);
            (closing === 'client' ? client : server).close();
            assert.throws(()=>client.ask([1], { timeoutMs: 100 }), ChannelClosed);
            await assert.rejects(client.call([2]), ChannelClosed);
            assert.equal(server.waiting(), 0, `${closing} closed: nothing for the server to read`);
        }
    });

test('a call waiting for a slot of a full channel is failed by the close, the thread free',
    { timeout: 30000 }, async t=>{
        // In a worker of its own: a call that waited on would turn its
        // thread's loop for ever, this file's timers with it.
        const worker = new Worker(`
            const { parentPort, workerData } = require('node:worker_threads');
            import(workerData.channel).then(async({ createChannel, openClient })=>{
                const client = openClient(createChannel({ slots: 2, slotBytes: 8 }));
                const out = [client.call([1]), client.call([2])];
                const third = client.call([3]);
                await new Promise(resolve=>setTimeout(resolve, 20));
                client.close();
                const ends = await Promise.allSettled([...out, third]);
                parentPort.postMessage(ends.map(end=>end.status + ':' + (end.reason?.name ?? '')));
            });`, { eval: true,
            workerData: { channel: new URL('./channel.js', import.meta.url).href } });
        worker.unref();
        t.after(()=>worker.terminate());
        const ends = await Promise.race([
            new Promise((resolve, reject)=>{
                worker.once('message', resolve);
                worker.once('error', reject);
            }),
            new Promise(resolve=>setTimeout(()=>resolve('its thread never came back'), 10000)),
        ]);
        assert.deepEqual(ends, Array(3).fill('rejected:ChannelClosed'));
    });

test('a handler that throws, or answers more than a slot holds, fails its own request'
    + ' alone, on the asking side', async()=>{
    const memory = createChannel({ slots: 4, slotBytes: 64 });
    const client = openClient(memory);
    const server = openServer(memory);
    const thrown = client.call([1]);
    const large = client.call([2]);
    const good = client.call([3]);
    /** @type {number[]} */
    const handled = [];
    assert.equal(server.serve(request=>{
        handled.push(request[0]);
        if (request[0] === 1)
        {
            throw new Error('no such thing');
        }
        return request[0] === 2 ? new Uint8Array(65) : reversed(request);
    }, { timeoutMs: 0 }), 3);
    await assert.rejects(thrown, e=>e instanceof ChannelFailed && /no such thing/.test(e.message));
    await assert.rejects(large, ChannelFailed);
    assert.deepEqual([...await good], [3]);
    assert.equal(server.serve(()=>[0], { timeoutMs: 0 }), 0, 'nothing handled again');
    assert.deepEqual(handled, [1, 2, 3]);
    // An ask, which blocks, sees the failure too: a serving side in another thread.
    const own = createChannel({ slots: 2, slotBytes: 64 });
    const thread = new Worker(`
        const { workerData } = require('node:worker_threads');
        import(workerData.channel).then(({ openServer })=>{
            openServer(workerData.memory).serve(()=>{ throw new Error('again'); },
                { timeoutMs: 10000 });
        });`, { eval: true, workerData: { channel: new URL('./channel.js', import.meta.url).href,
        memory: own } });
    const asking = openClient(own);
    assert.throws(()=>asking.ask([4], { timeoutMs: 10000 }),
        e=>e instanceof ChannelFailed && /again/.test(e.message));
    await thread.terminate();
});

test('a serve from inside its own handler, or an ask or a call from inside the reading of an'
    + ' answer, throws and leaves every answer to its own asker', async()=>{
    const memory = createChannel({ slots: 4, slotBytes: 64 });
    const client = openClient(memory);
    const server = openServer(memory);
    const nested = client.call([7]);
    /** @type {number[]} */
    const handled = [];
    server.serve(request=>{
        handled.push(request[0]);
        server.serve(reversed, { timeoutMs: 0 });
        return [request[0]];
    }, { timeoutMs: 0 });
    await assert.rejects(nested, /from inside its own handler/);
    assert.deepEqual(handled, [7], 'handled once');
    const words = new Int32Array(memory.buffer, memory.byteOffset, memory.byteLength / 4);
    assert.equal(Atomics.load(words, COUNTS[2]), Atomics.load(words, COUNTS[0]),
        'answered as asked');

    /** @type {any[]} */
    const inner = [];
    const a = client.call([1], {
        read: answer=>{
            inner.push(client.call([9]));
            return answer[0];
        },
    });
    const b = client.call([2]);
    server.serve(reversed, { timeoutMs: 0 });
    assert.equal(await a, 1);
    assert.deepEqual([...await b], [2]);
    await assert.rejects(inner[0], /inside the reading of an answer/);
    const c = client.call([3]);
    server.serve(reversed, { timeoutMs: 0 });
    assert.deepEqual([...await c], [3]);
});

test('an ask whose wait throws (a thread that may not block) leaves its request answered to'
    + ' nobody: the next call gets its own answer', async()=>{
    const memory = createChannel({ slots: 4, slotBytes: 8 });
    const client = openClient(memory, { spinMs: 0 });
    const server = openServer(memory);
    const wait = Atomics.wait;
    Atomics.wait = ()=>{
        throw new TypeError('Atomics.wait cannot be called in this context');
    };
    try
    {
        assert.throws(()=>client.ask([1]), CannotWait, 'Cellar\'s error, not the engine\'s');
    }
    finally
    {
        Atomics.wait = wait;
    }
    const words = new Int32Array(memory.buffer, memory.byteOffset, memory.byteLength / 4);
    assert.equal(Atomics.load(words, 2), 0, 'its sleep is not counted any more');
    const next = client.call([2]);
    server.serve(request=>[request[0] + 100], { timeoutMs: 0 });
    assert.deepEqual([...await next], [102]);
    assert.equal(client.out(), 0);
});

test('a call waiting for room goes out as soon as one answer frees a slot', { timeout: 30000 },
    async()=>{
        const memory = createChannel({ slots: 4, slotBytes: 8 });
        // A serving side that takes 300 ms over each request.
        const thread = new Worker(`
            const { workerData } = require('node:worker_threads');
            import(workerData.channel).then(({ openServer })=>{
                const server = openServer(workerData.memory);
                const nap = new Int32Array(new SharedArrayBuffer(4));
                for (let served = 0; served < 6;)
                {
                    served += server.serve(request=>{
                        Atomics.wait(nap, 0, 0, 300);
                        return [request[0]];
                    }, { timeoutMs: 10000 });
                }
            });`, { eval: true,
            workerData: { channel: new URL('./channel.js', import.meta.url).href, memory } });
        const client = openClient(memory);
        const words = new Int32Array(memory.buffer, memory.byteOffset, memory.byteLength / 4);
        const calls = [1, 2, 3, 4, 5, 6].map(n=>client.call([n]));
        // How many were answered when the fifth went out: one frees its slot,
        // and the next answer is 300 ms after it.
        while (Atomics.load(words, COUNTS[0]) < 5)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        const answered = Atomics.load(words, COUNTS[2]);
        assert.deepEqual((await Promise.all(calls)).map(answer=>answer[0]), [1, 2, 3, 4, 5, 6]);
        await thread.terminate();
        assert.ok(answered < 4, `the fifth went out with ${answered} answered`);
    });

test('a request that is not bytes is refused, and an answer that is not bytes fails its request',
    async()=>{
        const memory = createChannel({ slots: 2, slotBytes: 128 });
        const client = openClient(memory);
        const server = openServer(memory);
        for (const request of [new DataView(new ArrayBuffer(4)), 'hello', { length: 3 }, [256]])
        {
            assert.throws(()=>client.ask(/** @type {any} */ (request)), TypeError);
            await assert.rejects(client.call(/** @type {any} */ (request)), TypeError);
        }
        assert.equal(server.waiting(), 0);
        // A handler answering a string (JSON.stringify without the encoder) was answered zeros.
        const stringAnswer = client.call([1]);
        const wideAnswer = client.call([2]);
        server.serve(request=>/** @type {any} */ (request[0] === 1 ? JSON.stringify({ ok: 1 }) : [300]),
            { timeoutMs: 0 });
        await assert.rejects(stringAnswer, e=>e instanceof ChannelFailed && /bytes are/.test(e.message));
        await assert.rejects(wideAnswer, ChannelFailed);
    });

test('a channel past 1 GiB is refused, its slots found by 32-bit arithmetic', ()=>{
    assert.throws(()=>createChannel({ slots: 1 << 16, slotBytes: 1 << 16 }), RangeError);
    assert.throws(()=>createChannel({ slots: 2, slotBytes: 2 ** 31 }), RangeError);
});

test('a handler that throws what cannot be a string still fails its own request alone', async()=>{
    const memory = createChannel({ slots: 2, slotBytes: 64 });
    const client = openClient(memory);
    const server = openServer(memory);
    const odd = client.call([1]);
    const getter = client.call([2]);
    const good = client.call([3]);
    assert.equal(server.serve(request=>{
        if (request[0] === 1)
        {
            throw Object.create(null);
        }
        if (request[0] === 2)
        {
            // The serving side may throw anything; this object fails while its
            // message is read, which is the case the channel must report.
            // eslint-disable-next-line no-throw-literal
            throw { get message(){
                throw new Error('no');
            } };
        }
        return [request[0]];
    }, { timeoutMs: 0 }), 2);
    await assert.rejects(odd, ChannelFailed);
    await assert.rejects(getter, ChannelFailed);
    assert.equal(server.serve(request=>[request[0]], { timeoutMs: 0 }), 1);
    assert.deepEqual([...await good], [3]);
});

test('a request that grows while it is written is written as long as it was', async()=>{
    const memory = createChannel({ slots: 2, slotBytes: 64 });
    const client = openClient(memory);
    const server = openServer(memory);
    const shared = new /** @type {any} */ (SharedArrayBuffer)(8, { maxByteLength: 1024 });
    let reads = 0;
    /** A length-tracking view that grows once its length has been taken to size the copy. */
    class Growing extends Uint8Array {
        get length(){
            const length = super.length;
            // The second reading sizes the copy (the first checks the bytes).
            if (++reads === 2)
            {
                shared.grow(200);
            }
            return length;
        }
    }
    const answer = client.call(new Growing(shared));
    /** @type {number[]} */
    const lengths = [];
    server.serve(request=>{
        lengths.push(request.length);
        return [request.length];
    }, { timeoutMs: 0 });
    assert.deepEqual([...await answer], [8]);
    assert.deepEqual(lengths, [8]);
});

test('a serving side\'s blocking waits learn their spin from requests that'
    + ' come only once it sleeps', { timeout: 40_000 }, async()=>{
    const memory = createChannel({ slots: 2, slotBytes: 8 });
    const server = openServer(memory);
    // The asking thread asks only once the serving side counted itself asleep
    // (the header's sixth word); its next ask waits for the answer to the last.
    const asking = new Worker(`
        const { workerData } = require('node:worker_threads');
        import(workerData.channel).then(({ openClient })=>{
            const m = workerData.memory;
            const words = new Int32Array(m.buffer, m.byteOffset, m.byteLength / 4);
            const client = openClient(workerData.memory, { spinMs: 0 });
            const nap = new Int32Array(new SharedArrayBuffer(4));
            for (let n = 0; n < 3; n++)
            {
                while (Atomics.load(words, 5) === 0)
                    Atomics.wait(nap, 0, 0, 1);
                client.ask([n]);
            }
        });`, { eval: true, workerData: { channel: new URL('./channel.js', import.meta.url).href,
        memory } });
    for (let n = 0; n < 3; n++)
    {
        assert.equal(server.serve(request=>[request[0] + 1]), 1);
    }
    await asking.terminate();
    assert.equal(server.spin?.waits, 3, 'each wait for a request took the learning spin');
    assert.equal(server.spin?.looks, 3351, 'an eighth less for each of three waits that slept');
    assert.equal(openServer(createChannel({ slots: 2, slotBytes: 8 }), { spinMs: 0.01 }).spin
        .most, 1000, 'a spin asked for learns too, up to what was asked');
});

test('an asking side\'s blocking waits learn their spin from answers that'
    + ' come only once it sleeps', { timeout: 40_000 }, async()=>{
    const memory = createChannel({ slots: 2, slotBytes: 8 });
    const client = openClient(memory);
    // The handler answers only once the asking side counted itself asleep
    // (the header's third word).
    const serving = new Worker(`
        const { workerData } = require('node:worker_threads');
        import(workerData.channel).then(({ openServer })=>{
            const m = workerData.memory;
            const words = new Int32Array(m.buffer, m.byteOffset, m.byteLength / 4);
            const server = openServer(workerData.memory, { spinMs: 0 });
            const nap = new Int32Array(new SharedArrayBuffer(4));
            for (let n = 0; n < 3; n++)
            {
                server.serve(request=>{
                    while (Atomics.load(words, 2) === 0)
                        Atomics.wait(nap, 0, 0, 1);
                    return [request[0] * 2];
                });
            }
        });`, { eval: true, workerData: { channel: new URL('./channel.js', import.meta.url).href,
        memory } });
    for (let n = 0; n < 3; n++)
    {
        assert.deepEqual([...client.ask([n + 1])], [(n + 1) * 2]);
    }
    await serving.terminate();
    assert.equal(client.spin?.waits, 3, 'each wait for an answer took the learning spin');
    assert.equal(client.spin?.looks, 3351, 'an eighth less for each of three waits that slept');
    assert.equal(openClient(createChannel({ slots: 2, slotBytes: 8 }), { spinMs: 0 }).spin.most,
        0, 'no spin asked for is none');
});

/**
 * Runs `work` with `run` called once, at the first look at the closed word
 * of `memory` made while `when()` holds, before that look takes its value:
 * as the other side would run between a wait's look at its count and its
 * look at the closed word.
 *
 * @template T
 * @param {Uint8Array} memory @param {() => boolean} when @param {() => void} run
 * @param {() => T} work
 * @returns {T}
 */
function beforeClosedLook(memory, when, run, work){
    const load = Atomics.load;
    let armed = true;
    /** @type {any} */ (Atomics).load = (/** @type {any} */ array, /** @type {number} */ at)=>{
        if (armed && array.buffer === memory.buffer && array.byteOffset === memory.byteOffset
            && at === CLOSED_WORD && when())
        {
            armed = false;
            run();
        }
        return load(array, at);
    };
    try
    {
        return work();
    }
    finally
    {
        Atomics.load = load;
    }
}

test('an answer written before the close is the ask\'s, and a request sent'
    + ' before the close is served', async()=>{
    const [ASKED, , ANSWERED] = COUNTS;
    const memory = createChannel({ slots: 4, slotBytes: 16 });
    const words = new Int32Array(memory.buffer, memory.byteOffset, memory.byteLength / 4);
    const client = openClient(memory);
    const server = openServer(memory);
    // The serving side answers, then goes (closes), while the ask waits for the answer.
    const answer = beforeClosedLook(memory,
        ()=>Atomics.load(words, ASKED) !== Atomics.load(words, ANSWERED),
        ()=>{
            server.serve(request=>[request[0] + 1], { timeoutMs: 0 });
            server.close();
        }, ()=>client.ask([41]));
    assert.deepEqual([...answer], [42], 'the last answer delivered, not ChannelClosed');

    // The asking side sends, then goes, while the serving side waits for a request.
    const second = createChannel({ slots: 4, slotBytes: 16 });
    const asking = openClient(second);
    const serving = openServer(second);
    /** @type {Promise<Uint8Array> | undefined} */
    let call;
    const served = beforeClosedLook(second, ()=>true, ()=>{
        call = asking.call([7]);
        asking.close();
    }, ()=>serving.serve(request=>[request[0] * 2]));
    assert.equal(served, 1, 'the request sent before the close served, not ChannelClosed');
    assert.deepEqual([...await /** @type {Promise<Uint8Array>} */ (call)], [14]);
});

test('an ask after one a close ended, its slots full with an answer the serving side wrote after '
    + 'the close, says closed: every request out has a taker', async()=>{
    const [ASKED, , ANSWERED] = COUNTS;
    const memory = createChannel({ slots: 1, slotBytes: 16 });
    const words = new Int32Array(memory.buffer, memory.byteOffset, memory.byteLength / 4);
    const client = openClient(memory);
    const server = openServer(memory);
    // The serving side closes after the request is out and before it answers (it is going).
    assert.throws(()=>beforeClosedLook(memory,
        ()=>Atomics.load(words, ASKED) !== Atomics.load(words, ANSWERED),
        ()=>server.close(), ()=>client.ask([1])), ChannelClosed);
    assert.equal(server.serve(request=>[request[0]], { timeoutMs: 0 }), 1,
        'what was asked before the close is still answered');
    assert.equal(client.out(), 1, 'the request out, its answer for nobody');
    assert.throws(()=>client.ask([2]), ChannelClosed);
    await assert.rejects(client.call([3]), ChannelClosed);
    assert.equal(client.out(), 0,
        'the answer taken by nobody\'s reader, nothing sent after the close');
});

test('memory that is not a channel of this layout is refused at open, not read as no slots', ()=>{
    for (const memory of [new Uint8Array(new SharedArrayBuffer(4096)),
        new Uint8Array(new SharedArrayBuffer(16))])
    {
        assert.throws(()=>openClient(memory), /not a channel/);
        assert.throws(()=>openServer(memory), /not a channel/);
    }
    const memory = createChannel({ slots: 4, slotBytes: 64 });
    const words = new Int32Array(memory.buffer, memory.byteOffset, memory.byteLength / 4);
    words[7] = 3;
    assert.throws(()=>openClient(memory), /not a channel/, 'slots not a power of two');
    words[7] = 1 << 20;
    assert.throws(()=>openServer(memory), /not a channel/, 'slots past the memory\'s end');
    words[7] = 4;
    assert.equal(openClient(memory).out(), 0);
});

/**
 * The least a call answered later can make on this engine: its promise, one
 * sleep on a word and the one reaction to it. What a promise costs moves with
 * the engine (about 770 bytes on Node 22, more on Node 24), so a call's bound
 * is against this, measured in the same run, never a number of bytes.
 *
 * @returns {Promise<number>}
 */
const answeredFloor = async()=>{
    const word = new Int32Array(new SharedArrayBuffer(4));
    const floor = await bytesPerCall(()=>{
        /** @type {(value: number) => void} */
        let resolve = ()=>{};
        const promise = new Promise(settle=>{
            resolve = settle;
        });
        const sleep = /** @type {any} */ (Atomics).waitAsync(word, 0, 0);
        Atomics.notify(word, 0);
        sleep.value.then(()=>resolve(4));
        return promise;
    });
    assert.ok(floor > 0, `the floor not measured (${floor} bytes)`);
    return floor;
};

test('a call answered makes its answer\'s promise and its one wait, not a pump a call', async()=>{
    // An async call, its taker's record and closures, a pump started for it
    // with its catch and finally, and a wait wrapped twice: 4.3 KB a call
    // (node, whose async hooks count a promise dear), most of a graphics
    // worker's garbage in a game. What is left is the answer's promise, the
    // sleep on the answers' word and the one reaction to it.
    const memory = createChannel({ slots: 4, slotBytes: 64 });
    const client = openClient(memory);
    const server = openServer(memory);
    const message = new Uint8Array([1, 2, 3]);
    const answer = new Uint8Array([4]);
    const handler = ()=>answer;
    const options = { read: (/** @type {Uint8Array} */ bytes)=>bytes[0] };
    const pending = client.call(message, options);
    server.serve(handler);
    assert.equal(await pending, 4);
    const bytes = await bytesPerCall(()=>{
        const answered = client.call(message, options);
        server.serve(handler);
        return answered;
    });
    // 1.3 times the floor on Node 22; the pump a call made was over five times.
    const floor = await answeredFloor();
    assert.ok(bytes < 2 * floor,
        `${bytes.toFixed(0)} bytes a call, the floor ${floor.toFixed(0)}: ${allocatedWhere()}`);
    assert.equal(client.out(), 0);
});

test('a serve on the event loop with a request waiting makes its answer\'s promise alone',
    async()=>{
    // An async serve and a wait wrapped around the bell's: a call and
    // its serve (node, 9 KB), where now the serve is one promise beside the call's.
        const memory = createChannel({ slots: 4, slotBytes: 64 });
        const client = openClient(memory);
        const server = openServer(memory);
        const message = new Uint8Array([1]);
        const handler = ()=>message;
        const options = { read: (/** @type {Uint8Array} */ bytes)=>bytes[0] };
        const settled = Promise.resolve();
        const bytes = await bytesPerCall(()=>Promise.all([client.call(message, options),
            server.serveAsync(handler)]), { empty: ()=>Promise.all([settled, settled]) });
        // A call and its serve, each a promise answered: 1.8 floors on Node 22;
        // the serve that was async and wrapped a wait made about nine.
        const floor = await answeredFloor();
        assert.ok(bytes < 3 * floor,
            `${bytes.toFixed(0)} bytes a call served, the floor ${floor.toFixed(0)}: `
            + allocatedWhere());
    });

test('calls failed by a close reject, and the pump of answers starts again for the next', async()=>{
    const memory = createChannel({ slots: 4, slotBytes: 64 });
    const client = openClient(memory);
    const out = [client.call([1]), client.call([2])];
    client.close();
    for (const call of out)
    {
        await assert.rejects(call, ChannelClosed);
    }
    assert.equal(client.out(), 0, 'no taker left behind');
    await assert.rejects(client.call([3]), ChannelClosed, 'a call after the close rejects');
});

test('a blocking ask to a server on the same thread is served in place, not waited for', async()=>{
    const memory = createChannel({ slots: 4, slotBytes: 64 });
    const server = openServer(memory);
    const client = openClient(memory);
    const serving = server.serveAsync(request=>[request[0] + 1]);
    assert.deepEqual([...client.ask([41], { timeoutMs: 1000 })], [42]);
    assert.equal(await serving, 0, 'the wait finds its request answered');
    const again = server.serveAsync(request=>[request[0] * 2]);
    assert.deepEqual([...client.ask([4], { timeoutMs: 1000 })], [8], 'the handler of the wait now');
    await again;
    assert.throws(()=>client.ask([1], { timeoutMs: 5 }), /ask not answered in 5 ms/,
        'no wait on this thread: the serving side is taken to be elsewhere');
});


test('a blocking ask to a server of the same thread opened through another copy of the memory is'
    + ' served in place: the two find each other by the channel\'s number', async()=>{
    const memory = createChannel({ slots: 4, slotBytes: 64 });
    // A copy as a message carries it: another object over the same memory.
    const [one, two] = [structuredClone(memory.buffer), structuredClone(memory.buffer)];
    assert.notEqual(one, two, 'two objects over one memory');
    const server = openServer(new Uint8Array(one, memory.byteOffset, memory.byteLength));
    const client = openClient(new Uint8Array(two, memory.byteOffset, memory.byteLength));
    const serving = server.serveAsync(request=>[request[0] + 1]);
    assert.deepEqual([...client.ask([41], { timeoutMs: 1000 })], [42]);
    assert.equal(await serving, 0);
});

test('an ask that finds every slot out to a server of its own thread has it make room, in order',
    async()=>{
        for (const slots of [1, 2])
        {
            const memory = createChannel({ slots, slotBytes: 8 });
            const server = openServer(memory);
            /** @type {number[]} */
            const seen = [];
            const handler = (/** @type {Uint8Array} */ request)=>{
                seen.push(request[0]);
                return Uint8Array.of(request[0] * 2);
            };
            const served = server.serveAsync(handler);
            const client = openClient(memory);
            const calls = Array.from({ length: slots }, (_, i)=>client.call([i + 1]));
            assert.deepEqual([...client.ask([9], { timeoutMs: 1000 })], [18], `${slots} slots`);
            assert.deepEqual(await Promise.all(calls.map(async call=>[...await call])),
                Array.from({ length: slots }, (_, i)=>[(i + 1) * 2]));
            assert.deepEqual(seen, [...Array.from({ length: slots }, (_, i)=>i + 1), 9],
                'in order');
            await served;
            server.close();
        }
    });

test('a serve on the event loop with a time that is no time is refused and leaves nothing waiting',
    async()=>{
        const memory = createChannel({ slots: 1, slotBytes: 8 });
        const server = openServer(memory);
        await assert.rejects(server.serveAsync(()=>Uint8Array.of(1), { timeoutMs: NaN }),
            RangeError);
        const client = openClient(memory);
        assert.throws(()=>client.ask([1], { timeoutMs: 50 }), /ask not answered in 50 ms/,
            'no server of this thread is left to answer in place');
        server.close();
    });

/**
 * A sentinel for a promise that has not settled in `ms`: what it settled with, or `waiting`.
 *
 * @param {Promise<unknown>} promise @param {number} ms
 */
const settledIn = (promise, ms)=>Promise.race([promise.then(()=>'made', (/** @type {any} */ e)=>e),
    new Promise(resolve=>setTimeout(()=>resolve('waiting'), ms))]);

test('a call whose time runs out with no room is not sent: ChannelNotSent', async()=>{
    const memory = createChannel({ slots: 1, slotBytes: 4 });
    const client = openClient(memory);
    const server = openServer(memory);
    try
    {
        const first = client.call([1]);
        assert.equal(server.waiting(), 1);
        const second = client.call([2], { timeoutMs: 5 });
        const outcome = await settledIn(second, 100);
        assert.ok(outcome instanceof ChannelNotSent, `${outcome}: refused as not sent`);
        assert.equal(server.waiting(), 1, 'the second was never written');
        server.serve(request=>[request[0]], { timeoutMs: 0 });
        assert.deepEqual([...await first], [1]);
        assert.equal(server.waiting(), 0);
    }
    finally
    {
        client.close();
    }
});

test('a call that went and was not answered in time fails as not answered, its answer dropped',
    async()=>{
        const memory = createChannel({ slots: 1, slotBytes: 4 });
        const client = openClient(memory);
        const server = openServer(memory);
        try
        {
            const first = client.call([1], { timeoutMs: 5 });
            const outcome = await settledIn(first, 100);
            assert.ok(outcome instanceof ChannelNotAnswered, `${outcome}: sent, and not answered`);
            assert.match(String(outcome.message), /call not answered in 5 ms/);
            // The answer it no longer waits for goes to nobody; the next call
            // gets its own, once the side has taken that answer from its slots.
            server.serve(()=>[9], { timeoutMs: 0 });
            await new Promise(resolve=>setImmediate(resolve));
            const next = client.call([2], { timeoutMs: 1000 });
            assert.equal(server.serve(request=>[request[0] + 1], { timeoutMs: 50 }), 1);
            assert.deepEqual([...await next], [3],
                'the late answer went to nobody, the next to its caller');
        }
        finally
        {
            client.close();
        }
    });

test('an ask with no room in its time is not sent: ChannelNotSent', async()=>{
    const memory = createChannel({ slots: 1, slotBytes: 4 });
    const client = openClient(memory);
    const server = openServer(memory);
    try
    {
        const first = client.call([1]);
        assert.throws(()=>client.ask([2], { timeoutMs: 5 }), ChannelNotSent);
        assert.equal(server.waiting(), 1, 'the ask was never written');
        server.serve(request=>[request[0]], { timeoutMs: 0 });
        assert.deepEqual([...await first], [1]);
    }
    finally
    {
        client.close();
    }
});

test('a call answered in its time is answered, its timer cleared', async()=>{
    const memory = createChannel({ slots: 1, slotBytes: 4 });
    const client = openClient(memory);
    const server = openServer(memory);
    try
    {
        const answer = client.call([1], { timeoutMs: 1000 });
        server.serve(request=>[request[0] + 1], { timeoutMs: 0 });
        assert.deepEqual([...await answer], [2]);
    }
    finally
    {
        client.close();
    }
});

test('a call whose time ran out while the event loop was held is not sent when a slot frees',
    async()=>{
        const memory = createChannel({ slots: 1, slotBytes: 4 });
        const client = openClient(memory);
        const server = openServer(memory);
        try
        {
            const first = client.call([1]);
            const second = client.call([2], { timeoutMs: 5 });
            const outcome = second.then(()=>'made', e=>e);
            // The loop is held past the second's time, so its timer cannot run.
            const until = performance.now() + 20;
            while (performance.now() < until)
            {
            // hold
            }
            // A blocking ask runs the queue's send itself, inside this thread,
            // before the queued timer can run. Of no wait, it finds no slot
            // free at once: the one it frees by taking the first answer comes
            // past its time, and it is not sent either.
            server.serve(request=>[request[0]], { timeoutMs: 0 });
            assert.throws(()=>client.ask([3], { timeoutMs: 0 }), /ask not sent/);
            assert.ok(await outcome instanceof ChannelNotSent, 'not sent');
            assert.equal(server.waiting(), 0, 'neither request was written');
            assert.deepEqual([...await first], [1]);
        }
        finally
        {
            client.close();
        }
    });

test('a channel deadline outside its domain is refused, not waited on', async()=>{
    const memory = createChannel({ slots: 1, slotBytes: 4 });
    const client = openClient(memory);
    await assert.rejects(client.call([1], { timeoutMs: NaN }), RangeError);
    assert.throws(()=>client.ask([1], { timeoutMs: NaN }), RangeError);
    client.close();
});

test('a client queues copied calls only up to its byte bound, then refuses the next as not sent',
    async()=>{
        const memory = createChannel({ slots: 1, slotBytes: 4 });
        // Each queued call held as it takes a slot: its length word and a word of bytes.
        const client = openClient(memory, { unsentLimit: 16 });
        const server = openServer(memory);
        try
        {
            const first = client.call([1]);
            const second = client.call([2, 2]);
            const third = client.call([3, 3]);
            const fourth = client.call([4, 4]);
            const refused = await fourth.then(()=>null, error=>error);
            assert.ok(refused instanceof ChannelNotSent, `${refused}: refused as not sent`);
            assert.match(refused.message, /16 bytes wait for a slot already, the 16 this client admits/);
            assert.equal(server.waiting(), 1, 'only the first went');
            assert.equal(client.out(), 1, 'the queued ones are not out');
            // The first answer frees the slot; the two queued calls follow it in
            // order, and the refused one was never written.
            assert.equal(server.serve(request=>[request[0]], { timeoutMs: 0 }), 1);
            assert.deepEqual([...await first], [1]);
            assert.equal(server.serve(request=>[request[0]], { timeoutMs: 0 }), 1);
            assert.deepEqual([...await second], [2]);
            assert.equal(server.serve(request=>[request[0]], { timeoutMs: 0 }), 1);
            assert.deepEqual([...await third], [3]);
        }
        finally
        {
            client.close();
        }
    });

test('the call that crosses a client\'s bound is kept whole, as a Link side keeps its'
    + ' record; the next is refused',
async()=>{
    const memory = createChannel({ slots: 1, slotBytes: 4 });
    const client = openClient(memory, { unsentLimit: 12 });
    const server = openServer(memory);
    try
    {
        // The first in the slot, one queued holding a slot's 8 bytes, then
        // another that crosses the bound of 12: kept whole; held 16, the next
        // is refused.
        const calls = [client.call([1]), client.call([2, 2, 2]), client.call([3, 3])];
        await assert.rejects(client.call([4]), ChannelNotSent,
            'held 16 of 12: the next is refused');
        for (const [at, call] of calls.entries())
        {
            assert.equal(server.serve(request=>[request[0]], { timeoutMs: 0 }), 1);
            assert.deepEqual([...await call], [at + 1]);
        }
    }
    finally
    {
        client.close();
    }
});

test('a stopped server holds no more than the client queue bound, and a close fails the rest',
    async()=>{
        const memory = createChannel({ slots: 2, slotBytes: 8 });
        const client = openClient(memory, { unsentLimit: 16 });
        const server = openServer(memory);
        try
        {
            const out = [client.call([1]), client.call([2]), client.call([3]), client.call([4])];
            await assert.rejects(client.call([5]), (/** @type {any} */ error)=>
                error instanceof ChannelNotSent && /the 16 this client admits/.test(error.message));
            assert.equal(client.out(), 2, 'the slots are the most out');
            assert.equal(server.waiting(), 2, 'a stopped server has read only those');
            client.close();
            const ends = await Promise.allSettled(out);
            const closed = (/** @type {PromiseSettledResult<any>} */ end)=>end.status === 'rejected' && end.reason instanceof ChannelClosed;
            assert.ok(ends.every(closed), 'every call still held or waiting fails closed');
        }
        finally
        {
            client.close();
        }
    });

test('calls of no bytes are held as the slots they take, and refused past the bound', async()=>{
    const memory = createChannel({ slots: 1, slotBytes: 4 });
    const client = openClient(memory, { unsentLimit: 8 });
    const server = openServer(memory);
    try
    {
        const calls = [client.call([]), client.call([]), client.call([])];
        await assert.rejects(client.call([]), (/** @type {any} */ error)=>
            error instanceof ChannelNotSent && /8 bytes wait for a slot already/.test(error.message));
        for (const call of calls)
        {
            assert.equal(server.serve(()=>[7], { timeoutMs: 0 }), 1);
            assert.deepEqual([...await call], [7]);
        }
        assert.equal(server.serve(()=>[7], { timeoutMs: 0 }), 0, 'the refused one never went');
    }
    finally
    {
        client.close();
    }
});

test('an ask whose time ran out while it made room is not sent, though the room came', async()=>{
    const memory = createChannel({ slots: 1, slotBytes: 4 });
    const client = openClient(memory);
    const server = openServer(memory);
    try
    {
        // The slot's answer is in before the ask; taking it runs the earlier
        // call's reader, which outlasts the ask's whole time.
        const earlier = client.call([1], { read: bytes=>{
            const until = performance.now() + 30;
            while (performance.now() < until)
            {
                // The time an answer's reading may take on a busy thread.
            }
            return [...bytes];
        } });
        assert.equal(server.serve(request=>[request[0]], { timeoutMs: 0 }), 1);
        assert.throws(()=>client.ask([2], { timeoutMs: 10 }), ChannelNotSent);
        assert.deepEqual(await earlier, [1]);
        assert.equal(server.waiting(), 0, 'the late ask was never written');
    }
    finally
    {
        client.close();
    }
});

test('an ask sends the request it was given, though what ran while it made room rewrote the'
    + ' caller\'s bytes', async()=>{
    const memory = createChannel({ slots: 1, slotBytes: 4 });
    const client = openClient(memory);
    try
    {
        // One scratch reused by every request of a client, as a remote keeper's is.
        const scratch = new Uint8Array([5]);
        // The slot is out to a call whose reader writes the scratch again.
        const late = client.call([3], { read: bytes=>{
            scratch[0] = 99;
            return [...bytes];
        } });
        // The thread that answers is another; this one waits in `ask`.
        const answering = new Worker(`
            const { workerData } = require('node:worker_threads');
            import(workerData.channel).then(({ openServer })=>{
                const server = openServer(workerData.memory);
                for (let i = 0; i < 2; i++)
                {
                    server.serve(request=>[request[0]], { timeoutMs: 5000 });
                }
            });`, { eval: true,
            workerData: { channel: new URL('./channel.js', import.meta.url).href, memory } });
        const answer = client.ask(scratch, { timeoutMs: 5000 });
        assert.deepEqual([...await late], [3]);
        assert.deepEqual([...answer], [5], 'the request as it was handed in');
        await answering.terminate();
    }
    finally
    {
        client.close();
    }
});

test('a queued call that times out gives its bytes back to the next', async()=>{
    const memory = createChannel({ slots: 1, slotBytes: 4 });
    const client = openClient(memory, { unsentLimit: 8 });
    const server = openServer(memory);
    try
    {
        const first = client.call([1]);
        const timed = client.call([2, 2], { timeoutMs: 1 });
        await assert.rejects(timed, ChannelNotSent);
        // Its slot's bytes are free again: the next fits, though it was past
        // the bound while the timed one was held.
        const next = client.call([3, 3]);
        assert.equal(server.serve(request=>[request[0]], { timeoutMs: 0 }), 1);
        assert.deepEqual([...await first], [1]);
        assert.equal(server.serve(request=>[request[0]], { timeoutMs: 0 }), 1);
        assert.deepEqual([...await next], [3]);
    }
    finally
    {
        client.close();
    }
});

test('a queue bound outside its domain is refused at open, and Infinity is no bound', async()=>{
    const memory = createChannel({ slots: 1, slotBytes: 4 });
    for (const unsentLimit of [-1, 1.5, NaN])
    {
        assert.throws(()=>openClient(memory, { unsentLimit }), RangeError, `${unsentLimit}`);
    }
    const client = openClient(memory, { unsentLimit: Infinity });
    client.close();
});


test('an asking end opened anew after its thread was said gone takes no answer of the requests'
    + ' before it; an end is open once at a time', async()=>{
    const ids = tableOf(4);
    const memory = createChannel({ slots: 4, slotBytes: 16 });
    const server = openServer(memory);
    const first = ids.join();
    const before = openClient(memory, { identity: first });
    const lost = [before.call([1]), before.call([2])];
    for (const call of lost)
    {
        call.catch(()=>{});
    }
    assert.throws(()=>openClient(memory, { identity: ids.join() }),
        /asking end is open already, by identity/);
    assert.throws(()=>openServer(memory), /serving end is open already/);
    ids.gone(first.id);
    const after = openClient(memory, { identity: ids.join() });
    const mine = after.call([3]);
    assert.equal(server.serve(request=>[request[0] * 10], { timeoutMs: 0 }), 3);
    assert.deepEqual([...await mine], [30], 'its own answer, not the first opening\'s');
});

test('closing the server first does not erase the final client acknowledgement', async()=>{
    const memory = createChannel();
    const client = openClient(memory);
    const server = openServer(memory);
    server.close();
    assert.equal(await server.clientFinished(), false);
    client.close();
    assert.equal(await server.clientFinished(), true);
});

test('a terminated channel client wakes the server after repair across openings',
    { timeout: 5000 }, async t=>{
        const where = { memory: new SharedArrayBuffer(256), at: 0, count: 4 };
        const ids = openIdentities(where);
        const memory = createChannel({ memory: new SharedArrayBuffer(1 << 18) });
        const server = openServer(memory, { identity: ids.join() });
        const done = server.clientFinished();
        const worker = new Worker(`
            const { workerData: w, parentPort } = require('node:worker_threads');
            import(w.api).then(api=>{
                const identity = api.openIdentities(w.where).join();
                api.openClient(w.memory, { identity });
                parentPort.postMessage(identity.id);
                parentPort.on('message', ()=>{});
            });
        `, { eval: true, workerData: { where, memory, api: new URL('./index.js', import.meta.url)
            .href } });
        t.after(async()=>{ await worker.terminate(); });
        /** @type {number} */
        const id = await new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        });
        await worker.terminate();
        t.after(()=>server.close());
        openIdentities(where).gone(id);
        assert.equal(await done, true);
        assert.equal(server.closed(), true);
        server.close();
        const block = /** @type {SharedArrayBuffer} */ (memory.buffer);
        const again = createChannel({ memory: block, at: memory.byteOffset });
        assert.equal(openClient(again).closed(), false);
    });

test('a later repair confirms retirement even when the server closed first', async()=>{
    const where = { memory: new SharedArrayBuffer(256), at: 0, count: 4 };
    const ids = openIdentities(where);
    const memory = createChannel();
    const server = openServer(memory, { identity: ids.join() });
    const owner = ids.join();
    openClient(memory, { identity: owner });
    const pending = server.clientFinished();
    server.close();
    assert.equal(await pending, false);
    openIdentities(where).gone(owner.id);
    assert.equal(await server.clientFinished(), true);
});

test('a client taking its end as the server closes preserves cancellation', async()=>{
    const ids = tableOf(2);
    const memory = createChannel();
    const server = openServer(memory, { identity: ids.join() });
    const owner = ids.join();
    const swap = Atomics.compareExchange;
    let raced = false;
    const client = replacing(Atomics, 'compareExchange', (/** @type {any[]} */ ...args)=>{
        const was = /** @type {any} */ (swap)(...args);
        if (!raced && args[2] === 0 && args[3] === owner.id && was === 0)
        {
            raced = true;
            server.close();
        }
        return was;
    }, ()=>openClient(memory, { identity: owner }));
    assert.ok(raced);
    const pending = server.clientFinished();
    client.close();
    assert.equal(await pending, false);
    assert.equal(await server.clientFinished(), true);
});

test('a serve on the event loop answers a blocking call of its own thread while it sleeps and not'
    + ' after, each serve by its own handler, and one that times out or finds its channel closed'
    + ' leaves nothing behind', async()=>{
    const memory = createChannel({ slots: 4, slotBytes: 16 });
    const server = openServer(memory);
    const client = openClient(memory);
    const one = Uint8Array.of(1);
    for (let round = 0; round < 3; round++)
    {
        const served = server.serveAsync(()=>Uint8Array.of(10 + round));
        assert.deepEqual([...client.ask(one)], [10 + round]);
        // Its wait finds the request answered already: none of its own.
        assert.equal(await served, 0);
        assert.equal(await server.serveAsync(()=>one, { timeoutMs: 1 }), 0);
        assert.throws(()=>client.ask(one, { timeoutMs: 5 }), ChannelNotAnswered,
            'no serve asleep now');
        assert.equal(await server.serveAsync(()=>one), 1, 'the one that ran out of time');
    }
    // Two asleep at once: a request is answered once, both end.
    const both = [server.serveAsync(()=>Uint8Array.of(1)), server.serveAsync(()=>Uint8Array.of(2))];
    const answer = await client.call(one);
    assert.ok(answer[0] === 1 || answer[0] === 2);
    assert.deepEqual((await Promise.all(both)).sort(), [0, 1]);
    const asleep = server.serveAsync(()=>one);
    server.close();
    await assert.rejects(asleep, ChannelClosed);
});
