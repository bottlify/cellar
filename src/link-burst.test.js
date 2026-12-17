/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Calls in place answered in a pass: the answers of the calls waiting go out
 * together, one count and one ring, as the pass ends - each its own, failures
 * included, in order - or before the answering side waits meanwhile, as the
 * other side may need one of them to answer what it waits for.
 */

import { afterEach } from 'node:test';
import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createLinkMemory, openLink } from './link.js';

/** A word's bytes, as a call in place takes its request. @param {number} n */
const wordOf = n=>new Uint8Array(Int32Array.of(n).buffer);

/** @type {Set<{ terminate?: () => any, close?: () => any }>} */
const left = new Set();
afterEach(async()=>{
    for (const each of left)
    {
        await (each.terminate?.() ?? each.close?.());
    }
    left.clear();
});

test('a burst of calls in place answered in one pass: each gets its own answer or failure, in'
    + ' order, the count published once', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 14, words: 2, slots: 8 });
    const server = openLink(b, {}, { words: (request, answer)=>{
        if (request[0] % 3 === 2)
        {
            throw new RangeError(`refused ${request[0]}`);
        }
        answer[0] = request[0] * 10;
        return 4;
    } });
    const side = openLink(a, {});
    left.add(side).add(server);
    for (let round = 0; round < 20; round++)
    {
        /** @type {Promise<any>[]} */
        const calls = [];
        for (let k = 0; k < 8; k++)
        {
            calls.push(side.callBytes(wordOf(round * 8 + k), answer=>
                new Int32Array(answer.buffer, answer.byteOffset, 1)[0]).then(value=>({ value }),
                e=>({ error: e.message })));
        }
        const sent = server.figures().sent;
        server.pump();
        // One count and one ring for the eight answers, and a record each of the failures.
        const failures = [0, 1, 2, 3, 4, 5, 6, 7].filter(k=>(round * 8 + k) % 3 === 2).length;
        assert.equal(server.figures().sent - sent, 1 + failures, 'one publish a pass');
        side.pump();
        assert.deepEqual(await Promise.all(calls), Array.from({ length: 8 }, (_, k)=>{
            const n = round * 8 + k;
            return n % 3 === 2 ? { error: `refused ${n}` } : { value: n * 10 };
        }));
    }
});

test('the answers of a pass are published before a handler in it waits: the other side, asked'
    + ' back, waits for one of them to answer', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 14, words: 2, slots: 2 });
    // The other side, a worker: a word call out, then a call in place that blocks; asked
    // back meanwhile, it waits for its word call's answer before it answers.
    const worker = new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        import(workerData.module).then(({ openLink })=>{
            const link = openLink(workerData.end, { c: { z: ()=>{
                link.waitWords(2000);
                return link.answer[0];
            } } });
            link.request[0] = 5;
            link.sendWords();
            const got = link.askBytes([1, 0, 0, 0], answer=>answer[0], 4000);
            parentPort.postMessage(got);
        });`, { eval: true, workerData: { module: new URL('./link.js', import.meta.url).href,
        end: a } });
    left.add(worker);
    /** @type {import('./link.js').Link} */
    const server = openLink(b, {}, { words: (request, answer)=>{
        // The word call answers its request and one; the call in place asks the worker,
        // which answers only once it has that answer.
        answer[0] = request[0] === 1 ? server.ask('c', 'z', [], 3000) * 2 : request[0] + 1;
    } });
    left.add(server);
    const got = new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    });
    server.serve().catch(()=>{});
    assert.equal(await got, 12);
});
