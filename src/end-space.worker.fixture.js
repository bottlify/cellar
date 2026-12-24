/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A process that is killed (`end-space.itest.js`): it joins the run, makes a space of its own
 * and stops for good where it is told to - `inside` its section with a frame pinned, or in the
 * middle of a `fault`, its lock let go of or `locked` - and never goes on.
 */

import { parentPort } from 'node:worker_threads';
import { closeTable } from './frames-space.fixture.js';
import { framesBytes, openFrames } from './frames.js';
import { joined } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';
import { openKeeperClient } from './remote.js';
import { openClient } from './channel.js';

const F = 65536;
const run = await joined();
const { channel, frames: count, nullFrame, at: stop, prefix } = /** @type {any} */ (run.extra);
/** @param {any} said */
const stopFor = said=>{
    parentPort?.postMessage(said);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
const table = new Uint32Array(run.memory.buffer, run.place(count * 4), count);
closeTable(table);
const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 16 })), slots: 16,
    identity: run.identity });
const slot = quiet.join();
const client = openKeeperClient(openClient(channel));
const file = client.pageFile;
const headAt = run.place(framesBytes({ count, pageCount: run.pages.count }));
let stops = false;
const said = ()=>({ space: run.spaceOf(headAt), id: run.identity.id });
const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
    at: headAt, prefix, pageFile: { ...file, byFrame: undefined, restore: (name, view)=>{
        stops && stopFor(said());
        return file.restore(name, view);
    } } });
space.map(0, count * F);
for (let frame = 0; frame < count; frame += 2)
{
    while (space.evictNow(frame * F, F) === 0 && space.settle() > 0)
    {
        // Until it is out.
    }
}
space.pin(F, F);
quiet.enter(slot);
if (stop === 'locked')
{
    space.locked(()=>stopFor(said()));
}
stops = stop === 'fault';
stop === 'inside' ? stopFor(said()) : space.fault(0);
