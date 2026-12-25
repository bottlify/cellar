/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call in place is answered though a value the answering side sends has no room yet: the room
 * may be the asker's to give back, and it sleeps till it is answered.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createLinkMemory, openLink } from './link.js';

for (const [what, fails] of /** @type {[string, boolean][]} */ ([['answer', false],
    ['failure', true]]))
{
    test(`the ${what} of a call in place reaches a side that keeps the room a value sent before it`
        + ' waits for', { timeout: 20_000 }, async()=>{
        const { a, b } = createLinkMemory({ capacity: 1 << 14, words: 8, stash: 8192 });
        let asked = 0;
        const server = openLink(a, {}, { words: ()=>{
            asked++;
            server.tell('asker', 'take', [new Uint8Array(6000).fill(asked)]);
            if (fails && asked > 1)
            {
                throw new Error('said no');
            }
            return 4;
        } });
        const ended = server.serve();
        const worker = new Worker(`
            const { parentPort, workerData } = require('node:worker_threads');
            import(workerData.url).then(({ openLink })=>{
                const taken = [];
                // Kept for as long as its handler runs on.
                const link = openLink(workerData.end, { asker: { take: bytes=>{
                    taken.push(bytes[0]);
                    return new Promise(()=>{});
                } } });
                const said = [];
                for (let k = 0; k < 4; k++)
                {
                    try
                    {
                        said.push(link.askBytes(new Uint8Array(8), answer=>answer.length, 3000));
                    }
                    catch (e){
                        said.push(e.name + ': ' + e.message);
                    }
                }
                parentPort.postMessage({ said, taken });
            });`, { eval: true, workerData: { end: b,
            url: new URL('./link.js', import.meta.url).href } });
        const { said, taken } = await new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        });
        await worker.terminate();
        server.close();
        await ended.catch(()=>{});
        assert.deepEqual(said, fails ? [4, ...Array(3).fill('Error: said no')] : [4, 4, 4, 4]);
        // An answer of words may come first of all.
        assert.ok(taken.length === 0 || taken[0] === 1);
    });
}

for (const awaited of [true, false])
{
    test(`a value call whose handler sends the asker values it keeps is answered: ${awaited
        ? 'the sends waited for' : 'sent and not waited for'}`, { timeout: 20_000 }, async()=>{
        const { a, b } = createLinkMemory({ capacity: 1 << 15, words: 8, stash: 8192 });
        /** @type {import('./link.js').Link} */
        const server = openLink(a, { desk: { go: (/** @type {number} */ k)=>{
            const sent = server.call('asker', 'take', [new Uint8Array(6000).fill(k)]);
            awaited || server.tell('asker', 'take', [new Uint8Array(6000).fill(k + 100)]);
            sent.catch(()=>{});
            return k;
        } } });
        const ended = server.serve();
        const worker = new Worker(`
            const { parentPort, workerData } = require('node:worker_threads');
            import(workerData.url).then(({ openLink })=>{
                const taken = [];
                const link = openLink(workerData.end, { asker: { take: bytes=>{
                    taken.push(bytes[0]);
                    return new Promise(()=>{});
                } } });
                const said = [];
                const began = performance.now();
                for (let k = 1; k < 5; k++)
                {
                    said.push(link.ask('desk', 'go', [k]));
                }
                parentPort.postMessage({ said, taken, ms: performance.now() - began });
            });`, { eval: true, workerData: { end: b,
            url: new URL('./link.js', import.meta.url).href } });
        const { said, taken, ms } = await new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        });
        await worker.terminate();
        server.close();
        await ended.catch(()=>{});
        assert.deepEqual(said, [1, 2, 3, 4]);
        assert.equal(taken.length, awaited ? 4 : 8, 'each came, in its order');
        assert.ok(ms < 2000, `${ms} ms`);
    });
}
