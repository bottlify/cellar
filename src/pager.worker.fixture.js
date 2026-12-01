/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread of a machine for `pager.itest.js`: its pages lie in the memory
 * every thread shares, and it puts them out or reads them back through a
 * remote keeper over a channel of its own, posting what it found.
 *
 * `out`: writes pages `from` to `from + count` and puts each out.
 * `in`: reads pages `from` to `from + count` back to their place, which the
 * keeper's thread put out before, and checks them byte for byte.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openClient } from './channel.js';
import { openKeeperClient } from './remote.js';

const { channel, pages, role, from, count, size } = workerData;
const port = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
const client = openKeeperClient(openClient(channel));
const ram = new Uint8Array(pages);

/** The bytes page `n` holds. @param {number} n */
const pageBytes = n=>Uint8Array.from({ length: size }, (_, i)=>(i * 7 + n * 13) & 255);

let done = 0;
let wrong = 0;
for (let n = from; n < from + count; n++)
{
    const at = n * size;
    if (role === 'out')
    {
        ram.set(pageBytes(n), at);
        done += client.evict(`page/${n}`, at, size) ? 1 : 0;
        // The memory is free once the page is out: used for something else.
        ram.fill(0xaa, at, at + size);
    }
    else
    {
        done += client.restore(`page/${n}`, at, size) ? 1 : 0;
        const want = pageBytes(n);
        wrong += ram.subarray(at, at + size).every((byte, i)=>byte === want[i]) ? 0 : 1;
    }
}
port.postMessage({ done, wrong });
