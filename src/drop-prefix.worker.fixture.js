/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A reading thread of the drop-by-prefix race (`drop-prefix.itest.js`):
 * reads names of the round being written and of the one before, in place,
 * twice, while the keeper's thread drops the prefix and puts the next round
 * under it. A body's bytes follow from its name; one that does not, or that
 * changes between the passes, is room given to another body while this
 * thread was inside. A name of a round dropped before the read began must
 * not be found.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { createReader } from './reader.js';
import { bodyFor } from './drop-prefix.fixture.js';

const { shared, words, names, seed } = workerData;
/** @type {Int32Array} */
const control = new Int32Array(words);
/** The words the keeper's thread and this one share. */
const ROUND = 0;
const DROPPED = 1;
const STOP = 2;
const READS = 3;

/** No body goes cold and no write is made here: the keeper is asked nothing else. */
const refuse = ()=>{
    throw new Error('drop-prefix race: the reader asks the keeper nothing but raiseLater');
};
/** A body met while the keeper held it to drop it is asked back for later: counted only. */
let raisedLater = 0;
const reader = createReader({ shared, keeper: { ownThread: false, reserve: refuse, raise: refuse,
    raiseLater: ()=>{
        raisedLater++;
    },
    drop: refuse } });

let state = seed >>> 0 || 1;
const next = ()=>{
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
};

const counts = { hits: 0, misses: 0, foundDropped: 0, torn: 0 };
/** @type {string[]} */
const failures = [];
while (Atomics.load(control, STOP) === 0)
{
    const round = Atomics.load(control, ROUND) - (next() & 1);
    if (round < 0)
    {
        continue;
    }
    const name = `p/${round}/${next() % names}`;
    // Loaded before the read: a round dropped by then is found by nobody.
    const dropped = Atomics.load(control, DROPPED);
    const expected = bodyFor(name);
    const read = reader.with(name, body=>{
        let first = body.length === expected.length;
        for (let i = 0; first && i < body.length; i++)
        {
            first = body[i] === expected[i];
        }
        // Inside a while longer, then the second pass.
        for (let spin = 0; spin < 200; spin++)
        {
            Atomics.load(control, STOP);
        }
        let second = body.length === expected.length;
        for (let i = 0; second && i < body.length; i++)
        {
            second = body[i] === expected[i];
        }
        return first && second;
    });
    Atomics.add(control, READS, 1);
    if (read === undefined)
    {
        counts.misses++;
        continue;
    }
    counts.hits++;
    if (round < dropped)
    {
        counts.foundDropped++;
        if (failures.length < 8)
        {
            failures.push(`${name} found after its round was dropped (${dropped})`);
        }
    }
    if (!read)
    {
        counts.torn++;
        if (failures.length < 8)
        {
            failures.push(`${name}: bytes not its own while read`);
        }
    }
}
parentPort?.postMessage({ counts, failures, raisedLater, reader: reader.figures() });
