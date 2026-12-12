/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A side of the reopening gate of methods (`link-methods.itest.js`), opened with an
 * identity of its own. A server (`role: 'serve'`) logs each call it runs, in order, and
 * posts its log when asked. A client runs its phases of interleaved calls - a call
 * told, an ask of a method in place, a value call - each phase after the main thread
 * says go (`go`, a word it counts up), and posts what came back.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openIdentities } from './identity.js';
import { openLink } from './link.js';

const { role, end, table, count, from, phases, go } = workerData;
const identity = openIdentities({ memory: table, at: 0, count }).join();
const port = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
const METHODS = { t: { add: { args: /** @type {const} */ (['i32', 'i32']),
    answer: /** @type {const} */ ('i32') } } };
/** The steps of a phase. */
const STEPS = 150;

if (role === 'serve')
{
    /** @type {[string, number][]} */
    const log = [];
    /** @type {string[]} */
    const told = [];
    const link = openLink(end, { t: {
        note: (/** @type {number} */ n)=>{
            log.push(['note', n]);
        },
        add: (/** @type {number} */ n, /** @type {number} */ m)=>{
            log.push(['add', n]);
            return n + m;
        },
        val: (/** @type {number} */ n)=>{
            log.push(['val', n]);
            return -n;
        },
        big: (/** @type {number[]} */ ...n)=>{
            log.push(['big', n[0]]);
            return n[0] + n[1] + n[2];
        },
    } }, { identity, onTellFailure: e=>told.push(/** @type {Error} */ (e).name) });
    // Asked, it posts what it ran, and its calls told that it did not.
    port.on('message', ()=>port.postMessage({ log, staleTells: link.figures().staleTells, told,
        last: /** @type {Error | null} */ (link.lastTellFailure)?.name ?? null }));
    port.postMessage({ id: identity.id });
    void link.serve();
}
else
{
    const link = openLink(end, {}, { identity, methods: METHODS });
    port.postMessage({ id: identity.id });
    const words = new Int32Array(go);
    for (let phase = 0; phase < phases; phase++)
    {
        Atomics.wait(words, 0, phase);
        // The server's opening, before the go, sent its reset first: read before the phase,
        // so its calls name what that opening was sent. A call sent before the reset is
        // read names the opening before's numbers, and the new opening fails it.
        link.pump();
        /** @type {number[]} */
        const asked = [];
        /** @type {Promise<number>[]} */
        const called = [];
        const first = from + phase * STEPS;
        for (let n = first; n < first + STEPS; n++)
        {
            link.tell('t', 'note', [n]);
            asked.push(link.ask('t', 'add', [n, 1]));
            called.push(link.call('t', 'val', [n]));
        }
        const settled = { all: false };
        const values = Promise.all(called).finally(()=>{
            settled.all = true;
        });
        while (!settled.all)
        {
            link.pump();
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        port.postMessage({ asked, values: await values, inPlace: link.figures().inPlace });
    }
}
