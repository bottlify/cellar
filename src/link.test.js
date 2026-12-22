/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { afterEach } from 'node:test';
import { asOnAPage, clockStopped, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { LinkClosed, LinkFailureCut, LinkNotAnswered, LinkNotSent, createLinkMemory,
    linkBytes, openLink, sideNumber } from './link.js';
import { openDoorbell, servedHere, serverLook } from './bell.js';
import { openRing } from './ring.js';
import { Fenced, identitiesBytes, openIdentities } from './identity.js';

const LINK = new URL('./link.js', import.meta.url).href;

/**
 * What a test left open - its workers, its sides of links - is ended after
 * it: a test that fails or runs out of time then ends the file with its
 * failure, rather than holding the file open for good.
 *
 * @type {Set<{ terminate?: () => any, close?: () => any }>}
 */
const left = new Set();
afterEach(async()=>{
    for (const each of left)
    {
        await (each.terminate?.() ?? each.close?.());
    }
    left.clear();
});
/** `openLink`, the side ended after the test. @type {typeof openLink} */
const open = (end, handlers, options)=>{
    const link = openLink(end, handlers, options);
    left.add(link);
    return link;
};
/** A worker, ended after the test. @param {Worker} worker */
const kept = worker=>{
    left.add(worker);
    return worker;
};

/**
 * A thread that runs `body` with its side of a link open, and posts what it
 * returns: a side that blocks while it waits.
 *
 * @param {import('./link.js').LinkEnd} end
 * @param {string} body  the function's body; `link` and `openLink` are in scope
 * @param {string} [handlers]  an expression for the handlers it answers with
 * @param {string} [options]  an expression for the options it opens with
 */
const blockingThread = (end, body, handlers = '{}', options = '{}')=>
    new Promise((resolve, reject)=>{
        const worker = kept(new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.module).then(({ openLink })=>{
            let link;
            const handlers = ${handlers};
            link = openLink(workerData.end, handlers, ${options});
            const run = ()=>{ ${body} };
            try { parentPort.postMessage({ value: run() }); }
            catch (e) { parentPort.postMessage({ error: String(e.message) }); }
        });`, { eval: true, workerData: { module: LINK, end } }));
        worker.once('message', message=>{
            worker.terminate();
            if ('error' in message)
            {
                reject(new Error(message.error));
            }
            else
            {
                resolve(message.value);
            }
        });
        worker.once('error', reject);
    });

test('a blocked side is answered by the other, in order, failures and all', { timeout: 20000 },
    async()=>{
        const { a, b } = createLinkMemory();
        /** @type {Map<string, Uint8Array>} */
        const values = new Map();
        const system = open(a, { registry: {
            set: (/** @type {string} */ name, /** @type {Uint8Array} */ data)=>{
                values.set(name, data);
                return values.size;
            },
            // Answered later, on the event loop.
            get: async(/** @type {string} */ name)=>{
                await new Promise(resolve=>setTimeout(resolve, 5));
                return values.get(name) ?? null;
            },
            fail: ()=>{
                throw new Error('no such key');
            },
        } });
        const serving = system.serve();
        const answers = await blockingThread(b, `
            const set = [link.ask('registry', 'set', ['a', Uint8Array.of(1, 2)]),
                link.ask('registry', 'set', ['b', Uint8Array.of(3)])];
            const got = link.ask('registry', 'get', ['a']);
            let failed = null;
            try { link.ask('registry', 'fail'); } catch (e) { failed = e.message; }
            const unknown = (()=>{ try { link.ask('nobody', 'home'); } catch (e) {
                return e.message; } })();
            return { set, got: [...got], failed, unknown };`);
        assert.deepEqual(answers, { set: [1, 2], got: [1, 2], failed: 'no such key',
            unknown: 'link: nothing answers nobody.home' });
        system.close();
        await serving;
    });

test('the serving side asks a blocked side back while it waits, and is answered',
    { timeout: 20000 }, async()=>{
        const { a, b } = createLinkMemory();
        /** @type {ReturnType<typeof openLink>} */
        let system;
        system = open(a, { windows: {
            find: async(/** @type {string} */ title)=>
                [await system.call('endpoint', 'describe', [title]), 'found'],
        } });
        const serving = system.serve();
        const answer = await blockingThread(b,
            'return link.ask(\'windows\', \'find\', [\'Game\']);',
            '{ endpoint: { describe: title => "window " + title } }');
        assert.deepEqual(answer, ['window Game', 'found']);
        assert.equal(system.figures().promiseCalls, 1);
        assert.equal(system.figures().calls, 1);
        system.close();
        await serving;
    });

test('two blocked sides: one\'s call needs the other, which is itself waiting on the server',
    { timeout: 20000 }, async()=>{
        const one = createLinkMemory();
        const two = createLinkMemory();
        /** @type {() => void} */
        let release = ()=>{};
        const held = new Promise(resolve=>{
            release = ()=>resolve('released');
        });
        /** @type {() => void} */
        let holding = ()=>{};
        const heldAt = new Promise(resolve=>{
            holding = ()=>resolve(null);
        });
        // The second side waits here until the first's call is done.
        const toTwo = open(two.a, { system: { hold: ()=>{
            holding();
            return held;
        } } });
        const toOne = open(one.a, { windows: {
            post: async(/** @type {number} */ value)=>{
                const echoed = await toTwo.call('endpoint', 'take', [value]);
                release();
                return echoed;
            },
        } });
        const serving = [toOne.serve(), toTwo.serve()];
        const second = blockingThread(two.b, 'return link.ask(\'system\', \'hold\');',
            '{ endpoint: { take: value => value * 2 } }');
        // The second's call is here, so the second waits on it, before the first asks.
        await heldAt;
        const first = blockingThread(one.b, 'return link.ask(\'windows\', \'post\', [21]);');
        assert.deepEqual(await Promise.all([first, second]), [42, 'released']);
        toOne.close();
        toTwo.close();
        await Promise.all(serving);
    });

test('calls back and forth nest forty deep, each answered at its own depth', { timeout: 20000 },
    async()=>{
        const { a, b } = createLinkMemory({ capacity: 4096 });
        // Two blocking sides: each answers `down(n)` by asking the other for `down(n - 1)`.
        const handlers = `{ t: { down: n => n === 0 ? [] : [n,`
            + ` ...link.ask('t', 'down', [n - 1])] } }`;
        const other = kept(new Worker(`
            const { workerData } = require('node:worker_threads');
            import(workerData.module).then(({ openLink })=>{
                let link;
                link = openLink(workerData.end, ${handlers});
                // Serves until the link closes.
                const seen = () => link.bell.seen();
                for (;;) {
                    const s = seen(); link.pump(); if (link.closed()) break; link.bell.wait(s);
                }
            });`, { eval: true, workerData: { module: LINK, end: a } }));
        const answer = await blockingThread(b,
            'const got = link.ask(\'t\', \'down\', [40]);'
            + ' link.close(); return got;', handlers);
        assert.deepEqual(answer, Array.from({ length: 40 }, (_, i)=>40 - i));
        await other.terminate();
    });

test('two blocked sides call each other at once, each served while it waits', { timeout: 20000 },
    async()=>{
        const { a, b } = createLinkMemory();
        const gate = new Int32Array(new SharedArrayBuffer(4));
        const body = (/** @type {string} */ name)=>`
            Atomics.add(workerData.gate, 0, 1);
            while (Atomics.load(workerData.gate, 0) < 2) {}
            const got = [];
            for (let i = 0; i < 200; i++) got.push(link.ask('t', 'twice', [i]));
            // The other may still be asking: serve it until it says it is done.
            link.ask('t', 'done', []);
            while (!globalThis.done) {
                const s = link.bell.seen();
                link.pump();
                if (!globalThis.done) link.bell.wait(s, 1000);
            }
            return got.every((v, i) => v === '${name}' + 2 * i);`;
        const run = (/** @type {any} */ end, /** @type {string} */ name)=>new Promise((resolve, reject)=>{
            const worker = kept(new Worker(`
                const { workerData, parentPort } = require('node:worker_threads');
                import(workerData.module).then(({ openLink })=>{
                    const link = openLink(workerData.end, { t: {
                        twice: n => '${name === 'a' ? 'b' : 'a'}' + 2 * n,
                        done: () => { globalThis.done = true; } } });
                    parentPort.postMessage((()=>{ ${body(name)} })());
                });`, { eval: true, workerData: { module: LINK, end, gate } }));
            worker.once('message', value=>{
                worker.terminate();
                resolve(value);
            });
            worker.once('error', reject);
        });
        assert.deepEqual(await Promise.all([run(a, 'a'), run(b, 'b')]), [true, true]);
    });

test('a side waiting on a call of its own handles the calls after it in their order, each once',
    { timeout: 20000 }, async()=>{
        const { a, b } = createLinkMemory();
        /** @type {any[]} */
        const read = [];
        const system = open(a, {
            processes: { start: ()=>{
                read.push(system.call('parent', 'read', [1]), system.call('parent', 'read', [2]));
                return true;
            } },
            volume: { get: (/** @type {number} */ n)=>n * 10 },
        });
        const serving = system.serve();
        const order = await blockingThread(b, `
            link.ask('processes', 'start', []);
            return globalThis.order;`, `{ parent: { read: n=>{
                (globalThis.order ??= []).push('in ' + n);
                const got = link.ask('volume', 'get', [n]);
                globalThis.order.push('out ' + n);
                return got;
            } } }`);
        assert.deepEqual(await Promise.all(read), [10, 20]);
        assert.deepEqual(order, ['in 1', 'in 2', 'out 2', 'out 1'],
            'each once; the second, come while the first waited, handled inside that wait');
        system.close();
        await serving;
    });

test('answers that come out of nesting order each reach the wait they are for', { timeout: 20000 },
    async()=>{
        const { a, b } = createLinkMemory();
        /** @type {(value: string) => void} */
        let answerOuter = ()=>{};
        /** @type {ReturnType<typeof openLink>} */
        let system;
        system = open(a, { t: {
            // The outer call is answered only once the inner one is asked...
            outer: ()=>{
                system.call('side', 'nest', []).catch(()=>{});
                return new Promise(resolve=>{
                    answerOuter = resolve;
                });
            },
            // ... and before it: the blocked side's outer wait has its
            // answer while its inner wait still waits.
            inner: ()=>{
                answerOuter('outer');
                return new Promise(resolve=>setTimeout(()=>resolve('inner'), 20));
            },
        } });
        const serving = system.serve();
        const got = await blockingThread(b, `
            const outer = link.ask('t', 'outer', []);
            return { outer, inner: globalThis.inner };`, `{ side: { nest: ()=>{
                globalThis.inner = link.ask('t', 'inner', []);
            } } }`);
        assert.deepEqual(got, { outer: 'outer', inner: 'inner' });
        system.close();
        await serving;
    });

test('a failure crosses with what it says of itself, not only its message', { timeout: 20000 },
    async()=>{
        const { a, b } = createLinkMemory();
        const system = open(a, { volume: {
            read: ()=>{
                throw Object.assign(new Error('blocks are missing'),
                    { code: 'BLOCK_MISS', blocks: [{ index: 3, offset: 0, packed: 7 }],
                        drop: ()=>0 });
            },
        } });
        const serving = system.serve();
        const answer = await blockingThread(b, `
            try { link.ask('volume', 'read'); return null; }
            catch (e) { return { message: e.message, code: e.code, blocks: e.blocks,
                drop: e.drop }; }`);
        assert.deepEqual(answer, { message: 'blocks are missing', code: 'BLOCK_MISS',
            blocks: [{ index: 3, offset: 0, packed: 7 }], drop: undefined });
        system.close();
        await serving;
        // And the other way, to a promise: a link of its own, b's side being the worker's.
        const other = createLinkMemory();
        const caller = open(other.a, {});
        const back = open(other.b, { endpoint: { fail: ()=>{
            throw Object.assign(new Error('no window'), { code: 1400 });
        }, failOdd: ()=>{
            const e = new Error('odd');
            Object.defineProperty(e, '__proto__', { value: { code: 7 }, enumerable: true,
                writable: true, configurable: true });
            throw e;
        } } });
        const asked = caller.call('endpoint', 'fail');
        back.pump();
        caller.pump();
        await assert.rejects(asked, (/** @type {any} */ e)=>e.code === 1400
            && e.message === 'no window');
        // A property named __proto__ crosses as its own, the failure still an Error.
        const askedOdd = caller.call('endpoint', 'failOdd');
        back.pump();
        caller.pump();
        await assert.rejects(askedOdd, (/** @type {any} */ e)=>Object.getPrototypeOf(e)
            === Error.prototype && e.code === undefined
            && Object.getOwnPropertyDescriptor(e, '__proto__')?.value.code === 7);
        caller.close();
    });

test('an answer that cannot cross reaches the caller as a failure, and the link goes on',
    { timeout: 20000 }, async()=>{
        const { a, b } = createLinkMemory();
        const system = open(a, { odd: { handler: ()=>()=>0, plain: ()=>42 } });
        const serving = system.serve();
        const answer = await blockingThread(b, `
            let failed = null;
            try { link.ask('odd', 'handler', []); }
            catch (e) { failed = e.message; }
            return { failed, after: link.ask('odd', 'plain', []) };`);
        system.close();
        await serving;
        assert.match(answer.failed, /cannot cross/);
        assert.equal(answer.after, 42);
    });

test('calls that together overflow the ring all cross, the writer waiting for room',
    { timeout: 20000 }, async()=>{
        const { a, b } = createLinkMemory({ capacity: 4096 });
        let total = 0;
        const system = open(a, { sink: { take: (/** @type {Uint8Array} */ bytes)=>{
            total += bytes.length;
            return total;
        } } });
        const serving = system.serve();
        const answer = await blockingThread(b, `
            let last = 0;
            for (let i = 0; i < 64; i++) last = link.ask('sink', 'take', [new Uint8Array(1500)]);
            return last;`);
        assert.equal(answer, 64 * 1500);
        system.close();
        await serving;
    });

test('a value whose record reaches the reader\'s place to gather in crosses in parts, whole;'
    + ' one past it is refused at the sender, nothing sent', ()=>{
    for (const gather of [undefined, 6000])
    {
        const { a, b } = createLinkMemory({ capacity: 4096, gather });
        assert.equal(a.gatherIn.bytes, gather ?? 4096, 'a ring\'s bytes by default');
        /** @type {string[]} */
        const got = [];
        const sender = openLink(a, {}, { lendFrom: Infinity });
        const reader = openLink(b,
            { t: { m: (/** @type {string} */ text)=>void got.push(text) } });
        // The method named first: a name goes before its first call's record.
        sender.tell('t', 'm', ['']);
        reader.pump();
        got.length = 0;
        const sent = sender.figures().sent;
        const over = 'x'.repeat(8000);
        /** @type {unknown} */
        let refused = null;
        try
        {
            sender.tell('t', 'm', [over]);
        }
        catch (e){
            refused = e;
        }
        assert.ok(refused instanceof RangeError, `refused: ${refused}`);
        const said = /a record of (\d+) bytes, longer than the (\d+) .*gather.*lend.*link\.buffer/
            .exec(String(refused));
        assert.ok(said !== null, `${refused}`);
        const limit = Number(said[2]);
        assert.equal(limit, gather ?? 4096, 'the limit named');
        assert.equal(sender.figures().sent, sent, 'nothing sent');
        reader.pump();
        assert.deepEqual(got, [], 'nothing came');
        // The same value cut to the longest record: its record of the limit goes in parts.
        const fits = 'y'.repeat(limit - (Number(said[1]) - over.length));
        sender.tell('t', 'm', [fits]);
        assert.ok(sender.figures().sent > sent + 1, 'in parts');
        reader.pump();
        assert.deepEqual(got, [fits], 'whole and right');
        assert.throws(()=>sender.tell('t', 'm', [`${fits}z`]), RangeError, 'a byte more');
        reader.pump();
        assert.deepEqual(got, [fits], 'and nothing of it came');
        sender.close();
        reader.close();
    }
});

test('bytes the stash cannot hold cross copied only within the reader\'s place: past it the'
    + ' value is refused at the sender, a blocking send thrown, a call rejected', async()=>{
    const bytes = Uint8Array.from({ length: 8000 }, (_, k)=>k * 7);
    for (const gather of [undefined, 16384])
    {
        // A stash of 4 KiB never holds 8000 bytes at once: they cross copied, if at all.
        const { a, b } = createLinkMemory({ capacity: 4096, stash: 4096, gather });
        /** @type {number[]} */
        const got = [];
        const sender = openLink(a, {});
        const reader = openLink(b, { t: { m: (/** @type {Uint8Array} */ view)=>{
            got.push(view.length, view[7999]);
        } } });
        sender.tell('t', 'm', [new Uint8Array(4)]);
        reader.pump();
        got.length = 0;
        const sent = sender.figures().sent;
        if (gather === undefined)
        {
            assert.throws(()=>sender.tell('t', 'm', [bytes]),
                /record of \d+ bytes, longer than the 4096 .*lend.*link\.buffer/);
            const call = sender.call('t', 'm', [bytes]);
            await assert.rejects(call, RangeError, 'a call rejected');
            assert.equal(sender.figures().sent, sent, 'nothing sent');
            reader.pump();
            assert.deepEqual(got, [], 'nothing came');
        }
        else
        {
            sender.tell('t', 'm', [bytes]);
            reader.pump();
            assert.deepEqual(got, [8000, bytes[7999]], 'copied whole, within the place');
        }
        sender.close();
        reader.close();
    }
});

test('a call and an answer longer than a ring holds cross in parts, whole and in order',
    { timeout: 20000 }, async()=>{
        const { a, b } = createLinkMemory({ capacity: 64 * 1024, gather: 1 << 20 });
        const big = (/** @type {number} */ size, /** @type {number} */ seed)=>
            Uint8Array.from({ length: size }, (_, at)=>(at * 31 + seed) & 0xff);
        const system = open(a, { volume: {
            read: (/** @type {number} */ size)=>big(size, 7),
            sum: (/** @type {Uint8Array} */ bytes)=>bytes.reduce((sum, byte)=>(sum + byte) >>> 0, 0),
        } });
        const serving = system.serve();
        const answer = await blockingThread(b, `
            const read = link.ask('volume', 'read', [300000]);
            const small = link.ask('volume', 'read', [16]);
            const sent = Uint8Array.from({ length: 200000 }, (_, at)=>(at * 31 + 3) & 0xff);
            const sum = link.ask('volume', 'sum', [sent]);
            return { length: read.length, head: [...read.subarray(0, 4)],
                tail: [...read.subarray(-4)], small: small.length, sum };`);
        system.close();
        await serving;
        const expected = big(300000, 7);
        assert.deepEqual(answer, {
            length: 300000, head: [...expected.subarray(0, 4)], tail: [...expected.subarray(-4)],
            small: 16, sum: big(200000, 3).reduce((sum, byte)=>(sum + byte) >>> 0, 0),
        });
    });

test('a side counts what it asked of the other and how long it waited, by target and method',
    { timeout: 20000 }, async()=>{
        const { a, b } = createLinkMemory();
        const system = open(a, { registry: { get: ()=>1 }, ids: { take: ()=>2 } });
        const serving = system.serve();
        const counted = await blockingThread(b, `
            for (let i = 0; i < 3; i++) link.ask('registry', 'get', []);
            link.ask('ids', 'take', []);
            return link.figures();`);
        system.close();
        await serving;
        assert.equal(counted.calls, 4);
        assert.equal(counted.promiseCalls, 0);
        assert.deepEqual(counted.asked.map((/** @type {any} */ row)=>[row.name, row.count]).sort(),
            [['ids.take', 1], ['registry.get', 3]]);
        assert.ok(counted.waitedMs > 0 && counted.asked.every((/** @type {any} */ row)=>
            row.waitedMs > 0), 'each blocked for its answer');
    });

test('what a side said before the link closed is heard', { timeout: 20000 }, async()=>{
    const { a, b } = createLinkMemory();
    /** @type {number[]} */
    const heard = [];
    const system = open(a, { events: { emit: (/** @type {number} */ n)=>void heard.push(n) } });
    const serving = system.serve();
    await new Promise(resolve=>setImmediate(resolve));
    // The other side tells and ends while this thread is held, and the link
    // is closed before the serving side had a turn to look.
    const done = new Int32Array(new SharedArrayBuffer(4));
    const worker = kept(new Worker(`
        const { workerData } = require('node:worker_threads');
        import(workerData.module).then(({ openLink })=>{
            const link = openLink(workerData.end, {});
            for (let i = 0; i < 20; i++) link.call('events', 'emit', [i]);
            Atomics.store(workerData.done, 0, 1);
            Atomics.notify(workerData.done, 0);
        });`, { eval: true, workerData: { module: LINK, end: b, done } }));
    Atomics.wait(done, 0, 0, 10000);
    system.close();
    await serving;
    await worker.terminate();
    assert.deepEqual(heard, [...Array(20).keys()]);
});

test('a closed link fails the calls still waiting on it and every call after, on both sides',
    { timeout: 20000 }, async()=>{
        const { a, b } = createLinkMemory();
        const system = open(a, {});
        const serving = system.serve();
        // The other side never answers: a thread that died.
        const gone = open(b, {});
        const asked = system.call('endpoint', 'find', [7]);
        const told = gone.call('events', 'emit', [1]);
        system.close();
        await serving;
        await assert.rejects(asked, (/** @type {any} */ e)=>e instanceof LinkClosed
            && /endpoint\.find/.test(e.message), 'the waiting call fails');
        await assert.rejects(system.call('endpoint', 'find', [8]), LinkClosed,
            'and a call after the close fails at once');
        assert.equal(system.figures().promiseCalls, 1, 'a refused call never took an id');
        assert.throws(()=>system.ask('endpoint', 'find', [9]), LinkClosed,
            'a blocking one too, rather than waiting for good');
        gone.close();
        await assert.rejects(told, LinkClosed, 'the side that serves nothing fails its own');
    });

test('a side that closes the link closes it for the other, and a call in another thread waiting'
    + ' for room to write is let go', { timeout: 40_000 }, async t=>{
    const memory = createLinkMemory({ capacity: 4096 });
    const here = open(memory.a, {});
    const there = open(memory.b, { echo: { back: (/** @type {any} */ value)=>value } });
    const serving = there.serve();
    here.close();
    await serving;
    await assert.rejects(there.call('echo', 'back', [6]), /closed/);
    assert.throws(()=>there.ask('echo', 'back', [7], 5000), /closed/);

    // A call far longer than the ring, from a thread that may block: its parts
    // fill the ring nobody here reads, and it waits for room - until the close.
    const other = createLinkMemory({ capacity: 4096 });
    const quiet = open(other.a, {});
    const caller = kept(new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData.module).then(({ openLink })=>{
            const link = openLink(workerData.end, {});
            parentPort.postMessage('calling');
            try { link.ask('nobody', 'home',
                [new Uint8Array(1 << 16)]); parentPort.postMessage('answered'); }
            catch (e) { parentPort.postMessage(e.message); }
        });`, { eval: true, workerData: { module: LINK, end: other.b } }));
    caller.unref();
    t.after(()=>caller.terminate());
    /** @type {string[]} */
    const said = [];
    const ended = new Promise((resolve, reject)=>{
        caller.on('message', message=>{
            said.push(message);
            if (message !== 'calling')
            {
                resolve(message);
            }
        });
        caller.once('error', reject);
    });
    while (said.length === 0)
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
    // Long enough for the call's parts to fill the ring and the caller to sleep.
    await new Promise(resolve=>setTimeout(resolve, 200));
    quiet.close();
    assert.match(String(await ended), /closed/, 'the waiting call was let go');
});

test('a record is decoded where it lies in the ring, not copied out of it first', async()=>{
    const { a, b } = createLinkMemory();
    /** @type {number[][]} */
    const taken = [];
    const system = open(a, {});
    const other = open(b, { endpoint: {
        take: (/** @type {number[]} */ values)=>void taken.push(values),
    } });
    const values = Array.from({ length: 200 }, (_, i)=>i * 7);
    const told = system.call('endpoint', 'take', [values]);
    /** @type {number[]} */
    const copied = [];
    const slice = Uint8Array.prototype.slice;
    Uint8Array.prototype.slice = function(/** @type {any[]} */ ...args){
        if (this.buffer instanceof SharedArrayBuffer)
        {
            copied.push(this.length);
        }
        return slice.apply(this, /** @type {any} */ (args));
    };
    try
    {
        other.pump();
    }
    finally
    {
        Uint8Array.prototype.slice = slice;
    }
    assert.deepEqual(taken, [values]);
    // What the decoder copies are the record's short strings: the target and
    // the method's names. A copy of the whole record is the bytes of 200 values.
    assert.ok(copied.every(length=>length < 64), `copied out of the ring: ${copied.join(', ')}`);
    system.pump();
    assert.equal(await told, undefined);
});

test('a blocking call to a side of the same thread is served in place, values and words', ()=>{
    const { a, b } = createLinkMemory();
    const served = open(a, { math: { double: (/** @type {number} */ n)=>n * 2 } }, {
        words: (request, answer)=>{
            answer[0] = request[0] + request[1];
        },
    });
    const asking = open(b, {});
    // The serving side has no turn of its own: this thread is held by the asks.
    assert.equal(asking.ask('math', 'double', [21]), 42);
    asking.request[0] = 40;
    asking.request[1] = 2;
    asking.sendWords();
    asking.waitWords();
    assert.equal(asking.answer[0], 42);
    // One whose answer waits for this thread's event loop could never come.
    const { a: a2, b: b2 } = createLinkMemory();
    open(a2, { slow: { one: async()=>1 } });
    assert.throws(()=>open(b2, {}).ask('slow', 'one'), /in this thread and answered nothing/);
    served.close();
});

test('word calls go both ways at once, nested, and a failure crosses as a value', ()=>{
    const { a, b } = createLinkMemory({ words: 2 });
    /** @type {ReturnType<typeof openLink>} */
    let process;
    // The executor of a slice: it calls back for each trap while the slice is out.
    const executor = open(b, {});
    process = open(a, {}, { words: (request, answer)=>{
        if (request[0] < 0)
        {
            throw Object.assign(new Error('no handler'), { code: 5 });
        }
        answer[0] = request[0] * 10;
    } });
    process.request[0] = 3;
    process.sendWords();
    assert.equal(process.answered(), false);
    assert.throws(()=>process.sendWords(), /another is out/, 'one word call at a time');
    const run = executor.takeWords();
    assert.ok(run !== null && run[0] === 3);
    assert.equal(executor.takeWords(), null, 'taken once');
    /** @type {number[]} */
    const traps = [];
    for (let trap = 1; trap <= 3; trap++)
    {
        executor.request[0] = trap;
        executor.sendWords();
        executor.waitWords();
        traps.push(executor.answer[0]);
    }
    executor.request[0] = -1;
    executor.sendWords();
    assert.throws(()=>executor.waitWords(), (/** @type {any} */ e)=>e.code === 5
        && e.message === 'no handler');
    executor.reply[0] = traps.reduce((x, y)=>x + y, 0);
    executor.answerWords();
    assert.throws(()=>executor.answerWords(), /no call taken/);
    assert.equal(process.answered(), true);
    assert.equal(process.answer[0], 60);
    assert.equal(process.answered(), false, 'taken once');
    executor.close();
    assert.throws(()=>process.sendWords(), LinkClosed);
});

test('calls in place: bytes each way, several out at once, answers read where they lie, in order',
    async()=>{
        const { a, b } = createLinkMemory({ words: 4, slots: 4 });
        /** @type {number[]} */
        const seen = [];
        // The answer: the request's bytes doubled, as long as the request says.
        const server = open(a, {}, { words: (request, answer, length)=>{
            const bytes = new Uint8Array(request.buffer, request.byteOffset, length);
            const out = new Uint8Array(answer.buffer, answer.byteOffset, length);
            seen.push(bytes[0]);
            for (let n = 0; n < length; n++)
            {
                out[n] = bytes[n] * 2;
            }
            if (bytes[0] === 99)
            {
                throw Object.assign(new Error('refused'), { code: 7 });
            }
            return bytes[0] === 98 ? 17 : length;
        } });
        const asking = open(b, {});
        const later = [1, 2, 3].map(tag=>asking.callBytes([tag, tag], answer=>[...answer]));
        assert.deepEqual(asking.askBytes([4, 5, 6], answer=>[...answer]), [8, 10, 12],
            'its own answer, read in place, after the calls before it');
        assert.deepEqual(await Promise.all(later), [[2, 2], [4, 4], [6, 6]]);
        assert.deepEqual(seen, [1, 2, 3, 4], 'answered in the order they went');
        assert.throws(()=>asking.askBytes([99], ()=>null), (/** @type {any} */ e)=>e.code === 7
            && e.message === 'refused');
        assert.throws(()=>asking.askBytes([98], ()=>null), /an answer of 17 bytes, a slot holds 16/);
        assert.throws(()=>asking.askBytes(new Uint8Array(17), ()=>null), /a slot holds 16/);
        assert.deepEqual(asking.askBytes([], answer=>answer.length), 0, 'no bytes either way');
        server.close();
        await assert.rejects(asking.callBytes([1], ()=>null), LinkClosed);
    });

test('a failure too long for the link reaches its caller cut, and the calls after it are answered',
    { timeout: 20000 }, async()=>{
        // A word handler's failure of 5000 characters over a link of 1 KiB, its caller in a
        // thread of its own: the slot is answered all the same.
        const { a, b } = createLinkMemory({ capacity: 1024, words: 4, slots: 2 });
        let first = true;
        const server = open(a, {}, { words: (request, answer)=>{
            if (first)
            {
                first = false;
                throw Object.assign(new Error('x'.repeat(5000)), { code: 'TOO_MUCH' });
            }
            answer[0] = request[0] + 1;
            return 4;
        } });
        const serving = server.serve();
        const asked = await blockingThread(b, `
            const said = [];
            for (let k = 0; k < 4; k++)
            {
                try
                {
                    said.push(link.askBytes([k, 0, 0, 0], answer=>answer[0], 60));
                }
                catch (e)
                {
                    said.push([e.name, e.failureName, e.code, e.length, e.message.length]);
                }
            }
            return said;`);
        const [cut, ...rest] = /** @type {any[]} */ (asked);
        assert.deepEqual(cut.slice(0, 3), ['LinkFailureCut', 'Error', 'TOO_MUCH'],
            'the first call fails with its failure cut, its name and code kept');
        assert.ok(cut[3] > 5000 && cut[4] < 1024, `its whole length said (${cut[3]}), cut to fit`);
        assert.deepEqual(rest, [2, 3, 4], 'the calls after it answered');
        server.close();
        await serving;
    });

test('an answer too long for the link fails its call, and so does a failure too long: cut, never'
    + ' thrown by the pump of the side that answers', async()=>{
    const { a, b } = createLinkMemory({ capacity: 128 });
    const server = open(a, { t: {
        big: ()=>'y'.repeat(4000),
        fails: ()=>{
            throw new TypeError('z'.repeat(4000));
        },
        small: ()=>5,
    } });
    const asking = open(b, {});
    const big = asking.call('t', 'big', []);
    const fails = asking.call('t', 'fails', []);
    const small = asking.call('t', 'small', []);
    for (let k = 0; k < 8; k++)
    {
        server.pump();
        asking.pump();
    }
    await assert.rejects(big, (/** @type {any} */ e)=>e instanceof LinkFailureCut
        && e.failureName === 'LinkRecordRefused' && e.length > 128
        && /^link: a failure of \d+ bytes, longer than the link carries, cut: LinkRecordRefused:/
            .test(e.message));
    await assert.rejects(fails, (/** @type {any} */ e)=>e instanceof LinkFailureCut
        && e.failureName === 'TypeError' && e.length > 4000 && e.message.endsWith('z'));
    assert.equal(await small, 5, 'the call after them answered');
});

test('a failure cut on the smallest ring: what does not fit goes, its length always crosses',
    async()=>{
        const { a, b } = createLinkMemory({ capacity: 64 });
        const server = open(a, { t: { fails: ()=>{
            throw Object.assign(new Error('m'.repeat(300)), { name: 'n'.repeat(300),
                code: 'c'.repeat(300) });
        } } });
        const asking = open(b, {});
        const fails = asking.call('t', 'fails', []);
        for (let k = 0; k < 8; k++)
        {
            server.pump();
            asking.pump();
        }
        await assert.rejects(fails, (/** @type {any} */ e)=>e instanceof LinkFailureCut
            && e.length > 900 && e.failureName.length < 300 && e.code === undefined
            && /^n*$/.test(e.failureName));
    });

test('a failure cut on the smallest link, with no place to gather in or one too short for its'
    + ' empty form, crosses as its length alone; the side that answers does not throw',
async()=>{
    // A ring of 64 bytes carries 28 at most; a cut's empty form ([length, '', null, '']) takes
    // 30 with the record's head, its length alone 14.
    for (const gather of [0, 28, 29, 30])
    {
        const { a, b } = createLinkMemory({ capacity: 64, gather });
        // A method's name short enough for its own record to cross the smallest ring.
        const server = open(a, { t: { f: ()=>{
            throw Object.assign(new Error('m'.repeat(300)), { code: 'c' });
        } } });
        const asking = open(b, {});
        const fails = asking.call('t', 'f', []);
        for (let k = 0; k < 8; k++)
        {
            server.pump();
            asking.pump();
        }
        await assert.rejects(fails, (/** @type {any} */ e)=>e instanceof LinkFailureCut
            && e.length > 300 && e.failureName === '' && e.code === undefined,
        `gather ${gather}: the call fails with the cut`);
        server.close();
        asking.close();
        // A word call's failure goes the same way, its server in this thread.
        const words = createLinkMemory({ capacity: 64, gather, words: 1 });
        const answers = open(words.a, {}, { words: ()=>{
            throw new Error('w'.repeat(300));
        } });
        const asks = open(words.b, {});
        assert.throws(()=>asks.askBytes([1, 2, 3, 4], answer=>answer[0], 1000),
            (/** @type {any} */ e)=>e instanceof LinkFailureCut && e.length > 300,
            `gather ${gather}: the word call fails with the cut`);
        answers.close();
        asks.close();
    }
});

test('a call in place made inside the wait for another takes the next slot; with none'
    + ' left it is refused, said', async()=>{
    for (const slots of [2, 1])
    {
        const { a, b } = createLinkMemory({ words: 2, slots });
        /** @type {ReturnType<typeof openLink>} */
        let asking;
        // The side asked calls back with a value before it answers: the asking
        // side answers that inside its wait, with a call in place of its own.
        const server = open(a, {}, { words: (request, answer)=>{
            answer[0] = request[0] + 1;
        } });
        let inner = /** @type {any} */ (null);
        asking = open(b, { back: { now: ()=>{
            try
            {
                inner = asking.askBytes([7, 0, 0, 0], answer=>answer[0]);
            }
            catch (e){
                inner = String(e);
            }
            return null;
        } } });
        const back = server.call('back', 'now');
        // The value call is in before the call in place's answer.
        assert.equal(asking.askBytes([1, 0, 0, 0], answer=>answer[0]), 2);
        server.pump();
        assert.equal(await back, null, 'the value call answered too');
        assert.equal(inner, slots === 2 ? 8 :
            'Error: link: a call in place: every call in place is out (1)');
        server.close();
    }
});

test('memory that is no link is refused', ()=>{
    const { a } = createLinkMemory();
    assert.throws(()=>open({ ...a, words: new Int32Array(new SharedArrayBuffer(64)) }), /not a link/);
    assert.throws(()=>createLinkMemory({ words: -1 }), RangeError);
});

test('an answer in place is read before its slot is anyone else\'s: a call made inside the read is '
    + 'refused, the answer read intact', ()=>{
    const { a, b } = createLinkMemory({ words: 1, slots: 1 });
    const server = open(a, {}, { words: (request, answer)=>{
        answer[0] = request[0];
    } });
    const asking = open(b, {});
    let nested = /** @type {any} */ (null);
    const read = asking.askBytes([17, 0, 0, 0], answer=>{
        const before = answer[0];
        try
        {
            nested = asking.askBytes([42, 0, 0, 0], inner=>inner[0]);
        }
        catch (e){
            nested = String(e);
        }
        return [before, answer[0]];
    });
    assert.deepEqual(read, [17, 17], 'the outer answer, as it was');
    assert.match(nested, /every call in place is out/);
    assert.equal(asking.askBytes([5, 0, 0, 0], answer=>answer[0]), 5, 'the slot free again after');
    server.close();
});

test('a call in place whose slot was found free by waiting takes the slot of its own number, '
    + 'whatever was called while it waited', async()=>{
    const { a, b } = createLinkMemory({ words: 1, slots: 2 });
    /** @type {number[]} */
    const seen = [];
    const server = open(a, {}, { words: (request, answer)=>{
        seen.push(request[0] & 255);
        answer[0] = request[0];
    } });
    /** @type {ReturnType<typeof openLink>} */
    let asking;
    let inner = 0;
    asking = open(b, { back: { now: ()=>{
        inner = asking.askBytes([33, 0, 0, 0], answer=>answer[0]);
        return null;
    } } });
    // In before the calls in place: handled in the wait the third one makes for a slot.
    const back = server.call('back', 'now');
    const first = asking.callBytes([11, 0, 0, 0], answer=>answer[0]);
    const second = asking.callBytes([22, 0, 0, 0], answer=>answer[0]);
    const outer = asking.askBytes([44, 0, 0, 0], answer=>answer[0]);
    server.pump();
    assert.deepEqual([await first, await second, inner, outer], [11, 22, 33, 44]);
    assert.deepEqual(seen, [11, 22, 33, 44], 'the server read each request once, in order');
    assert.equal(await back, null);
    server.close();
});

test('a word call\'s request is written where no call out lies, whatever it waits for to be sent',
    async()=>{
        const { a, b } = createLinkMemory({ words: 1, slots: 1 });
        const server = open(a, {}, { words: (request, answer)=>{
            answer[0] = request[0];
        } });
        const asking = open(b, {});
        const first = asking.callBytes([17, 0, 0, 0], answer=>answer[0]);
        asking.request[0] = 42;
        asking.sendWords();
        asking.waitWords();
        assert.equal(asking.answer[0], 42);
        assert.equal(await first, 17, 'the call out before it answered with its own request');
        server.close();
    });

test('a hook after a send that throws fails no call: the call is answered, the next has'
    + ' its slot, the failure told', async()=>{
    const { a, b } = createLinkMemory({ words: 1, slots: 1 });
    const server = open(a, {}, { words: (request, answer)=>{
        answer[0] = request[0] + 1;
    } });
    /** @type {unknown[]} */
    const told = [];
    let throws = 1;
    const asking = open(b, {}, { afterSend: ()=>{
        if (throws-- > 0)
        {
            throw new Error('hook failed');
        }
    }, onAfterSendFailure: e=>told.push(e) });
    assert.equal(asking.askBytes([1, 0, 0, 0], answer=>answer[0]), 2);
    assert.equal(asking.askBytes([2, 0, 0, 0], answer=>answer[0]), 3);
    assert.equal(told.length, 0, 'told after the send, not inside it');
    await Promise.resolve();
    assert.equal(told.length, 1);
    assert.match(String(told[0]), /hook failed/);
    assert.equal(asking.figures().afterSendFailures, 1);
    server.close();
});

test('a handler of a failed hook that throws fails no call either: its throw is'
    + ' its own, not the send\'s', { timeout: 20000 }, async()=>{
    const worker = kept(new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData).then(({ createLinkMemory, openLink })=>{
            const { a, b } = createLinkMemory({ words: 1, slots: 1 });
            const server = openLink(a, {}, { words: (request, answer)=>{
                answer[0] = request[0] + 1;
            } });
            const asking = openLink(b, {}, {
                afterSend: ()=>{ throw new Error('hook'); },
                onAfterSendFailure: ()=>{ throw new Error('handler'); },
            });
            const answers = [];
            for (let n = 1; n <= 3; n++)
            {
                try { answers.push(asking.askBytes([n, 0, 0, 0], answer=>answer[0])); }
                catch (e) { answers.push(String(e.message)); }
            }
            parentPort.postMessage({ answers, failures: asking.figures().afterSendFailures });
        });`, { eval: true, workerData: LINK }));
    // Both heard from the start: the handler's throw may come before the
    // answers are read here.
    const message = new Promise(resolve=>worker.once('message', resolve));
    const error = new Promise(resolve=>worker.once('error', resolve));
    const said = /** @type {any} */ (await message);
    assert.deepEqual(said, { answers: [2, 3, 4], failures: 3 },
        'every call answered, its slot free');
    const thrown = await error;
    assert.match(String(thrown), /handler/, 'the handler\'s throw is said where nothing catches it');
});

test('a value longer than the ring crosses to a side of the same thread, and back, as'
    + ' the writer waits for room', { timeout: 20000 }, async()=>{
    // Both sides in one worker: the side waiting for room in its ring is the
    // only one that can read it, by serving the other in place.
    const worker = kept(new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData).then(({ createLinkMemory, openLink })=>{
            const { a, b } = createLinkMemory({ capacity: 256, gather: 1 << 14 });
            const server = openLink(a, { echo: { back: value=>value + '!' } });
            const asking = openLink(b, {});
            const long = 'x'.repeat(1024);
            parentPort.postMessage(asking.ask('echo', 'back', [long]) === long + '!');
            server.close();
        });`, { eval: true, workerData: LINK }));
    const answer = await Promise.race([new Promise(resolve=>worker.once('message', resolve)),
        new Promise(resolve=>setTimeout(()=>resolve('held'), 10000))]);
    assert.equal(answer, true, 'crossed, not held for good');
});

test('two blocked sides each sending a value longer than the ring both cross: each reads the'
    + ' other while it waits for room', { timeout: 30000 }, async()=>{
    const { a, b } = createLinkMemory({ capacity: 256, gather: 1 << 14 });
    const body = `
        const long = 'y'.repeat(2048);
        return link.ask('echo', 'back', [long]) === long + '!';`;
    const handlers = `{ echo: { back: value=>value + '!' } }`;
    const both = Promise.all([blockingThread(a, body, handlers), blockingThread(b, body,
        handlers)]);
    const answer = await Promise.race([both,
        new Promise(resolve=>setTimeout(()=>resolve('held'), 15000))]);
    assert.deepEqual(answer, [true, true], 'both crossed, not held for good');
});

test('a blocking call made while its side waits for room to send a record before it fails, said, '
    + 'rather than wait for good', { timeout: 20000 }, async()=>{
    const worker = kept(new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData).then(({ createLinkMemory, openLink })=>{
            const { a, b } = createLinkMemory({ capacity: 256, gather: 1 << 14 });
            let asking;
            let inner = null;
            // The server calls back as it reads the long value: the asking
            // side handles that while it waits for room, and asks in turn.
            let echoed = 0;
            const server = openLink(a, { echo: { back: value=>(echoed++, value.length) } });
            asking = openLink(b, { nested: { now: ()=>{
                try { inner = asking.ask('echo', 'back', ['z']); }
                catch (e) { inner = String(e.message); }
                return null;
            } } });
            server.call('nested', 'now');
            const length = asking.ask('echo', 'back', ['x'.repeat(1024)]);
            // What is left to come in, come in: a refused call would be here.
            const after = asking.ask('echo', 'back', ['after']);
            server.pump();
            parentPort.postMessage({ length, inner, after, echoed });
            server.close();
        });`, { eval: true, workerData: LINK }));
    const answer = /** @type {any} */ (await Promise.race([new Promise(resolve=>worker.once('message', resolve)),
        new Promise(resolve=>setTimeout(()=>resolve('held'), 10000))]));
    assert.equal(answer.length, 1024);
    assert.match(String(answer.inner), /waits to send a record before it/);
    assert.equal(answer.after, 5, 'the next call goes out');
    assert.equal(answer.echoed, 2, 'the refused call never ran on the other side');
});

test('a blocking call in place with a time waits that long in all, for its slot as for its answer',
    { timeout: 20000 }, async()=>{
    // The other side is in a worker that never answers a call in place: the
    // one slot is out with a promise's call, and the next call's time runs
    // out while it waits for the slot.
        const { a, b } = createLinkMemory({ words: 1, slots: 1 });
        const worker = kept(new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.module).then(({ openLink })=>{
            openLink(workerData.end, {});
            parentPort.postMessage('open');
            setTimeout(()=>{}, 60000);
        });`, { eval: true, workerData: { module: LINK, end: a } }));
        await new Promise(resolve=>worker.once('message', resolve));
        const asking = open(b, {});
        asking.callBytes([1, 0, 0, 0], answer=>answer[0]).catch(()=>{});
        const started = performance.now();
        assert.throws(()=>asking.askBytes([2, 0, 0, 0], answer=>answer[0], 200), /200 ms/);
        const took = performance.now() - started;
        assert.ok(took >= 190 && took < 5000, `${took.toFixed(0)} ms`);
    });

test('a call in place refused by a side that cannot block brings its failure whole, behind any '
    + 'records that side had still to send', { timeout: 30000 }, async()=>{
    // The answering side is a page's own thread: Atomics.wait throws there.
    // It has sent the asking side long calls the ring has no room for yet,
    // and refuses the word call that comes; its failure is a record behind
    // those, and the answer's count must not be published before it is out.
    const { a, b } = createLinkMemory({ capacity: 256, words: 1, slots: 1, gather: 1 << 14 });
    const worker = kept(new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        Atomics.wait = ()=>{ throw new TypeError('a page does not block'); };
        import(workerData.module).then(({ openLink })=>{
            const link = openLink(workerData.end, {}, { words: ()=>{
                throw Object.assign(new Error('refused'), { code: 7 });
            } });
            for (let i = 0; i < 40; i++)
            {
                link.call('sink', 'take', ['x'.repeat(300)]).catch(()=>{});
            }
            link.serve();
            parentPort.postMessage('serving');
        });`, { eval: true, workerData: { module: LINK, end: a } }));
    await new Promise(resolve=>worker.once('message', resolve));
    let taken = 0;
    const asking = open(b, { sink: { take: ()=>{
        taken++;
        return null;
    } } });
    asking.request[0] = 1;
    asking.sendWords();
    assert.throws(()=>asking.waitWords(10000), (/** @type {any} */ e)=>e.message === 'refused' && e.code === 7,
        'the failure the other side threw, not "a call in place failed"');
    assert.ok(taken > 0, 'the records before it were read on the way');
});

test('what a side that cannot block holds for a reader that does not read is counted at its most',
    ()=>{
        // Unbounded until measured: the most held is what a bound would be set by.
        // Every call as on a page's own thread: a side asks whether it may block at
        // each send, not once at its opening.
        asOnAPage(()=>{
            const { a } = createLinkMemory({ capacity: 256, words: 1, slots: 1, gather: 1 << 14 });
            const link = openLink(a);
            for (let i = 0; i < 10; i++)
            {
                link.call('sink', 'take', ['x'.repeat(300)]).catch(()=>{});
            }
            const { unsentBytesPeak, waitingPeak } = link.figures();
            assert.ok(unsentBytesPeak >= 9 * 300, `${unsentBytesPeak} bytes held at the most`);
            assert.equal(waitingPeak, 10);
            link.close();
        });
    });

test('a side that cannot block refuses a call past its bounds as not sent, and keeps the rest',
    async()=>{
        // A reader that stopped reading: past the bytes held for it, and past
        // the calls waiting, a new call is not made - LinkNotSent, counted -
        // and the calls admitted before it are still the side's, unrefused.
        // Every call as on a page's own thread, its opening and its sends alike.
        await asOnAPage(async()=>{
            const { a, b } = createLinkMemory({ capacity: 256, words: 1, slots: 1,
                gather: 1 << 14 });
            const bytes = openLink(a, {}, { unsentLimit: 1000 });
            const calls = openLink(b, {}, { waitingLimit: 2 });
            /** @type {Promise<unknown>[]} */
            const admitted = [];
            let refused = null;
            for (let i = 0; i < 10 && refused === null; i++)
            {
                const made = bytes.call('sink', 'take', ['x'.repeat(300)]);
                admitted.push(made);
                refused = await Promise.race([made.then(()=>null, e=>e),
                    new Promise(resolve=>setTimeout(()=>resolve(null), 5))]);
            }
            assert.ok(refused instanceof LinkNotSent, `${refused}: refused as not sent`);
            assert.match(String(refused.message), /the 1000 this side admits/);
            assert.equal(bytes.figures().refused, 1);
            assert.ok(bytes.figures().unsentBytesPeak < 1000 + 400,
                'never held past its bound and one record');
            assert.equal(bytes.figures().waitingPeak, admitted.length - 1,
                'the calls before it still wait');

            calls.call('sink', 'take', [1]).catch(()=>{});
            calls.call('sink', 'take', [2]).catch(()=>{});
            await assert.rejects(calls.call('sink', 'take', [3]), (/** @type {any} */ e)=>
                e instanceof LinkNotSent && /2 calls wait for their answers/.test(e.message));
            assert.equal(calls.figures().refused, 1);
            bytes.close();
            calls.close();
        });
    });

test('an ask with no room to send in its time fails unsent, and the other side never runs it',
    { timeout: 30000 }, async()=>{
        // Its time held only for the answer: waiting for room it waited for
        // ever; and taken out late, its record would still have gone.
        const { a, b } = createLinkMemory({ capacity: 256, words: 1, slots: 1 });
        const flag = new Int32Array(new SharedArrayBuffer(4));
        const worker = kept(new Worker(`
            const { workerData, parentPort } = require('node:worker_threads');
            import(workerData.module).then(({ openLink })=>{
                let taken = [];
                const link = openLink(workerData.end,
                    { sink: { take: n=>{ taken.push(n); return null; } } });
                const flag = new Int32Array(workerData.flag);
                parentPort.postMessage('open');
                Atomics.wait(flag, 0, 0);
                for (const until = Date.now() + 300; Date.now() < until;) link.pump();
                parentPort.postMessage(taken);
            });`, { eval: true, workerData: { module: LINK, end: b, flag: flag.buffer } }));
        await new Promise(resolve=>worker.once('message', resolve));
        const link = open(a);
        link.call('sink', 'take', [1, 'x'.repeat(150)]).catch(()=>{});
        const started = performance.now();
        assert.throws(()=>link.ask('sink', 'take', [2, 'y'.repeat(150)], 50), /not sent/);
        assert.ok(performance.now() - started < 5000, 'in its time, about');
        const taken = new Promise(resolve=>worker.once('message', resolve));
        Atomics.store(flag, 0, 1);
        Atomics.notify(flag, 0);
        assert.deepEqual(await taken, [1], 'the first call ran, the one that failed never');
    });

/**
 * A sentinel for a promise that has not settled in `ms`: what it settled with, or `waiting`.
 *
 * @param {Promise<unknown>} promise @param {number} ms
 */
const settledIn = (promise, ms)=>Promise.race([promise.then(()=>'made', (/** @type {any} */ e)=>e),
    new Promise(resolve=>setTimeout(()=>resolve('waiting'), ms))]);

test('a call whose time runs out before any of it went is LinkNotSent', async()=>{
    // A page's own thread with the ring full of an earlier call: the next
    // waits unsent, and its time takes it back before the other side can run it.
    const { a } = createLinkMemory({ capacity: 256, words: 1, slots: 1 });
    await asOnAPage(async()=>{
        const link = open(a);
        const first = link.call('sink', 'take', ['y'.repeat(200)]);
        first.catch(()=>{});
        const pending = link.call('sink', 'take', ['x'.repeat(200)], 5);
        const outcome = await settledIn(pending, 100);
        assert.ok(outcome instanceof LinkNotSent, `${outcome}: refused as not sent`);
        assert.match(String(outcome.message), /no room to send it in 5 ms/);
        link.close();
    });
});

test('a call that went and was not answered in time fails as not answered, its answer dropped',
    async()=>{
        const { a, b } = createLinkMemory();
        const server = open(a, { t: { m: ()=>42 } });
        const client = open(b);
        const pending = client.call('t', 'm', [], 5);
        const outcome = await settledIn(pending, 100);
        assert.ok(outcome instanceof LinkNotAnswered, `${outcome}: sent, and not answered`);
        assert.match(String(outcome.message), /t\.m not answered in 5 ms/);
        // Its answer, when it comes, goes to nobody; the next call is answered.
        server.pump();
        client.pump();
        const next = client.call('t', 'm', [], 1000);
        server.pump();
        client.pump();
        assert.equal(await next, 42);
    });

test('a call answered in its time is answered, its timer cleared', async()=>{
    const { a, b } = createLinkMemory();
    const server = open(a, { t: { m: ()=>42 } });
    const client = open(b);
    const pending = client.call('t', 'm', [], 1000);
    server.pump();
    client.pump();
    assert.equal(await pending, 42);
});

test('a call in place whose time runs out waiting for a slot is LinkNotSent', async()=>{
    // No side of this thread answers it: the wait for the slot is a wait, not
    // a served side.
    const { b } = createLinkMemory({ slots: 1, words: 2, capacity: 1024 });
    const client = open(b);
    const first = client.callBytes([1], answer=>answer[0]);
    first.catch(()=>{});
    assert.throws(()=>client.askBytes([2], answer=>answer[0], 5), LinkNotSent);
    client.close();
    await assert.rejects(first, LinkClosed);
});

test('a call in place that went and was not answered in time fails as not answered', async()=>{
    const { a, b } = createLinkMemory({ slots: 1, words: 2, capacity: 1024 });
    const server = open(a, {}, { words: (request, answer)=>{
        answer[0] = request[0];
    } });
    const client = open(b);
    const pending = client.callBytes([1], answer=>answer[0], 5);
    const outcome = await settledIn(pending, 100);
    assert.ok(outcome instanceof LinkNotAnswered, `${outcome}: sent, and not answered`);
    assert.match(String(outcome.message), /a call in place not answered in 5 ms/);
    server.pump();
    client.pump();
    const next = client.callBytes([2], answer=>answer[0], 1000);
    server.pump();
    client.pump();
    assert.equal(await next, 2);
});

test('a call in place answered in its time is answered, its timer cleared', async()=>{
    const { a, b } = createLinkMemory({ slots: 1, words: 2, capacity: 1024 });
    const server = open(a, {}, { words: (request, answer)=>{
        answer[0] = request[0];
    } });
    const client = open(b);
    const pending = client.callBytes([1], answer=>answer[0], 1000);
    server.pump();
    client.pump();
    assert.equal(await pending, 1);
});

test('a record whose time ran out while queued is taken back at the next pump, not sent', async()=>{
    const { a, b } = createLinkMemory({ capacity: 256, words: 1, slots: 1 });
    // As on a page's own thread throughout: a side asks at each call, not once.
    await asOnAPage(async()=>{
        let taken = 0;
        const asking = open(a);
        const serving = open(b, { sink: { take: ()=>{ taken++; return 1; } } });
        const first = asking.call('sink', 'take', ['y'.repeat(200)]);
        const second = asking.call('sink', 'take', ['x'.repeat(200)], 5);
        // No wait at all, and no room: not sent, with no event loop turn.
        const third = asking.call('sink', 'take', ['z'.repeat(200)], 0);
        // The loop is held past the second's time; its timer cannot run.
        const until = performance.now() + 20;
        while (performance.now() < until)
        {
            // hold
        }
        // The first record is longer than the ring: two parts go, the third waits
        // for room. The second stays behind it, and its time passes.
        serving.pump();
        asking.pump();
        serving.pump();
        asking.pump();
        const outcome = await second.then(()=>'made', e=>e);
        const noWait = await third.then(()=>'made', e=>e);
        assert.ok(outcome instanceof LinkNotSent, `${outcome}: not sent`);
        assert.ok(noWait instanceof LinkNotSent, `${noWait}: a time of 0 waits for nothing`);
        assert.equal(taken, 1, 'the second was never run by the other side');
        assert.equal(await first, 1);
    });
});

test('a link deadline outside its domain is refused by ask, call and callBytes', async()=>{
    const { a, b } = createLinkMemory();
    open(a, { t: { m: ()=>1 } });
    const client = open(b);
    assert.throws(()=>client.ask('t', 'm', [], NaN), RangeError);
    await assert.rejects(client.call('t', 'm', [], NaN), RangeError);
    await assert.rejects(client.callBytes([1], answer=>answer[0], NaN), RangeError);
});

test('a side\'s bounds outside their domain are refused at open, and Infinity is no bound', ()=>{
    const { a } = createLinkMemory();
    for (const name of ['unsentLimit', 'waitingLimit'])
    {
        for (const limit of [-1, 1.5, NaN, '4'])
        {
            assert.throws(()=>openLink(a, {}, { [name]: /** @type {any} */ (limit) }), RangeError,
                `${name} ${limit}`);
        }
    }
    openLink(a, {}, { unsentLimit: Infinity, waitingLimit: Infinity }).close();
});

test('a blocking call whose time ran out while its side served is not sent, though room came',
    async()=>{
        const { a, b } = createLinkMemory({ capacity: 1024, words: 1, slots: 1 });
        /** @type {import('./link.js').Link} */
        let other;
        // Serving the other side's call frees the ring, and outlasts the
        // asking call's whole time.
        const asking = openLink(a, { t: { m: ()=>{
            other.pump();
            const until = performance.now() + 30;
            while (performance.now() < until)
            {
                // The time a handler may take.
            }
            return 1;
        } } });
        let taken = 0;
        other = openLink(b, { sink: { take: ()=>++taken } });
        // Two records whole fill the ring; the other side's call comes after.
        const first = [asking.call('sink', 'take', ['y'.repeat(400)]),
            asking.call('sink', 'take', ['y'.repeat(400)])];
        const served = other.call('t', 'm', []);
        const late = asking.call('sink', 'take', ['x'.repeat(400)], 10);
        const outcome = await late.then(()=>'made', e=>e);
        assert.ok(outcome instanceof LinkNotSent, `${outcome}: not sent`);
        other.pump();
        assert.equal(taken, 2, 'only the first two were run by the other side');
        asking.pump();
        other.pump();
        assert.deepEqual(await Promise.all(first), [1, 2]);
        assert.equal(await served, 1);
        asking.close();
        other.close();
    });

test('a call in place whose time ran out while it freed a slot is not sent, though the slot came',
    ()=>{
        const { a, b } = createLinkMemory({ slots: 1, words: 2, capacity: 1024 });
        let served = 0;
        const server = openLink(a, {}, { words: (request, answer)=>{
            served++;
            answer[0] = request[0];
        } });
        const client = openLink(b);
        // The slot's answer is in before the ask; taking it runs the earlier
        // call's reader, which outlasts the ask's whole time.
        client.callBytes([1], answer=>{
            const until = performance.now() + 30;
            while (performance.now() < until)
            {
                // The time an answer's reading may take on a busy thread.
            }
            return answer[0];
        });
        server.pump();
        assert.throws(()=>client.askBytes([2], answer=>answer[0], 10), LinkNotSent);
        server.pump();
        assert.equal(served, 1, 'the late call was never run');
        client.close();
        server.close();
    });

test('a call in place sends the request it was given, though a call handled while it waited for'
    + ' a slot rewrote the caller\'s bytes', async()=>{
    const { a, b } = createLinkMemory({ slots: 1, words: 2, capacity: 1024 });
    /** @type {number[]} */
    const seen = [];
    const server = openLink(a, {}, { words: (request, answer)=>{
        seen.push(request[0]);
        answer[0] = request[0];
    } });
    // One scratch reused by every request of a client, as a remote keeper's is.
    const scratch = new Uint8Array([5]);
    const client = openLink(b, { t: { m: ()=>{
        scratch[0] = 99;
        server.pump();
        return 1;
    } } });
    const first = client.callBytes([1], answer=>answer[0]);
    const handled = server.call('t', 'm', []);
    // The slot is out: the call waits for it, handling the other side's call meanwhile.
    const second = client.callBytes(scratch, answer=>answer[0]);
    server.pump();
    client.pump();
    assert.deepEqual(seen, [1, 5], 'each request as it was handed in');
    assert.deepEqual(await Promise.all([first, second]), [1, 5]);
    client.pump();
    server.pump();
    assert.equal(await handled, 1);
    client.close();
    server.close();
});

test('a closed side its owner keeps holds nothing of its calls: records unsent, readers, promises',
    async()=>{
        const { Session } = await import('node:inspector/promises');
        const session = new Session();
        session.connect();
        const collect = ()=>session.post('HeapProfiler.collectGarbage');
        // A page's own thread: what does not fit waits unsent, nobody reading.
        const { a } = createLinkMemory({ capacity: 1024, words: 2, slots: 1 });
        // As on a page's own thread throughout: a side asks at each call, not once.
        await asOnAPage(async()=>{
            const link = openLink(a);
            await collect();
            const before = process.memoryUsage().arrayBuffers;
            const big = 'z'.repeat(8 << 20);
            const calls = [link.call('sink', 'take', [big]), link.call('sink', 'take', [big])];
            // The reader is held by the side alone.
            const readerHeld = (()=>{
                const reader = (/** @type {Uint8Array} */ answer)=>answer[0];
                calls.push(link.callBytes([1], reader));
                return new WeakRef(reader);
            })();
            for (const call of calls)
            {
                call.catch(()=>{});
            }
            link.close();
            await Promise.allSettled(calls);
            calls.length = 0;
            await collect();
            const held = process.memoryUsage().arrayBuffers - before;
            assert.ok(held < 1 << 20, `${held} bytes of records still held by the closed side`);
            assert.equal(readerHeld.deref(), undefined, 'the call in place\'s reader let go');
            assert.ok(link.closed());
            session.disconnect();
        });
    });

test('one serve owns a side: a second while it runs is refused, and the side ends with it',
    async()=>{
        const { a, b } = createLinkMemory();
        const server = openLink(a, { t: { m: ()=>1 } });
        const client = openLink(b);
        const serving = server.serve();
        await assert.rejects(server.serve(), /served already/);
        // The caller's side serves too: its answers are settled by its serve
        // (or a pump), not by the call's timer, which took the test 5 s.
        const answering = client.serve();
        assert.equal(await client.call('t', 'm', [], 5000), 1);
        server.close();
        await serving;
        await assert.rejects(client.call('t', 'm', [], 5000), LinkClosed);
        client.close();
        await answering;
    });

test('a serve asleep on a still bell wakes for records left unsent, and keeps one wait on the'
    + ' bell, not one a turn', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1024, words: 1, slots: 1 });
    // A page's side: what does not fit waits unsent, and serve waits for room.
    // As on a page's own thread throughout: a side asks at each call, not once.
    await asOnAPage(async()=>{
        const link = openLink(a);
        const bell = a.in.bell;
        const sleepers = ()=>Atomics.load(new Int32Array(bell.buffer), bell.index + 1);
        // The other side reads every call and answers none: room comes, the bell never rings.
        const reading = kept(new Worker(`
            const { workerData, parentPort } = require('node:worker_threads');
            import(workerData.module).then(({ openLink })=>{
                const link = openLink(workerData.end, { sink: { take: ()=>new Promise(()=>{}) } });
                const turn = ()=>{
                    link.pump();
                    setTimeout(turn, 1);
                };
                turn();
                parentPort.postMessage('reading');
            });`, { eval: true, workerData: { module: LINK, end: b } }));
        await new Promise(resolve=>reading.once('message', resolve));
        const serving = link.serve();
        try
        {
            // Forty calls, within the side's unsent bound; the ring holds three at a time.
            const calls = Array.from({ length: 40 },
                ()=>link.call('sink', 'take', ['x'.repeat(300)]));
            for (const call of calls)
            {
                call.catch(()=>{});
            }
            for (let i = 0; i < 400 && link.figures().sent < 41; i++)
            {
                await new Promise(resolve=>setTimeout(resolve, 5));
            }
            // Forty records and the name they call by, sent once before them.
            assert.equal(link.figures().sent, 41, 'every call went, its serve woken for the room');
            assert.ok(sleepers() <= 1, `${sleepers()} waits asleep on a bell that never rang`);
        }
        finally
        {
            link.close();
            await serving;
            await reading.terminate();
        }
    });
});

test('a serve whose bell rings turn after turn while room never comes holds no more for it, however'
    + ' many turns', async()=>{
    const { Session } = await import('node:inspector/promises');
    const session = new Session();
    session.connect();
    const collect = ()=>session.post('HeapProfiler.collectGarbage');
    const { a } = createLinkMemory({ capacity: 1024, words: 1, slots: 1 });
    // A page's side with a record left unsent: nobody reads its ring.
    // As on a page's own thread throughout: a side asks at each call, not once.
    await asOnAPage(async()=>{
        const link = openLink(a);
        link.call('sink', 'take', ['x'.repeat(4000)]).catch(()=>{});
        const serving = link.serve();
        const ringing = openDoorbell(a.in.bell);
        /** @param {number} count */
        const turns = async count=>{
            for (let i = 0; i < count; i++)
            {
                ringing.ring();
                await new Promise(resolve=>setImmediate(resolve));
            }
        };
        try
        {
            await turns(2000);
            await collect();
            const before = process.memoryUsage().heapUsed;
            await turns(50_000);
            await collect();
            const grown = process.memoryUsage().heapUsed - before;
            assert.ok(grown < 2 << 20, `${grown} bytes more after 50000 turns`);
        }
        finally
        {
            link.close();
            await serving;
            session.disconnect();
        }
    });
});

test('a side that sees the other close fails its calls closed, by its own pump as by serve',
    async()=>{
        // Closed inside the handler of the call: its answer never comes.
        {
            const { a, b } = createLinkMemory();
            /** @type {import('./link.js').Link} */
            let server;
            server = openLink(a, { t: { m: ()=>{
                server.close();
                return 1;
            } } });
            const client = openLink(b);
            const call = client.call('t', 'm', []).then(()=>'answered', e=>e);
            server.pump();
            client.pump();
            const outcome = await Promise.race([call,
                new Promise(resolve=>setTimeout(()=>resolve('waiting'), 500))]);
            assert.ok(outcome instanceof LinkClosed, `${outcome}: failed closed, not left waiting`);
            assert.ok(client.closed());
        }
        // Closed with a call waiting, the asking side pumping by hand.
        {
            const { a, b } = createLinkMemory();
            const server = openLink(a, { t: { m: ()=>new Promise(()=>{}) } });
            const client = openLink(b);
            const call = client.call('t', 'm', []).then(()=>'answered', e=>e);
            server.pump();
            server.close();
            client.pump();
            const outcome = await Promise.race([call,
                new Promise(resolve=>setTimeout(()=>resolve('waiting'), 500))]);
            assert.ok(outcome instanceof LinkClosed, `${outcome}: failed closed`);
            await assert.rejects(client.call('t', 'm', [], 100), LinkClosed,
                'and every call after');
        }
    });

test('a serve whose pump fails ends the link for both sides', async()=>{
    const { a, b } = createLinkMemory();
    const server = openLink(a, { t: { m: ()=>1 } });
    const client = openLink(b);
    // A record no link writes, of a tag no value has: the serving side's pump
    // cannot read it, nor so the call behind it.
    const forged = openRing(b.out);
    const at = forged.reserve(8);
    forged.bytes.fill(0xfe, at, at + 8);
    forged.commit();
    const call = client.call('t', 'm', []).then(()=>'answered', e=>e);
    await assert.rejects(server.serve());
    assert.ok(server.closed(), 'the failed side is closed');
    client.pump();
    const outcome = await Promise.race([call,
        new Promise(resolve=>setTimeout(()=>resolve('waiting'), 500))]);
    assert.ok(outcome instanceof LinkClosed, `${outcome}: the other side told`);
});

test('a side ends once however it is closed: again, before serve, inside a handler, a reader or'
    + ' afterSend, with a handler still running', async()=>{
    /** @type {unknown[]} */
    const unhandled = [];
    const note = (/** @type {unknown} */ e)=>unhandled.push(e);
    process.on('unhandledRejection', note);
    try
    {
        // Closed twice, and before any serve: the serve ends at once.
        {
            const { a } = createLinkMemory();
            const side = openLink(a);
            side.close();
            side.close();
            assert.equal(await side.serve(), undefined);
            await assert.rejects(side.call('t', 'm', [], 50), LinkClosed);
        }
        // A handler still running as its side closes: its answer, when it comes, goes nowhere.
        {
            const { a, b } = createLinkMemory();
            /** @type {(value: number) => void} */
            let settle = ()=>{};
            const server = openLink(a, { t: { m: ()=>new Promise(resolve=>{
                settle = resolve;
            }) } });
            const client = openLink(b);
            const call = client.call('t', 'm', []).then(()=>'answered', e=>e);
            server.pump();
            server.close();
            settle(1);
            await new Promise(resolve=>setTimeout(resolve, 10));
            client.pump();
            assert.ok(await call instanceof LinkClosed);
        }
        // Closed from inside afterSend, while the record is being sent.
        {
            const { a, b } = createLinkMemory();
            /** @type {import('./link.js').Link} */
            let client;
            const server = openLink(a, { t: { m: ()=>1 } });
            client = openLink(b, {}, { afterSend: ()=>client.close() });
            const call = client.call('t', 'm', []).then(()=>'answered', e=>e);
            server.pump();
            assert.ok(await call instanceof LinkClosed, 'its answer is read by nobody');
            assert.ok(server.closed());
        }
        // Closed from inside the reader of a call in place's answer.
        {
            const { a, b } = createLinkMemory({ slots: 1, words: 2, capacity: 1024 });
            const server = openLink(a, {}, { words: (request, answer)=>{
                answer[0] = request[0];
            } });
            /** @type {import('./link.js').Link} */
            let client;
            client = openLink(b);
            const read = client.callBytes([7], answer=>{
                client.close();
                return answer[0];
            });
            server.pump();
            client.pump();
            assert.equal(await read, 7, 'the answer read before the close is the caller\'s');
            await assert.rejects(client.callBytes([8], answer=>answer[0]), LinkClosed);
        }
        await new Promise(resolve=>setTimeout(resolve, 10));
        assert.deepEqual(unhandled, [], 'nothing rejected that no one handles');
    }
    finally
    {
        process.off('unhandledRejection', note);
    }
});

test('a blocking call whose wait for room ended past its time is not sent, though the last look'
    + ' found room', async()=>{
    const { a } = createLinkMemory({ capacity: 1024, words: 1, slots: 1 });
    const asking = openLink(a);
    // The other side's ring read by hand: no side of this thread serves it in place.
    const reading = openRing(a.out);
    const first = [asking.call('sink', 'take', ['y'.repeat(400)]),
        asking.call('sink', 'take', ['y'.repeat(400)])];
    for (const call of first)
    {
        call.catch(()=>{});
    }
    const wait = Atomics.wait;
    const now = performance.now;
    // The clock is the test's: it stands still but for the wait. On the host's
    // clock a loaded machine spun the call's 10 ms away before the wait slept,
    // the wait timed out without sleeping, and the ring was never emptied.
    const base = now.call(performance);
    let skew = 0;
    performance.now = ()=>base + skew;
    let waits = 0;
    // The wait for room sleeps past the call's time, and room comes as it ends. The
    // thread asked whether it may block (a wait of 0 ms, `mayWait`) answers as a worker.
    Atomics.wait = (/** @type {unknown[]} */ ...args)=>{
        if (args[3] === 0)
        {
            return 'timed-out';
        }
        waits++;
        reading.drain(()=>{});
        skew += 1000;
        return 'timed-out';
    };
    let outcome;
    try
    {
        outcome = await asking.call('sink', 'take', ['x'.repeat(400)], 10).then(()=>'made', e=>e);
    }
    finally
    {
        Atomics.wait = wait;
        performance.now = now;
    }
    assert.equal(waits, 1, 'the call slept once for room, the ring full');
    assert.ok(outcome instanceof LinkNotSent, `${outcome}: not sent`);
    assert.equal(reading.drain(()=>{}), 0, 'nothing of it written');
    asking.close();
});

test('a timed call in place whose afterSend ends it, answers it or calls again leaves no timer of'
    + ' its own on the slot', async()=>{
    /** @type {unknown[]} */
    const thrown = [];
    const note = (/** @type {unknown} */ e)=>thrown.push(e);
    process.on('uncaughtException', note);
    process.on('unhandledRejection', note);
    try
    {
        // afterSend closes the side: the call fails closed, its timer never fires on nothing.
        {
            const { b } = createLinkMemory({ slots: 1, words: 2, capacity: 1024 });
            /** @type {import('./link.js').Link} */
            let client;
            client = openLink(b, {}, { afterSend: ()=>client.close() });
            const outcome = await client.callBytes([1], answer=>answer[0], 20)
                .then(()=>'answered', e=>e);
            assert.ok(outcome instanceof LinkClosed, `${outcome}: closed`);
        }
        // afterSend has the answer read, and calls again on the slot it freed: each call has
        // its own outcome, and the first one's time does not fail the second.
        {
            const { a, b } = createLinkMemory({ slots: 1, words: 2, capacity: 1024 });
            const server = openLink(a, {}, { words: (request, answer)=>{
                answer[0] = request[0];
            } });
            /** @type {import('./link.js').Link} */
            let client;
            /** @type {Promise<unknown>[]} */
            const later = [];
            let calls = 0;
            client = openLink(b, {}, { afterSend: ()=>{
                if (calls++ > 0)
                {
                    return;
                }
                server.pump();
                client.pump();
                later.push(client.callBytes([2], answer=>answer[0], 200));
            } });
            const first = client.callBytes([1], answer=>answer[0], 20);
            assert.equal(await first, 1);
            await new Promise(resolve=>setTimeout(resolve, 60));
            server.pump();
            client.pump();
            assert.equal(await later[0], 2,
                'the second call has its answer, not the first\'s time');
        }
        // A call waiting in askBytes for its answer, the side closed meanwhile: nothing of it
        // stays on the slot.
        {
            const { b } = createLinkMemory({ slots: 1, words: 2, capacity: 1024 });
            /** @type {import('./link.js').Link} */
            let client;
            client = openLink(b, {}, { afterSend: ()=>client.close() });
            assert.throws(()=>client.askBytes([1], answer=>answer[0], 50), LinkClosed);
            await assert.rejects(client.callBytes([2], answer=>answer[0]), LinkClosed);
        }
        await new Promise(resolve=>setTimeout(resolve, 80));
        assert.deepEqual(thrown, [], 'nothing thrown or rejected that no one handles');
    }
    finally
    {
        process.off('uncaughtException', note);
        process.off('unhandledRejection', note);
    }
});

test('a side that writes its last call and closes between this side\'s drain and its look at the'
    + ' close: the call is still handled', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1024, words: 1, slots: 1 });
    let handled = 0;
    const here = openLink(a, { sink: { take: ()=>{
        handled++;
    } } });
    const there = openLink(b);
    const load = Atomics.load;
    let injected = false;
    // The other side's last word and its close, just before this side first
    // looks whether its inbound ring is closed (the ring's word 4).
    /** @type {any} */ (Atomics).load = (/** @type {any} */ view, /** @type {number} */ index)=>{
        if (!injected && view === a.in.control && index === 4)
        {
            injected = true;
            there.call('sink', 'take', [1]).catch(()=>{});
            there.close();
        }
        return load(view, index);
    };
    try
    {
        here.pump();
    }
    finally
    {
        Atomics.load = load;
    }
    assert.equal(injected, true);
    // The pump that saw the close ended this side: it must have read the call too.
    assert.equal(handled, 1, 'the last call written before the close is handled');
});

test('values of every size go in place or past the room tried, in order; names go once, by'
    + ' number after', async()=>{
    const { a, b } = createLinkMemory({ capacity: 64 * 1024 });
    /** @type {any[]} */
    const seen = [];
    /** @type {Record<string, Record<string, (value: any) => any>>} */
    const handlers = {};
    for (let t = 0; t < 5; t++)
    {
        handlers[`target${t}`] = {};
        for (let m = 0; m < 5; m++)
        {
            handlers[`target${t}`][`method${m}`] = value=>{
                seen.push(value);
                return value;
            };
        }
    }
    const caller = open(a, {});
    const callee = open(b, handlers);
    // Each side's reset read before the calls: one read after would have the
    // caller send its names again, as to a side opened anew.
    callee.pump();
    caller.pump();
    /** @type {Promise<any>[]} */
    const calls = [];
    /** @type {any[]} */
    const sent = [];
    for (let i = 0; i < 200; i++)
    {
        // Sizes that start under the room first tried, run past it, and past the ring's longest.
        const value = { i, text: 'x'.repeat((i * 97) % 3000 + (i % 50 === 49 ? 40_000 : 0)) };
        sent.push(value);
        calls.push(caller.call(`target${i % 5}`, `method${(i >>> 2) % 5}`, [value]));
        if (i % 7 === 0)
        {
            callee.pump();
            caller.pump();
        }
    }
    for (let turn = 0; turn < 200 && seen.length < 200; turn++)
    {
        callee.pump();
        caller.pump();
    }
    assert.deepEqual(await Promise.all(calls), sent, 'every answer its own call\'s');
    assert.deepEqual(seen, sent, 'handled in the order they were called');
    // Each name sent once: the calls, their names and the parts of the long ones, no more.
    const names = new Set(Array.from({ length: 200 }, (_, i)=>`${i % 5}.${(i >>> 2) % 5}`)).size;
    const parts = sent.filter(value=>value.text.length > 32 * 1024).length;
    assert.equal(caller.figures().sent, 200 + names + parts, `${names} names, ${parts} long`);
});

test('a record not of 2.0\'s wire is said unreadable, naming its kind', ()=>{
    const { a, b } = createLinkMemory();
    const side = open(b, {});
    // What a 1.3 side wrote: a codec array, its first byte the array's tag.
    const ring = openRing(a.out);
    ring.write(Uint8Array.of(8, 0, 0, 0, 0, 0, 0, 0, 0, 0));
    assert.throws(()=>side.pump(), /no record is of kind 8 \(the other side not 2\.0\?\)/);
});

test('a serve whose side was closed, then its thread parted, ends without a refusal', async()=>{
    const identities = openIdentities({
        memory: new SharedArrayBuffer(identitiesBytes({ count: 2 })), at: 0,
        count: 2 });
    const { a, b } = createLinkMemory();
    const here = identities.join();
    const link = openLink(a, {}, { identity: here });
    const other = openLink(b);
    const serving = link.serve();
    await new Promise(resolve=>setTimeout(resolve, 5));
    link.close();
    here.part();
    await serving;
    other.close();
});

test('a call in place refused at its fence holds nothing: no reader, no promise, no timer, its'
    + ' slot free', async()=>{
    const { Session } = await import('node:inspector/promises');
    const session = new Session();
    session.connect();
    const identities = openIdentities({
        memory: new SharedArrayBuffer(identitiesBytes({ count: 2 })), at: 0,
        count: 2 });
    const here = identities.join();
    const { a, b } = createLinkMemory({ slots: 1, words: 2, capacity: 1024 });
    const server = openLink(a, {}, { words: (request, answer)=>{
        answer[0] = request[0];
    } });
    const client = openLink(b, {}, { identity: here });
    // The first call's reader says this thread gone: the second call waits for the one
    // slot, which runs that reader - so its send meets the fence.
    const first = client.callBytes([1], answer=>{
        identities.fence(here.id);
        return answer[0];
    });
    server.pump();
    const timeouts = ()=>process.getActiveResourcesInfo().filter(kind=>kind === 'Timeout').length;
    const before = timeouts();
    const readerHeld = (()=>{
        const reader = (/** @type {Uint8Array} */ answer)=>answer[0];
        const second = client.callBytes([2], reader, 60_000);
        return { second, reader: new WeakRef(reader) };
    })();
    await assert.rejects(readerHeld.second, Fenced);
    assert.equal(await first, 1);
    assert.equal(timeouts(), before, 'no timer armed for the call refused');
    await session.post('HeapProfiler.collectGarbage');
    assert.equal(readerHeld.reader.deref(), undefined, 'its reader not kept on the slot');
    session.disconnect();
    server.close();
});

test('a side its host dropped without closing it, or whose other side closed, is collected:'
    + ' this thread\'s in-thread servers hold no side', async()=>{
    setFlagsFromString('--expose-gc');
    const gc = /** @type {() => void} */ (runInNewContext('gc'));
    /** Whether `held` is cleared within some collections, each on a turn of its own. @param {WeakRef<object>[]} held */
    const collected = async held=>{
        for (let turn = 0; turn < 20 && held.some(each=>each.deref() !== undefined); turn++)
        {
            await new Promise(resolve=>setImmediate(resolve));
            gc();
        }
        return held.map(each=>each.deref() === undefined);
    };
    // Both sides in this thread, neither closed, a call made between them first.
    const dropped = ()=>{
        const { a, b } = createLinkMemory();
        const server = openLink(a, { t: { add: (/** @type {number} */ x)=>x + 1 } });
        const client = openLink(b, {});
        assert.equal(client.ask('t', 'add', [1]), 2);
        return [new WeakRef(server), new WeakRef(client)];
    };
    assert.deepEqual(await collected(dropped()), [true, true], 'neither side closed');
    // The other side closed: the side left open, dropped, goes too.
    const orphaned = ()=>{
        const { a, b } = createLinkMemory();
        const stays = openLink(a, {});
        openLink(b, {}).close();
        stays.pump();
        return [new WeakRef(stays)];
    };
    assert.deepEqual(await collected(orphaned()), [true], 'its other side closed');
});

test('an opening refused at its first record holds neither its end nor its in-thread'
    + ' server', ()=>{
    const identities = openIdentities({
        memory: new SharedArrayBuffer(identitiesBytes({ count: 2 })), at: 0,
        count: 2 });
    const gone = identities.join();
    identities.fence(gone.id);
    const { a, b } = createLinkMemory();
    assert.throws(()=>openLink(a, {}, { identity: gone }), Fenced);
    assert.equal(servedHere(serverLook(sideNumber(a.words, a.side))), -1,
        'no in-thread server left for the side');
    const other = openLink(b);
    const again = openLink(a, {}, { identity: identities.join() });
    again.close();
    other.close();
});

test('a side said gone while its handler awaits answers to nobody: its answer after the fence is'
    + ' dropped as one on a closed ring is, never thrown into its thread', async()=>{
    const identities = openIdentities({
        memory: new SharedArrayBuffer(identitiesBytes({ count: 2 })), at: 0,
        count: 2 });
    const here = identities.join();
    const { a, b } = createLinkMemory();
    /** @type {(value: number) => void} */
    let settle = ()=>{};
    const server = openLink(a, { work: { slow: ()=>new Promise(resolve=>{
        settle = resolve;
    }) } }, { identity: here });
    const client = openLink(b);
    const asked = client.call('work', 'slow', [], 200).catch(e=>e.name);
    server.pump();
    /** @type {unknown[]} */
    const thrown = [];
    const unhandled = (/** @type {unknown} */ e)=>{
        thrown.push(e);
    };
    process.on('unhandledRejection', unhandled);
    try
    {
        // The host says the thread gone (`run.end`): its handler goes on and answers.
        identities.fence(here.id);
        settle(7);
        await new Promise(resolve=>setTimeout(resolve, 20));
    }
    finally
    {
        process.off('unhandledRejection', unhandled);
    }
    assert.deepEqual(thrown, [], 'nothing thrown into the thread');
    assert.equal(await asked, 'LinkNotAnswered', 'the caller is told by its own time');
    client.close();
});

test('on a page\'s own thread a call in place with every slot out is refused, not waited for;'
    + ' asked at the call, not at the opening', async()=>{
    const { b } = createLinkMemory({ words: 1, slots: 1 });
    const asking = openLink(b);
    await asOnAPage(async()=>{
        asking.callBytes([1, 0, 0, 0], answer=>answer[0]).catch(()=>{});
        await assert.rejects(async()=>asking.callBytes([2, 0, 0, 0], answer=>answer[0]),
            /^Error: link: a call in place: every call in place is out \(1\)$/);
        asking.close();
    });
});

test('a side served on a page\'s own thread does not look for the next call: it never blocks',
    async()=>{
        const { a, b } = createLinkMemory();
        // Opened where the thread may block: what counts is the thread a turn runs on.
        const served = openLink(a, { math: { twice: (/** @type {number} */ n)=>2 * n } });
        const asking = openLink(b);
        // The clock stopped: a look for the next call would reach its sleep, as on a
        // machine whose look ends before its time.
        await asOnAPage(()=>clockStopped(async()=>{
            const serving = served.serve();
            const answers = asking.serve();
            const ended = serving.then(()=>{
                throw new Error('the served side ended');
            });
            for (let n = 0; n < 3; n++)
            {
                assert.equal(await Promise.race([asking.call('math', 'twice', [n]), ended]),
                    2 * n);
            }
            served.close();
            await serving;
            await answers;
        }));
    });

test('a call made while a name is sent - from the hook after the send - names its own method:'
    + ' each call runs its own', async()=>{
    const { a, b } = createLinkMemory();
    /** @type {string[]} */
    const ran = [];
    const server = open(a, { t: {
        first: ()=>{
            ran.push('first');
            return 1;
        },
        second: ()=>{
            ran.push('second');
            return 2;
        } } });
    /** @type {Promise<any> | null} */
    let nested = null;
    let calling = false;
    /** @type {import('./link.js').Link} */
    let client;
    client = open(b, {}, { afterSend: ()=>{
        if (!calling)
        {
            calling = true;
            nested = client.call('t', 'second', []);
        }
    } });
    const first = client.call('t', 'first', []);
    server.pump();
    client.pump();
    assert.deepEqual([await first, await nested], [1, 2]);
    assert.deepEqual(ran.sort(), ['first', 'second']);
});

test('calls of a side taken over, before and after its reset, taken in one pump: each runs the'
    + ' method its name stood for when it came', async()=>{
    const identities = openIdentities({
        memory: new SharedArrayBuffer(identitiesBytes({ count: 4 })), at: 0,
        count: 4 });
    const { a, b } = createLinkMemory();
    /** @type {string[]} */
    const ran = [];
    const server = open(a, { t: {
        old: ()=>{
            ran.push('old');
        },
        new: ()=>{
            ran.push('new');
        } } });
    const before = identities.join();
    const first = openLink(b, {}, { identity: before });
    first.call('t', 'old', []).catch(()=>{});
    identities.gone(before.id);
    const second = open(b, {}, { identity: identities.join() });
    const answered = second.call('t', 'new', []);
    server.pump();
    assert.deepEqual(ran, ['old', 'new']);
    second.pump();
    await answered;
});

test('an answer an async handler cannot send fails the side - its serve, or its next pump -'
    + ' and is never an unhandled rejection', async()=>{
    /** @type {unknown[]} */
    const unhandled = [];
    const note = (/** @type {unknown} */ e)=>unhandled.push(e);
    process.on('unhandledRejection', note);
    try
    {
        // A failure whose every look throws another: neither it nor what replaces it crosses.
        /** @returns {Error} */
        const poison = ()=>Object.defineProperty(new Error('poison'), 'said', { enumerable: true,
            get: ()=>{
                throw poison();
            } });
        const handlers = { t: { m: async()=>{
            throw poison();
        } } };
        {
            const { a, b } = createLinkMemory();
            const server = open(a, handlers);
            const client = open(b, {});
            const serving = server.serve().then(()=>'ended', e=>e);
            const call = client.call('t', 'm', []).then(()=>'answered', e=>e);
            const ended = await Promise.race([serving,
                new Promise(resolve=>setTimeout(()=>resolve('still serving'), 2000))]);
            assert.ok(ended instanceof Error && ended.message === 'poison', String(ended));
            client.pump();
            assert.ok(await call instanceof LinkClosed, 'the link ended for both sides');
        }
        {
            const { a, b } = createLinkMemory();
            const server = open(a, handlers);
            const client = open(b, {});
            client.call('t', 'm', []).catch(()=>{});
            server.pump();
            await new Promise(resolve=>setTimeout(resolve, 10));
            assert.throws(()=>server.pump(), /^Error: poison$/, 'thrown by the next pump');
            assert.doesNotThrow(()=>server.pump(), 'once');
        }
        await new Promise(resolve=>setTimeout(resolve, 10));
        assert.deepEqual(unhandled, []);
    }
    finally
    {
        process.off('unhandledRejection', note);
    }
});

test('a side of a thread\'s identity closed - serving or not - fails a call after as closed, and a'
    + ' pump after reads nothing', async()=>{
    const identities = openIdentities({
        memory: new SharedArrayBuffer(identitiesBytes({ count: 4 })), at: 0,
        count: 4 });
    for (const serving of [true, false])
    {
        const { a, b } = createLinkMemory();
        const side = openLink(a, { t: { m: ()=>1 } }, { identity: identities.join() });
        const other = open(b, {});
        const served = serving ? side.serve() : null;
        await new Promise(resolve=>setTimeout(resolve, 5));
        side.close();
        await assert.rejects(side.call('t', 'm', []), LinkClosed, `${serving}: a call`);
        assert.throws(()=>side.ask('t', 'm', []), LinkClosed, `${serving}: a call that waits`);
        other.call('t', 'm', []).catch(()=>{});
        assert.equal(side.pump(), 0, `${serving}: nothing read`);
        await served;
    }
});

test('a handler that closes its own link: the close is finished by its pump as it leaves, the'
    + ' memory released then, and nothing of the side touches the range after', async()=>{
    for (const serving of [true, false])
    {
        const memory = new SharedArrayBuffer(linkBytes());
        const { a, b } = createLinkMemory({ memory, at: 0 });
        /** @type {Array<Promise<void> | null>} */
        const seen = [];
        /** @type {import('./link.js').Link} */
        let side;
        side = openLink(a, { t: { m: ()=>{
            side.close();
            seen.push(side.whenReleased());
            return 1;
        } } });
        const other = open(b, {});
        const served = serving ? side.serve() : null;
        assert.ok(side.whenReleased() instanceof Promise, 'open: not released');
        const asked = other.call('t', 'm', []).then(()=>'answered', e=>e);
        if (serving)
        {
            await new Promise(resolve=>setTimeout(resolve, 20));
        }
        else
        {
            side.pump();
        }
        assert.ok(seen[0] instanceof Promise, `${serving}: not released inside its pump`);
        assert.equal(side.whenReleased(), null, `${serving}: released once the pump left`);
        await seen[0];
        // The range written over as another's, at once: the old side writes none of it.
        const bytes = new Uint8Array(memory, 0, linkBytes());
        bytes.fill(0x5a);
        await served;
        await new Promise(resolve=>setTimeout(resolve, 20));
        assert.ok(bytes.every(byte=>byte === 0x5a), `${serving}: nothing written after`);
        other.close();
        await asked;
    }
});

test('the calls of the other side are counted by method, with the bytes of their records: a value'
    + ' call, one told and one in place', ()=>{
    const { a, b } = createLinkMemory({ words: 8 });
    const serving = openLink(b, { sum: { add: (/** @type {number} */ x,
        /** @type {number} */ y)=>x + y }, log: { say: ()=>{} } });
    const methods = /** @type {any} */ ({ sum: { add: { args: ['i32', 'f64'], answer: 'f64' } } });
    const calling = openLink(a, {}, { methods });
    calling.tell('log', 'say', ['twelve bytes']);
    calling.tell('log', 'say', ['x'.repeat(5000)]);
    assert.equal(calling.ask('sum', 'add', [1, 2]), 3);
    const handed = ()=>Object.fromEntries(serving.figures().handed.map(one=>[one.name, one]));
    const now = handed();
    assert.deepEqual([now['log.say'].count, now['sum.add'].count], [2, 1]);
    const { bytes } = now['log.say'];
    assert.ok(bytes > 5000 && bytes < 5200, `${bytes}`);
    assert.equal(now['sum.add'].bytes, 12, 'an i32 and an f64');
    assert.equal(serving.figures().handed[0].name, 'log.say', 'the most bytes first');
    assert.deepEqual(calling.figures().handed, [], 'nothing was called there');
    calling.close();
    serving.close();
});
