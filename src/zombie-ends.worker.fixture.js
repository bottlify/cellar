/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread on one end of a link and one of a channel (`zombie-ends.itest.js`):
 * it opens both with its identity and calls without a pause over each, its
 * tag and a count in every call, checking each answer is its own, until it is
 * terminated. Said gone while it runs, it is a zombie: what it counts says
 * whether every call after its fence was refused.
 *
 * Its words, `tag`'s row of four: calls refused as Fenced, calls that went
 * once it was fenced, other failures, answers that were not its own.
 */

import { workerData } from 'node:worker_threads';
import { openIdentities } from './identity.js';
import { openLink } from './link.js';
import { openClient } from './channel.js';

const { end, channel, table, count, tag, counts } = workerData;
const words = new Int32Array(counts);
const row = tag * 4;
const identity = openIdentities({ memory: table, at: 0, count }).join();
Atomics.store(words, 16 + tag, identity.id);
const link = openLink(end, {}, { identity });
const client = openClient(channel, { identity });

/** Calls out and not answered yet: a few at a time, so no bound of either end refuses one. */
let out = 0;
/** The calls made: what each carries, so a worker's requests count by one, not by turns. */
let sent = 0;
/** @param {unknown} e */
const failed = e=>{
    out--;
    Atomics.add(words, row + (/** @type {any} */ (e)?.name === 'Fenced' ? 0 : 2), 1);
};
for (let n = 1; ; n++)
{
    const fenced = identity.fenced();
    /** @param {number} answer @param {number} wanted */
    const answered = (answer, wanted)=>{
        out--;
        if (fenced)
        {
            Atomics.add(words, row + 1, 1);
        }
        if (answer !== wanted)
        {
            Atomics.add(words, row + 3, 1);
        }
    };
    // Fenced, every call is refused at once: it is made whatever is out.
    if (out < 8 || fenced)
    {
        const m = ++sent;
        out += 2;
        try
        {
            link.call('host', 'record', [tag, m]).then(answer=>answered(answer, m), failed);
        }
        catch (e){
            failed(e);
        }
        try
        {
            client.call([tag, m & 255, (m >>> 8) & 255]).then(answer=>answered(answer[0]
                | answer[1] << 8, m & 0xffff), failed);
        }
        catch (e){
            failed(e);
        }
    }
    try
    {
        link.pump();
    }
    catch (e){
        out++;
        failed(e);
    }
    if (n % 16 === 0)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
}
