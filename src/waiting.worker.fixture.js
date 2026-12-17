/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The two sides of `waiting.itest.js`. Side A serves a channel and blocks in a
 * link's `ask` to side B; B's handler asks A's channel before it answers, so
 * the ask is answered only where A serves its channel while it waits.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { serveWhileWaiting } from './bell.js';
import { openClient, openServer } from './channel.js';
import { openLink } from './link.js';

const { role, end, channel, hook, timeoutMs } = workerData;

if (role === 'a')
{
    const server = openServer(channel);
    const link = openLink(end, {});
    if (hook)
    {
        // What A's thread serves whatever it waits on.
        serveWhileWaiting(()=>{
            server.serve(request=>Uint8Array.of(request[0] + 1), { timeoutMs: 0 });
        });
    }
    const started = performance.now();
    /** @type {unknown} */
    let answer;
    try
    {
        answer = link.ask('b', 'work', [41], timeoutMs * 4);
    }
    catch (e){
        answer = `failed: ${/** @type {Error} */ (e).message}`;
    }
    parentPort?.postMessage({ answer, ms: performance.now() - started });
    link.close();
}
else
{
    const client = openClient(channel);
    const link = openLink(end, { b: { work: (/** @type {number} */ value)=>
        client.ask(Uint8Array.of(value), { timeoutMs, read: answer=>answer[0] }) } });
    link.serve().catch(()=>{}).finally(()=>parentPort?.postMessage('done'));
}
