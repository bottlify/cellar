/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread of the wait for room's gate (`room-wait.itest.js`): a taker that asks for pages
 * again and again, a hoarder that takes every page it finds free and waits for none, or a
 * space of frames whose page file stalls.
 */

import { parentPort } from 'node:worker_threads';
import { framesBytes, openFrames } from './frames.js';
import { closeTable } from './frames-space.fixture.js';
import { joined } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';

const F = 65536;
const FRAMES = 512;
const port = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
const run = await joined();
const { role, asks = 0, holdMs = 0, stallMs = 0, nullFrame = 0, seed = 0 } = run.extra;
const word = new Int32Array(new SharedArrayBuffer(4));
/** @param {number} ms */
const held = ms=>{
    Atomics.wait(word, 0, 0, ms);
};
let state = seed >>> 0;
/** @param {number} n */
const next = n=>{
    state = (state * 1103515245 + 12345) >>> 0;
    return (state >>> 8) % n;
};

/** One ask: its page given back after a while, or why it was refused, and the ms it took. */
const ask = ()=>{
    const started = performance.now();
    try
    {
        const { page } = /** @type {{ page: number }} */ (run.pages.withRoom(1,
            ()=>run.pages.take(), ()=>'no page'));
        const ms = performance.now() - started;
        held(next(holdMs + 1));
        run.pages.give(page);
        return { ms, why: '', message: '' };
    }
    catch (e){
        return { ms: performance.now() - started, why: /** @type {any} */ (e).why ?? 'threw',
            message: String(e) };
    }
};

if (role === 'taker')
{
    port.on('message', message=>{
        if (message !== 'go')
        {
            return;
        }
        /** @type {ReturnType<typeof ask>[]} */
        const answers = [];
        for (let n = 0; n < asks; n++)
        {
            answers.push(ask());
        }
        port.postMessage({ answers });
    });
}
else if (role === 'hoarder')
{
    port.on('message', message=>{
        if (message !== 'go')
        {
            return;
        }
        /** @type {number[]} */
        const hoard = [];
        const done = new Int32Array(run.extra.done);
        while (Atomics.load(done, 0) === 0)
        {
            const got = run.pages.take();
            if (got !== null)
            {
                hoard.push(got.page);
            }
            if (hoard.length > 60)
            {
                run.pages.give(/** @type {number} */ (hoard.shift()));
            }
        }
        for (const page of hoard)
        {
            run.pages.give(page);
        }
        port.postMessage('over');
    });
}
else
{
    // A space that fills the RAM with its frames, and puts them out for others' want.
    const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
        slots: 8, identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
        at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
        pageFile: { evict(){
            port.postMessage('writing');
            held(stallMs);
            return true;
        }, restore: ()=>false, drop: ()=>true } });
    for (let frame = 0; run.pages.free() > 0; frame++)
    {
        space.map(frame * F, F);
    }
    port.on('message', message=>{
        if (message === 'go')
        {
            while (run.pages.demand() === 0)
            {
                held(1);
            }
            space.settle();
        }
    });
}
port.postMessage('ready');
