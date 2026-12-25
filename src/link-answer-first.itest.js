/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An answer waits for no room its asker holds: one thread asks and sleeps, and the other, in the
 * handler of that question, sends it many large values it keeps, more than the stash has room for.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createLinkMemory } from './link.js';

const THREAD = `const { workerData, parentPort } = require('node:worker_threads');
import(workerData.at).then(async({ openLink })=>{
    if (workerData.asks)
    {
        const side = openLink(workerData.end, { t: { keeps: ()=>new Promise(()=>{}) } });
        const began = performance.now();
        const got = workerData.words ? side.askBytes([1], answer=>answer[0])
            : side.ask('t', 'asked');
        parentPort.postMessage({ got, ms: performance.now() - began });
        return;
    }
    const send = ()=>{
        for (let n = 0; n < 64; n++)
        {
            side.call('t', 'keeps', [new Uint8Array(200_000)]).catch(()=>{});
        }
    };
    const side = openLink(workerData.end, { t: { asked(){
        send();
        return 7;
    } } }, { words: (request, answer)=>{
        send();
        answer[0] = 7;
        return 1;
    } });
    parentPort.postMessage('serves');
    side.serve().catch(()=>{});
});`;

for (const words of [true, false])
{
    test(`${words ? 'a call of words' : 'a value call'} is answered while its asker keeps all the`
        + ' stash', { timeout: 30_000 }, async()=>{
        const { a, b } = createLinkMemory();
        const at = new URL('./link.js', import.meta.url).href;
        const answerer = new Worker(THREAD, { eval: true, workerData: { at, end: a, words,
            asks: false } });
        await new Promise(resolve=>answerer.once('message', resolve));
        const asker = new Worker(THREAD, { eval: true, workerData: { at, end: b, words,
            asks: true } });
        const said = await Promise.race([
            new Promise(resolve=>asker.once('message', resolve)),
            new Promise(resolve=>setTimeout(resolve, 10_000, 'both stand'))]);
        await Promise.all([answerer.terminate(), asker.terminate()]);
        assert.equal(said.got, 7, String(said));
        assert.ok(said.ms < 2000, `${said.ms} ms`);
    });
}
