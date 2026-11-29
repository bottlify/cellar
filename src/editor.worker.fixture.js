/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An effect thread for `editor.test.js` and `bench-editor.mjs`: it is handed
 * a view of the frame it writes, a stripe of it, the seek epoch it was
 * queued under, and the shared table the current epoch is in. It writes the
 * stripe in place, or reports the work stale where a seek passed it by; it
 * writes nothing anywhere else. Its answer sums the stripe, for a check of
 * every byte. A gate, where one is sent, is held after the first round, so a
 * seek can pass while the work is running.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openTable } from './table.js';

const table = openTable(workerData.table);

parentPort?.on('message', message=>{
    if (message.close)
    {
        parentPort?.close();
        return;
    }
    const { frame, view, epoch, start, end, repeats = 1, gate } = message;
    let stale = table.get(0, 0) !== epoch;
    const fill = epoch & 255;
    const words = gate ? new Int32Array(gate) : null;
    for (let round = 0; round < repeats; round++)
    {
        // A seek between two rounds stops the rest: stale work writes nothing more.
        if (table.get(0, 0) !== epoch)
        {
            stale = true;
            break;
        }
        for (let at = start; at < end; at++)
        {
            view[at] = fill;
        }
        if (words && round === 0)
        {
            Atomics.store(words, 0, 1);
            Atomics.notify(words, 0);
            Atomics.wait(words, 1, 0, 5000);
        }
    }
    // A seek after the last round too: what is in the stripe is not current.
    stale = stale || table.get(0, 0) !== epoch;
    let sum = 0;
    for (let at = start; at < end; at++)
    {
        sum = (sum + view[at]) >>> 0;
    }
    parentPort?.postMessage({ frame, stale, shared: view.buffer instanceof SharedArrayBuffer,
        end: view[end - 1], sum });
});
