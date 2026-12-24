/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A pump of only the named methods (`pump({ only })`): a thread waiting inside
 * its hook answers the one request its lock's holder waits on, and runs
 * nothing else; every other record waits for the next full pump, in order.
 */

import { afterEach } from 'node:test';
import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { serveWhileWaiting } from './bell.js';
import { createLinkMemory, openLink } from './link.js';
import { openWords } from './words.js';

/** @type {Set<{ terminate?: () => any, close?: () => any }>} */
const left = new Set();
afterEach(async()=>{
    for (const each of left)
    {
        await (each.terminate?.() ?? each.close?.());
    }
    left.clear();
});

test('a waiter serving only the method its lock\'s holder asks takes the lock, and the records'
    + ' around that call run at the next full pump, in order', { timeout: 30000 }, async()=>{
    for (const fixed of [false, true])
    {
        const how = fixed ? 'in place' : 'values';
        const methods = fixed ? { executor: { held: { args: /** @type {const} */ (['i32']),
            answer: /** @type {const} */ ('i32') } } } : undefined;
        const { a, b } = createLinkMemory({ capacity: 1 << 14 });
        const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
        const place = { memory, at: 0, count: 2 };
        // The holder: takes the lock, sends records of other methods, then asks the waiter
        // and gives the lock back only once it is answered.
        const worker = new Worker(`
            const { workerData, parentPort } = require('node:worker_threads');
            Promise.all([import(workerData.link), import(workerData.words)])
                .then(([{ openLink }, { openWords }])=>{
                    const lock = openWords(workerData.place).lock(0);
                    const link = openLink(workerData.end, {}, { methods: workerData.methods });
                    lock.take();
                    parentPort.postMessage('held');
                    link.tell('t', 'other', [1]);
                    link.tellEach('t', 'other', [[2], [3]]);
                    link.tell('executor', 'fault', [4]);
                    const answer = link.ask('executor', 'held', [7], 10000);
                    link.tell('t', 'other', [5]);
                    lock.release();
                    parentPort.postMessage(answer);
                });`, { eval: true, workerData: { link: new URL('./link.js', import.meta.url).href,
            words: new URL('./words.js', import.meta.url).href, end: b, place, methods } });
        left.add(worker);
        const answered = new Promise(resolve=>{
            worker.on('message', message=>{
                if (message !== 'held')
                {
                    resolve(message);
                }
            });
        });
        await new Promise(resolve=>worker.once('message', resolve));
        /** @type {any[]} */
        const got = [];
        const side = openLink(a, {
            t: { other: (/** @type {number} */ n)=>{
                got.push(n);
            } },
            executor: {
                held: (/** @type {number} */ n)=>{
                    got.push(`held ${n}`);
                    return n + 1;
                },
                fault: (/** @type {number} */ n)=>{
                    got.push(`fault ${n}`);
                },
            },
        }, { methods });
        left.add(side);
        const lock = openWords(place).lock(0);
        let served = 0;
        const unserve = serveWhileWaiting(()=>{
            served += side.pump({ only: { executor: ['held'] } });
        });
        assert.equal(lock.take(10000), true, `${how}: the lock taken`);
        unserve();
        assert.ok(served >= 1, `${how}: the hook ran the call`);
        assert.equal(await answered, 8, `${how}: the holder was answered`);
        assert.deepEqual(got, ['held 7'], `${how}: nothing but the named method ran`);
        lock.release();
        for (let turns = 0; got.length < 6 && turns < 1000; turns++)
        {
            side.pump();
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        assert.deepEqual(got, ['held 7', 1, 2, 3, 'fault 4', 5],
            `${how}: the rest run by a full pump, in the order sent`);
        side.close();
        await worker.terminate();
    }
});

test('a pump of only named methods refuses what names no methods', ()=>{
    const { a } = createLinkMemory({ capacity: 1 << 12 });
    const side = openLink(a, {});
    left.add(side);
    for (const only of [null, 'executor.held', { executor: 'held' }, { executor: [1] }])
    {
        assert.throws(()=>side.pump({ only: /** @type {any} */ (only) }), TypeError);
    }
    assert.equal(side.pump({ only: {} }), 0);
});

test('a pump of only named methods runs a named burst past the records before it, and a full'
    + ' pump after runs those in order; a named handler that pumps in full runs them from the'
    + ' head', ()=>{
    for (const methods of [undefined, { e: { f: { args: /** @type {const} */ (['i32']),
        answer: /** @type {const} */ ('void') } } }])
    {
        const how = methods === undefined ? 'values' : 'fixed';
        const { a, b } = createLinkMemory({ capacity: 1 << 14 });
        /** @type {any[]} */
        const got = [];
        /** @type {any} */
        let other;
        other = openLink(b, {
            t: { o: (/** @type {number} */ n)=>{
                got.push(n);
            } },
            e: { f: (/** @type {number} */ n)=>{
                got.push(`f${n}`);
                if (n === 7)
                {
                    other.pump();
                }
            } },
        });
        left.add(other);
        const side = openLink(a, {}, { methods });
        left.add(side);
        side.tell('t', 'o', [1]);
        side.tellEach('e', 'f', [[2], [3]]);
        side.tell('t', 'o', [4]);
        assert.equal(other.pump({ only: { e: ['f'] } }), 1, `${how}: the burst, one record`);
        assert.deepEqual(got, ['f2', 'f3'], `${how}: only the named burst`);
        assert.equal(other.pump({ only: { e: ['f'] } }), 0, `${how}: nothing named is left`);
        other.pump();
        assert.deepEqual(got, ['f2', 'f3', 1, 4], `${how}: the rest in order`);
        got.length = 0;
        side.tell('t', 'o', [5]);
        side.tell('t', 'o', [6]);
        side.tell('e', 'f', [7]);
        side.tell('t', 'o', [8]);
        other.pump({ only: { e: ['f'] } });
        assert.deepEqual(got, ['f7', 5, 6, 8], `${how}: a full pump inside it runs from the head`);
        other.pump();
        assert.deepEqual(got, ['f7', 5, 6, 8], `${how}: each once`);
    }
});

test('a pump of named methods past a record not named goes on from where it ran, not from the'
    + ' head: linear in the records, in order', t=>{
    /** @param {number} count */
    const pumped = count=>{
        const { a, b } = createLinkMemory({ capacity: 1 << 21 });
        /** @type {any[]} */
        const got = [];
        const other = openLink(b, {
            t: { o: (/** @type {number} */ n)=>void got.push(`o${n}`) },
            e: { f: (/** @type {number} */ n)=>void got.push(n) },
        });
        const side = openLink(a, {});
        side.tell('t', 'o', [0]);
        for (let n = 0; n < count; n++)
        {
            side.tell('e', 'f', [n]);
        }
        const started = performance.now();
        assert.equal(other.pump({ only: { e: ['f'] } }), count);
        const ms = performance.now() - started;
        assert.deepEqual(got, Array.from({ length: count }, (_, n)=>n), 'the named, in order');
        other.pump();
        assert.equal(got[count], 'o0', 'the one not named at the next full pump');
        side.close();
        other.close();
        return ms;
    };
    // The same records pumped as eight pumps of 2000 and as one of 16000: linear takes
    // about as long either way (1.0 to 1.3 times here), looking from the head after each
    // call about 7 times longer as one. Nothing but time shows the scan - the records it
    // steps over are run ones, never asked for their names - so time it is, judged at 3,
    // and only where the ratio lies on one side of it however far the noise (how far
    // apart the two least runs of an arm lie) may have moved it; elsewhere it judges
    // nothing. The two arms are the same work and so about as long, so the machine's
    // other threads preempt both alike: a short arm slips between the preemptions a long
    // one meets.
    const small = 2000;
    const parts = 8;
    const large = parts * small;
    const limit = 3;
    const inParts = ()=>Array.from({ length: parts }, ()=>pumped(small)).reduce((x, y)=>x + y);
    inParts();
    pumped(large);
    /** @type {number[]} */
    const smalls = [];
    /** @type {number[]} */
    const larges = [];
    // Interleaved, so a stretch of the machine's other work slows both alike; the least
    // of each is the run the least slowed, and how far the next least lies from it is
    // how well the least is known.
    for (let n = 0; n < 7; n++)
    {
        smalls.push(inParts());
        larges.push(pumped(large));
    }
    const least = (/** @type {number[]} */ runs)=>Math.min(...runs);
    const next = (/** @type {number[]} */ runs)=>[...runs].sort((x, y)=>x - y)[1];
    const ratio = least(larges) / least(smalls);
    const spread = Math.max(next(smalls) / least(smalls), next(larges) / least(larges));
    const said = `${large} records in one pump ${least(larges).toFixed(2)} ms, in ${parts} of`
        + ` ${small} ${least(smalls).toFixed(2)} ms: ${ratio.toFixed(2)} times, the two least`
        + ` runs ${spread.toFixed(2)} times apart`;
    t.diagnostic(said);
    if (ratio / spread < limit && ratio * spread >= limit)
    {
        t.skip(`not measured: the noise may have carried the ratio across ${limit} - ${said}`);
        return;
    }
    assert.ok(ratio < limit, said);
});

test('a pump of named methods whose handler pumps on its own goes on from the new head: every'
    + ' named record left runs once, in order, the list moved or started again under it', ()=>{
    for (const how of ['head moved', 'started again'])
    {
        const { a, b } = createLinkMemory({ capacity: 1 << 16 });
        /** @type {any[]} */
        const got = [];
        const side = openLink(a, {});
        /** @type {any} */
        let other;
        other = openLink(b, {
            t: { o: (/** @type {number} */ n)=>void got.push(`o${n}`) },
            e: { f: (/** @type {number} */ n)=>{
                got.push(n);
                if (n !== 2)
                {
                    return;
                }
                if (how === 'head moved')
                {
                    // The records not named at the head run, ahead of the scan's place.
                    other.pump({ only: { t: ['o'] } });
                    return;
                }
                // Everything taken runs and the list starts again; records come after,
                // taken (the pump names nothing of theirs) where the list begins anew.
                other.pump();
                side.tell('e', 'f', [10]);
                side.tell('t', 'o', [11]);
                side.tell('e', 'f', [12]);
                other.pump({ only: { t: ['none'] } });
            } },
        });
        side.tell('t', 'o', [0]);
        side.tell('t', 'o', [1]);
        side.tell('e', 'f', [1]);
        side.tell('e', 'f', [2]);
        side.tell('t', 'o', [3]);
        side.tell('e', 'f', [3]);
        side.tell('e', 'f', [4]);
        const ran = other.pump({ only: { e: ['f'] } });
        if (how === 'head moved')
        {
            assert.deepEqual(got, [1, 2, 'o0', 'o1', 'o3', 3, 4], `${how}: each once, in order`);
            assert.equal(ran, 4, `${how}: the four named`);
        }
        else
        {
            // The nested full pump ran 3 and 4 and the others; the scan, from the head of
            // the list begun again, runs 10 and 12 and leaves 11.
            assert.deepEqual(got, [1, 2, 'o0', 'o1', 'o3', 3, 4, 10, 12],
                `${how}: each once, in order`);
            other.pump();
            assert.deepEqual(got.slice(9), ['o11'], `${how}: the one not named after`);
        }
        other.pump();
        side.close();
        other.close();
    }
});

test('a pump of words alone answers the calls of words and leaves every record, and one of a'
    + ' method in place, for the next full pump', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 14, slots: 4 });
    /** @type {string[]} */
    const ran = [];
    const side = openLink(a, { t: { told: ()=>ran.push('told') } }, { words: (request, answer)=>{
        ran.push(`words ${request[0]}`);
        answer[0] = request[0] + 1;
        return 4;
    } });
    const other = openLink(b, {});
    left.add(side);
    left.add(other);
    other.tell('t', 'told', []);
    const answered = other.callBytes(new Uint8Array(Int32Array.of(7).buffer),
        answer=>new Int32Array(answer.buffer, answer.byteOffset, 1)[0]);
    assert.equal(side.pump({ only: { t: ['none'] } }), 0, 'not without being asked for');
    assert.equal(side.pump({ words: true }), 1);
    assert.deepEqual(ran, ['words 7']);
    other.pump();
    assert.equal(await answered, 8);
    side.pump();
    assert.deepEqual(ran, ['words 7', 'told']);
});
