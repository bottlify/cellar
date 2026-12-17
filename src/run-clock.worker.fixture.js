/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread of the run's clock's gate (`run-clock.itest.js`): a process of its own, its
 * space made in pages of the account it takes, its page file the keeper on the main
 * thread over a channel. It writes and reads its frames by a seeded program inside its
 * quiet section, each frame holding one version at four places, checked against a
 * plain model at every read - while the main thread, short of pages, puts the same
 * frames out from under it. Posts what it found wrong (nothing, in a run that passes).
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openClient } from './channel.js';
import { FRAME_BYTES, placeOf } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { closeTable, remoteFile } from './frames-space.fixture.js';
import { openIdentities } from './identity.js';
import { openPages } from './pages.js';
import { openQuiet } from './quiet.js';
import { openKeeperClient } from './remote.js';

const F = FRAME_BYTES;
const { memory, frames, ram, first, channel, identitiesAt, quietAt, slots, seed, ops, own,
    nullFrame } = workerData;
const identity = openIdentities({ memory, at: identitiesAt, count: slots, boundMs: 5 }).join();
const pages = openPages({ memory, at: 0, first, count: ram, identity });
const quiet = openQuiet({ memory, at: quietAt, slots, identity });
const slot = quiet.join();
const metaBytes = Math.ceil(frames * 4 / 64) * 64 + framesBytes({ count: frames, pageCount: ram });
const meta = /** @type {{ page: number }} */ (pages.takeRun(Math.ceil(metaBytes / F)));
pages.placed(meta.page, Math.ceil(metaBytes / F));
const table = new Uint32Array(memory.buffer, meta.page * F, frames);
closeTable(table);
const space = openFrames({ memory, table, at: meta.page * F + Math.ceil(frames * 4 / 64) * 64,
    nullFrame, pages, quiet, pageFile: remoteFile(openKeeperClient(openClient(channel))),
    prefix: 'sleeper/' });

let state = seed >>> 0;
/** @param {number} n */
const next = n=>{
    state = (state * 1103515245 + 12345) >>> 0;
    return (state >>> 8) % n;
};
/** The places in a frame its version is written at: its first and last bytes among them. */
const AT = [0, 0x1234, 0x8001, 0xffff];
const pause = new Int32Array(new SharedArrayBuffer(4));
/** @type {string[]} */
const wrong = [];
let later = 0;

/**
 * `work` with the place of frame `frame`, inside the section: faulted in first, out of
 * the section to make room where the fault answers so.
 *
 * @param {number} frame @param {(at: number) => void} work
 */
const access = (frame, work)=>{
    quiet.enter(slot);
    try
    {
        for (;;)
        {
            const at = placeOf(table, frame * F);
            if (at >= 0)
            {
                // The delta held a while, one access in four, as a region runs on.
                if (next(4) === 0)
                {
                    Atomics.wait(pause, 0, 0, 0.2);
                }
                work(at);
                return;
            }
            const answer = space.fault(frame);
            if (answer === 'later')
            {
                later++;
                quiet.leave(slot);
                space.settle();
                Atomics.wait(pause, 0, 0, 0.1);
                quiet.enter(slot);
            }
            else if (answer !== 'ok')
            {
                throw new Error(`a fault ${answer} at frame ${frame}`);
            }
        }
    }
    finally
    {
        quiet.leave(slot);
        space.settle();
    }
};

const model = new Uint8Array(own);
for (let frame = 0; frame < own; frame++)
{
    for (;;)
    {
        const answer = space.map(frame * F, F);
        if (answer === 'ok')
        {
            break;
        }
        if (answer !== 'later')
        {
            throw new Error(`a map ${answer}`);
        }
        space.settle();
    }
}
/** Frame `frame`'s four places checked against the model, then (`write`) a new version. @param {number} frame @param {boolean} write */
const touch = (frame, write)=>{
    access(frame, at=>{
        const bytes = new Uint8Array(memory.buffer);
        const seen = AT.map(k=>bytes[at + k]);
        if (seen.some(one=>one !== model[frame]))
        {
            wrong.push(`frame ${frame}: ${seen.join(',')}, not ${model[frame]}`);
        }
        if (write)
        {
            model[frame] = (model[frame] + 1 + next(200)) & 255;
            for (const k of AT)
            {
                bytes[at + k] = model[frame];
            }
        }
    });
};
for (let frame = 0; frame < own; frame++)
{
    touch(frame, true);
}
parentPort?.postMessage({ ready: true });
const done = new Int32Array(workerData.done);
for (let op = 0; op < ops; op++)
{
    touch(next(own), next(2) === 0);
}
for (let frame = 0; frame < own; frame++)
{
    touch(frame, false);
}
Atomics.store(done, 0, 1);
parentPort?.postMessage({ wrong, later, figures: space.figures() });
