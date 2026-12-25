/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread that sends to one it attached is not held for good where that one ends with the room
 * full of what it never read: its end is told on the sender's event loop, so the sender must come
 * back to it.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';

/** The thread that attaches another, answers its reads and says each turn of its loop. */
const PARENT = `const { workerData, parentPort, Worker } = require('node:worker_threads');
(async()=>{
    const { createMemory } = await import(workerData.at + 'memory.js');
    const run = await createMemory({ memory: { hot: 16 << 20 }, threads: 4 });
    const child = new Worker(workerData.child, { eval: true, workerData });
    let ended = false;
    child.on('exit', ()=>{
        ended = true;
    });
    const read = ()=>new Uint8Array(workerData.bytes);
    const { link } = await run.attach(child, { handlers: { t: {
        read: workerData.late ? ()=>new Promise(done=>setTimeout(()=>done(read()), 1)) : read,
    } } });
    link.serve().catch(()=>{});
    setInterval(()=>parentPort.postMessage(ended ? 'told of the end' : 'turns'), 20);
})();`;
/** It asks for more than the room holds, reads none of it, and ends. */
const CHILD = `const { workerData } = require('node:worker_threads');
import(workerData.at + 'memory.js').then(async({ joined })=>{
    const run = await joined();
    for (let n = 0; n < 40; n++)
    {
        run.parent.call('t', 'read', []).catch(()=>{});
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    process.exit(0);
});`;

for (const late of [false, true])
{
    for (const bytes of [100, 20_000, 200_000])
    {
        // Red, and known: the send waits for room with no end. Few bytes are the control.
        const todo = bytes > 100 && 'a send that waits for room no reader will ever give';
        test(`40 answers of ${bytes / 1000} KB${late ? ', given late,' : ''} to a thread that ends`
            + ' unread: the thread that answers comes back to its loop', { todo }, async()=>{
            const parent = new Worker(PARENT, { eval: true, workerData: { late, bytes,
                child: CHILD, at: new URL('./', import.meta.url).href } });
            /** @type {string[]} */
            const heard = [];
            const told = new Promise(resolve=>parent.on('message', said=>{
                heard.push(said);
                said === 'told of the end' && resolve(true);
            }));
            const came = await Promise.race([told,
                new Promise(resolve=>setTimeout(()=>resolve(false), 3000))]);
            await parent.terminate();
            assert.ok(came, `never told: ${heard.length} turns of its loop before`);
        });
    }
}
