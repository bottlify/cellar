/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A question is never left in silence while the thread that answers lives: one whose handler fails
 * is answered with the failure and the next are served, whoever turns the side - its own serve or
 * a host's loop; where a serve cannot go on it closes the link, and whoever waits is told at once.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { createLinkMemory, openLink } from './link.js';

/** The answer, the failure's words, or that neither came. @param {Promise<unknown>} call */
const within = call=>Promise.race([call.then(got=>got, e=>`${e.name}: ${e.message}`),
    new Promise(resolve=>setTimeout(()=>resolve('silence'), 1000).unref())]);

/** @type {[string, (side: any) => Promise<unknown>, unknown][]} */
const FAULTS = [
    ['a call of words whose handler throws', side=>side.callBytes([9], ()=>0), 'Error: words'],
    ['a call whose handler throws', side=>side.call('t', 'throws'), 'Error: now'],
    ['a call whose handler rejects later', side=>side.call('t', 'rejects'), 'Error: later'],
    ['a call nothing answers', side=>side.call('t', 'none'), 'Error: link: nothing answers t.none'],
    ['a call whose answer cannot cross', side=>side.call('t', 'odd'), null],
];

for (const served of ['its serve', 'a loop of its host'])
{
    test(`a question that fails is answered so and the next served, the side turned by ${served}`,
        async()=>{
            const { a, b } = createLinkMemory();
            const server = openLink(a, { t: { throws(){
                throw new Error('now');
            }, rejects: async()=>{
                throw new Error('later');
            }, odd: ()=>Symbol('no value'), ok: ()=>1 } }, { words: (request, answer)=>{
                if (request[0] === 9)
                {
                    throw new Error('words');
                }
                answer[0] = request[0] + 1;
                return 1;
            } });
            const client = openLink(b);
            const reading = client.serve();
            const serving = served === 'its serve' ? server.serve() : (async()=>{
                while (!server.closed())
                {
                    await server.idleAsync(50);
                }
            })();
            for (const [what, ask, said] of FAULTS)
            {
                const got = await within(ask(client));
                said === null ? assert.match(String(got), /Error: /, what)
                    : assert.equal(got, said, what);
                assert.equal(await within(client.callBytes([4], answer=>answer[0])), 5, what);
                assert.equal(await within(client.call('t', 'ok')), 1, what);
            }
            assert.equal(server.closed(), false);
            client.close();
            await Promise.all([reading, serving]);
        });
}

test('a serve that cannot go on closes the link: a thread asleep in a question is told at once',
    async()=>{
        const { a, b } = createLinkMemory();
        const server = openLink(a, {}, { words: ()=>{
            throw new Error('not reached');
        } });
        // Its question, and a record no link writes before it, which its pump cannot read.
        const asker = new Worker(`const { workerData, parentPort } = require('node:worker_threads');
import(workerData.at + 'link.js').then(async({ openLink })=>{
    const { openRing } = await import(workerData.at + 'ring.js');
    const side = openLink(workerData.b);
    const forged = openRing(workerData.b.out);
    const at = forged.reserve(8);
    forged.bytes.fill(0xfe, at, at + 8);
    forged.commit();
    const began = performance.now();
    let said = 'answered';
    try
    {
        side.askBytes([1], ()=>0);
    }
    catch (e){
        said = e.name;
    }
    parentPort.postMessage({ said, ms: performance.now() - began });
});`, { eval: true, workerData: { b, at: new URL('./', import.meta.url).href } });
        const answer = new Promise(resolve=>asker.once('message', resolve));
        // Asleep by then.
        await new Promise(resolve=>setTimeout(resolve, 300));
        await assert.rejects(server.serve(), /shorter than its head/);
        const { said, ms } = /** @type {any} */ (await Promise.race([answer,
            new Promise(resolve=>setTimeout(()=>resolve({ said: 'silence', ms: 0 }), 2000)
                .unref())]));
        await asker.terminate();
        assert.equal(said, 'LinkClosed');
        assert.ok(ms < 1500, `${ms} ms`);
    });
