/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call told (`tell`): no answer and no waiting record, so no count refuses
 * it; a full ring makes it wait, never drop; its handler's failure is counted,
 * kept and handed to the side's hook or thrown by its next pump; in order with
 * the side's calls.
 */

import { afterEach } from 'node:test';
import { asOnAPage, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { LinkAnswersNotSent, LinkClosed, LinkNotSent, createLinkMemory, openLink } from './link.js';

/** @type {Set<{ terminate?: () => any, close?: () => any }>} */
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

/**
 * A worker serving `end`, its handlers noting each number told in order and
 * answering what it noted.
 *
 * @param {import('./link.js').LinkEnd} end
 */
const noting = async end=>{
    const worker = new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.module).then(({ openLink })=>{
            const got = [];
            const link = openLink(workerData.end, { t: {
                note: n=>{ got.push(n); },
                call: n=>{ got.push(-n); return n; },
                noted: ()=>({ count: got.length, ordered: got.every((n, k)=>Math.abs(n) === k) }),
            } });
            parentPort.postMessage('ready');
            link.serve();
        });`, { eval: true, workerData: { module: new URL('./link.js', import.meta.url).href,
        end } });
    left.add(worker);
    await new Promise(resolve=>worker.once('message', resolve));
};

test('a burst of calls told far past the waiting limit arrives in full and in order, calls among'
    + ' them in their place', { timeout: 30000 }, async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 12 });
    await noting(b);
    const link = open(a, {}, { waitingLimit: 16 });
    const count = 20_000;
    for (let n = 0; n < count; n++)
    {
        if (n % 1000 === 999)
        {
            assert.equal(link.ask('t', 'call', [n]), n);
        }
        else
        {
            link.tell('t', 'note', [n]);
        }
    }
    assert.deepEqual(link.ask('t', 'noted'), { count, ordered: true });
    assert.equal(link.figures().refused, 0);
});

test('a full ring makes a sender that cannot block wait, never fail: what tellAsync hands back'
    + ' settles once the call is in the ring', { timeout: 30000 }, async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 12 });
    /** @type {number[]} */
    const got = [];
    const other = open(b, { t: { note: (/** @type {number} */ n)=>{
        got.push(n);
    } } });
    const side = open(a, {}, { unsentLimit: 0, waitingLimit: 0 });
    /** @type {Promise<void>[]} */
    const sent = [];
    const settled = { count: 0 };
    asOnAPage(()=>{
        for (let n = 0; n < 2000; n++)
        {
            sent.push(side.tellAsync('t', 'note', [n, 'x'.repeat(40)]).then(()=>{
                settled.count++;
            }));
            side.tell('t', 'note', [-1, '']);
        }
    });
    await Promise.resolve();
    assert.ok(settled.count < 2000, 'the ring holds fewer: some wait');
    for (let turns = 0; settled.count < 2000; turns++)
    {
        assert.ok(turns < 10_000, 'room comes as the other side reads');
        other.pump();
        asOnAPage(()=>side.pump());
        await new Promise(resolve=>setImmediate(resolve));
    }
    other.pump();
    await Promise.all(sent);
    const told = got.filter(n=>n >= 0);
    assert.equal(told.length, 2000);
    assert.ok(told.every((n, k)=>n === k), 'in order');
    assert.equal(got.length, 4000, 'none dropped');
});

test('failures met after their handlers settled, more than one before a pump, are thrown by it'
    + ' as one LinkAnswersNotSent, each in its errors in order; one alone as it is', ()=>{
    const memory = createLinkMemory({ capacity: 1 << 12 });
    const quiet = open(memory.b, { t: { fails: (/** @type {string} */ why)=>{
        throw new TypeError(why);
    } } });
    const teller = open(memory.a, {});
    teller.tell('t', 'fails', ['first']);
    teller.tell('t', 'fails', ['second']);
    quiet.pump();
    assert.throws(()=>quiet.pump(), (/** @type {any} */ e)=>e instanceof LinkAnswersNotSent
        && e instanceof AggregateError && e.name === 'LinkAnswersNotSent'
        && e.message === 'link: answers that could not be sent'
        && e.errors.map((/** @type {Error} */ each)=>each.message).join() === 'first,second');
    teller.tell('t', 'fails', ['alone']);
    quiet.pump();
    assert.throws(()=>quiet.pump(), (/** @type {any} */ e)=>e instanceof TypeError
        && e.message === 'alone');
});

test('a handler of a call told that throws or rejects is counted, kept and handed to the hook;'
    + ' with no hook its next pump throws it, and a serve fails with it', async()=>{
    const memory = createLinkMemory({ capacity: 1 << 12 });
    /** @type {any[]} */
    const hooked = [];
    const boom = new Error('boom');
    const other = open(memory.b, { t: { sync: ()=>{
        throw boom;
    }, later: async()=>{
        throw new Error('later');
    } } }, { onTellFailure: (e, target, method)=>hooked.push([e, target, method]) });
    const side = open(memory.a, {});
    side.tell('t', 'sync');
    side.tell('t', 'later');
    other.pump();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(hooked.map(([e, target, method])=>[e.message, target, method]),
        [['boom', 't', 'sync'], ['later', 't', 'later']]);
    assert.equal(other.figures().tellFailures, 2);
    assert.equal(/** @type {Error} */ (other.lastTellFailure).message, 'later');

    const bare = createLinkMemory({ capacity: 1 << 12 });
    const quiet = open(bare.b, { t: { sync: ()=>{
        throw boom;
    }, ok: ()=>1 } });
    const teller = open(bare.a, {});
    teller.tell('t', 'sync');
    teller.tell('t', 'ok');
    quiet.pump();
    assert.throws(()=>quiet.pump(), /boom/, 'thrown by the next pump');
    assert.equal(quiet.figures().tellFailures, 1);
    teller.tell('t', 'sync');
    await assert.rejects(quiet.serve(), /boom/, 'a serve fails with it');
});

test('a call told on a closed link throws LinkClosed; one waiting for room when it closes fails'
    + ' so', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 12 });
    const other = open(b, { t: { note: ()=>{} } });
    const side = open(a, {});
    /** @type {Promise<void>[]} */
    const waiting = [];
    asOnAPage(()=>{
        for (let n = 0; n < 200; n++)
        {
            waiting.push(side.tellAsync('t', 'note', ['x'.repeat(100)]));
        }
    });
    other.close();
    side.pump();
    const ended = await Promise.allSettled(waiting);
    assert.ok(ended.some(end=>end.status === 'rejected' && end.reason instanceof LinkClosed),
        'those still waiting fail closed');
    assert.throws(()=>side.tell('t', 'note'), LinkClosed);
    await assert.rejects(side.tellAsync('t', 'note'), LinkClosed);
});

test('tellAsync never blocks, though its thread may: with the other side here and not pumping, it'
    + ' leaves what has no room for the next pump, not served in place', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 12 });
    /** @type {number[]} */
    const got = [];
    const other = open(b, { t: { note: (/** @type {number} */ n)=>{
        got.push(n);
    } } });
    const side = open(a, {});
    const sent = Array.from({ length: 500 },
        (_, n)=>side.tellAsync('t', 'note', [n, 'x'.repeat(40)]));
    assert.equal(got.length, 0, 'nothing served in place');
    for (let turns = 0; got.length < 500; turns++)
    {
        assert.ok(turns < 1000);
        other.pump();
        side.pump();
    }
    await Promise.all(sent);
});

test('a call told hands its handler bytes lent, given back as it settles', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 12 });
    /** @type {Uint8Array[]} */
    const got = [];
    const other = open(b, { t: { take: (/** @type {Uint8Array} */ bytes)=>{
        got.push(bytes);
    } } });
    const side = open(a, {});
    side.tell('t', 'take', [new Uint8Array(5000).fill(3)]);
    other.pump();
    side.tell('t', 'take', [new Uint8Array(5000).fill(4)]);
    other.pump();
    assert.equal(got[0].buffer, a.memory, 'read in the stash');
    assert.equal(got[1].byteOffset, got[0].byteOffset, 'the first room given back, taken again');
    assert.equal(got[1][0], 4);
});

test('a burst told each runs every call in order, in order with the side\'s other calls told and'
    + ' made, of values or of a method of a fixed schema, each failure handed on alone', async()=>{
    for (const methods of [undefined, { t: { note: { args: /** @type {const} */ (['i32',
        'f64']), answer: /** @type {const} */ ('void') } } }])
    {
        const { a, b } = createLinkMemory({ capacity: 1 << 14 });
        /** @type {any[]} */
        const got = [];
        /** @type {string[]} */
        const failed = [];
        const other = open(b, { t: {
            note: (/** @type {number} */ n, /** @type {number} */ x)=>{
                if (n % 5 === 4)
                {
                    throw new RangeError(`no ${n}`);
                }
                got.push([n, x]);
            },
            call: (/** @type {number} */ n)=>{
                got.push(['call', n]);
                return n;
            },
        } }, { onTellFailure: e=>failed.push(/** @type {Error} */ (e).message) });
        const side = open(a, {}, { methods });
        side.tell('t', 'note', [0, 0.5]);
        side.tellEach('t', 'note', [[1, 1.5], [2, -0], [3, NaN], [4, 4]]);
        const called = side.call('t', 'call', [5]);
        side.tellEach('t', 'note', []);
        side.tellEach('t', 'note', [[6, Infinity]]);
        other.pump();
        side.pump();
        assert.equal(await called, 5);
        assert.deepEqual(got, [[0, 0.5], [1, 1.5], [2, -0], [3, NaN], ['call', 5], [6, Infinity]]);
        assert.deepEqual(failed, ['no 4']);
        assert.equal(other.figures().tellFailures, 1);
        // Lists that are not each a call's arguments: nothing goes.
        const wrong = [null, [1, 2], [[1, 2], 3], ...methods ? [[[1, 2, 3]], [[1, 'x']]] : []];
        for (const lists of wrong)
        {
            assert.throws(()=>side.tellEach('t', 'note', /** @type {any} */ (lists)), TypeError);
        }
        other.pump();
        assert.equal(got.length, 6);
    }
});

test('a burst told each of a method of a fixed schema longer than the ring\'s longest record goes'
    + ' in parts, as any long record', ()=>{
    const { a, b } = createLinkMemory({ capacity: 1024 });
    /** @type {number[]} */
    const got = [];
    const other = open(b, { t: { note: (/** @type {number} */ n)=>{
        got.push(n);
    } } });
    const side = open(a, {}, { methods: { t: { note: { args: ['i32'], answer: 'void' } } } });
    // 128 commands of 4 bytes and the record's head: 521 bytes, past 508.
    const lists = Array.from({ length: 128 }, (_, n)=>[n]);
    side.tellEach('t', 'note', lists);
    for (let turns = 0; got.length < 128; turns++)
    {
        assert.ok(turns < 100);
        other.pump();
        side.pump();
    }
    assert.deepEqual(got, lists.flat());
});

test('tellAsync of a method named for the first time never blocks: its name waits to go as the'
    + ' call does', { timeout: 30000 }, async()=>{
    const { a, b } = createLinkMemory({ capacity: 1024, gather: 1 << 14 });
    const method = 'm'.repeat(3000);
    // The other side, a worker that reads nothing for its first 300 ms.
    const worker = new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.module).then(({ openLink })=>{
            const got = [];
            const link = openLink(workerData.end, { t: {
                [workerData.method]: n=>{ got.push(n); },
                got: ()=>got,
            } });
            parentPort.postMessage('ready');
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
            link.serve();
        });`, { eval: true, workerData: { module: new URL('./link.js', import.meta.url).href,
        end: b, method } });
    left.add(worker);
    await new Promise(resolve=>worker.once('message', resolve));
    const side = open(a, {});
    const started = performance.now();
    const sent = [side.tellAsync('t', method, [1]), side.tellAsync('t', method, [2])];
    const took = performance.now() - started;
    assert.ok(took < 150, `returned at once, not once the name had room (${took.toFixed(0)} ms)`);
    for (let turns = 0; turns < 2000 && !(await Promise.race([Promise.all(sent).then(()=>true),
        new Promise(resolve=>setTimeout(()=>resolve(false), 5))])); turns++)
    {
        side.pump();
    }
    assert.deepEqual(side.ask('t', 'got', [], 5000), [1, 2]);
});

test('bursts told each of a method of a fixed schema keep nothing by their count: a thousand'
    + ' lengths leave the heap as they found it', ()=>{
    setFlagsFromString('--expose-gc');
    const gc = /** @type {() => void} */ (runInNewContext('gc'));
    const { a, b } = createLinkMemory({ capacity: 1 << 16 });
    let got = 0;
    const other = open(b, { t: { note: ()=>{
        got++;
    } } });
    const side = open(a, {},
        { methods: { t: { note: { args: ['i32', 'f64'], answer: 'void' } } } });
    const lists = Array.from({ length: 1000 }, (_, n)=>[n, n / 2]);
    /** @param {number} from @param {number} to */
    const bursts = (from, to)=>{
        for (let count = from; count <= to; count++)
        {
            side.tellEach('t', 'note', lists.slice(0, count));
            other.pump();
        }
    };
    bursts(1, 20);
    gc();
    const before = process.memoryUsage().heapUsed;
    bursts(21, 1000);
    gc();
    const grown = process.memoryUsage().heapUsed - before;
    assert.equal(got, 1000 * 1001 / 2);
    assert.ok(grown < 2 << 20, `${(grown / 2 ** 20).toFixed(1)} MiB left after the bursts`);
});

test('a handler inside a burst told each that pumps goes on with the burst before the records'
    + ' after it, of values or of a method of a fixed schema', ()=>{
    for (const methods of [undefined, { t: { m: { args: /** @type {const} */ (['i32']),
        answer: /** @type {const} */ ('void') } } }])
    {
        const { a, b } = createLinkMemory({ capacity: 1 << 14 });
        /** @type {number[]} */
        const got = [];
        /** @type {any} */
        let other;
        other = open(b, { t: { m: (/** @type {number} */ n)=>{
            got.push(n);
            if (n === 1)
            {
                other.pump();
            }
        } } });
        const side = open(a, {}, { methods });
        side.tellEach('t', 'm', [[1], [2]]);
        side.tell('t', 'm', [3]);
        side.tellEach('t', 'm', [[4], [5]]);
        other.pump();
        assert.deepEqual(got, [1, 2, 3, 4, 5], methods === undefined ? 'values' : 'fixed');
    }
});

test('a burst told each gives back its lends only once every call of it has returned and'
    + ' settled, a call whose handler pumped included', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 16 });
    /** @type {number[]} */
    const seen = [];
    /** @type {() => void} */
    let go = ()=>{};
    const later = new Promise(resolve=>{
        go = ()=>resolve(undefined);
    });
    /** @type {any} */
    let other;
    other = open(b, { t: { m: async(/** @type {Uint8Array} */ bytes)=>{
        if (bytes[0] === 7)
        {
            // The burst's last call runs in this pump, while this call still runs.
            other.pump();
            await later;
        }
        seen.push(Math.min(...bytes), Math.max(...bytes));
    } } });
    const side = open(a, {});
    side.tellEach('t', 'm', [[new Uint8Array(4096).fill(7)], [new Uint8Array(4096).fill(8)]]);
    other.pump();
    await new Promise(resolve=>setTimeout(resolve, 0));
    // Lends of the same length after it, sent while the first call waits: given room the
    // first call's bytes held, they would be what it reads.
    for (let n = 0; n < 4; n++)
    {
        side.tell('t', 'm', [new Uint8Array(4096).fill(9)]);
    }
    go();
    await later;
    await new Promise(resolve=>setTimeout(resolve, 0));
    assert.deepEqual(seen.slice(0, 4), [8, 8, 7, 7], 'each call reads its own bytes');
    other.pump();
    assert.deepEqual(seen.slice(4), Array(8).fill(9));
});

test('an ask with a timeout whose method\'s name is new and finds no room is not sent within its'
    + ' time, none of the name gone or a part: the method never runs, and a later ask with room'
    + ' is answered', { timeout: 30000 }, async()=>{
    const method = 'm'.repeat(3000);
    for (const [fixed, full] of [[false, false], [true, false], [false, true], [true, true]])
    {
        const how = `${fixed ? 'fixed' : 'values'}, ${full ? 'none of the name gone' : 'a part'}`;
        const methods = fixed ? { t: { [method]: { args: /** @type {const} */ (['i32']),
            answer: /** @type {const} */ ('i32') } } } : undefined;
        const { a, b } = createLinkMemory({ capacity: 1024, gather: 1 << 14 });
        // The other side, a worker that reads nothing for its first 180 ms.
        const worker = new Worker(`
            const { workerData, parentPort } = require('node:worker_threads');
            import(workerData.module).then(({ openLink })=>{
                const got = [];
                const link = openLink(workerData.end, { t: {
                    [workerData.method]: n=>{ got.push(n); return n + 1; },
                    noop: ()=>{},
                    got: ()=>got,
                } }, { methods: workerData.methods });
                parentPort.postMessage('ready');
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 180);
                link.serve();
            });`, { eval: true, workerData: { module: new URL('./link.js', import.meta.url).href,
            end: b, method, methods } });
        left.add(worker);
        await new Promise(resolve=>worker.once('message', resolve));
        const side = open(a, {}, { methods });
        if (full)
        {
            // In the ring, unread: no part of the name has room.
            side.tell('t', 'noop', ['x'.repeat(700)]);
        }
        const started = performance.now();
        assert.throws(()=>side.ask('t', method, [1], 10), LinkNotSent, how);
        const took = performance.now() - started;
        assert.ok(took < 90, `${how}: not sent within its time, not once the name had room`
            + ` (${took.toFixed(0)} ms)`);
        assert.equal(side.ask('t', method, [2], 5000), 3, `${how}: a later ask is answered`);
        assert.deepEqual(side.ask('t', 'got', [], 5000), [2], `${how}: the ask not sent never ran`);
        await worker.terminate();
    }
});
