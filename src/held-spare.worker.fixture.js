/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program of the bottle's gate (`held-spare.itest.js`): it commits memory till it is refused,
 * says how much, and once told to asks again.
 */

import { parentPort } from 'node:worker_threads';
import { framesBytes, openFrames } from './frames.js';
import { closeTable } from './frames-space.fixture.js';
import { wake } from './bell.js';
import { joined } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';

const F = 65536;
const FRAMES = 2048;
const port = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
const run = await joined();
const { told } = run.extra;
const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
closeTable(table);
const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
    identity: run.identity });
const space = openFrames({ memory: run.memory, table, nullFrame: F,
    pages: run.pages, quiet, pageFile: null,
    at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })) });
let at = 0;
/** Mapped till refused: how many frames, and the longest a map took, in ms. */
const fill = ()=>{
    const from = at;
    let longest = 0;
    for (;;)
    {
        const began = performance.now();
        let answer = space.map(at * F, F);
        if (answer === 'later')
        {
            try
            {
                answer = run.pages.withRoom(1, ()=>{
                    const now = space.map(at * F, F);
                    return now === 'later' ? null : now;
                }, ()=>'no page');
            }
            catch {
                answer = 'failed';
            }
        }
        longest = Math.max(longest, performance.now() - began);
        if (answer !== 'ok')
        {
            return { frames: at - from, longest };
        }
        at++;
    }
};
const say = (/** @type {{ frames: number, longest: number }} */ { frames, longest })=>{
    const words = new Int32Array(told);
    words[1] = frames;
    words[2] = Math.round(longest);
    Atomics.add(words, 0, 1);
    wake(words, 0, 3);
    port.postMessage('said');
};
port.on('message', message=>{
    message === 'fill' && say(fill());
});
port.postMessage('ready');
