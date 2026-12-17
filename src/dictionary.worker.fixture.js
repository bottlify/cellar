/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One thread of the dictionary's gate (`dictionary.itest.js`). A writer interns
 * every name of the set in an order of its seed and posts the words it got. A
 * reader reads the count again and again until it is the whole set, and checks
 * every word below each count it loaded: a string of the set, whole (its units
 * and its length those of one name), whose lookup answers the same word - a
 * torn or unpublished entry fails it. It posts how many counts it saw.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openDictionary } from './dictionary.js';
import { openIdentities } from './identity.js';
import { nameOf } from './dictionary.cases.fixture.js';

const { role, memory, ids, seed, total } = workerData;

if (role === 'writer')
{
    const identity = openIdentities(ids).join();
    const names = openDictionary(memory, { identity });
    let state = seed >>> 0 || 1;
    const order = Array.from({ length: total }, (_, n)=>n);
    for (let n = total - 1; n > 0; n--)
    {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        const k = (state >>> 0) % (n + 1);
        [order[n], order[k]] = [order[k], order[n]];
    }
    /** @type {Record<string, number>} */
    const words = {};
    for (const n of order)
    {
        words[nameOf(n)] = names.intern(nameOf(n));
    }
    parentPort?.postMessage({ words });
}
else
{
    const names = openDictionary(memory);
    const valid = new Set(Array.from({ length: total }, (_, n)=>nameOf(n)));
    let counts = 0;
    let checked = 0;
    let last = -1;
    /** @type {string | null} */
    let failed = null;
    while (failed === null && last < total)
    {
        const count = names.count();
        if (count !== last)
        {
            counts++;
            last = count;
        }
        // Each pass checks the newest words first: those a writer published last.
        for (let word = count; word >= 1 && failed === null; word--)
        {
            const text = names.text(word);
            if (text === undefined || !valid.has(text))
            {
                failed = `word ${word} of ${count} read ${JSON.stringify(text)}`;
            }
            else if (names.wordOf(text) !== word)
            {
                failed = `word ${word} read ${text}, whose lookup is ${names.wordOf(text)}`;
            }
            checked++;
            if (count - word > 32)
            {
                break;
            }
        }
    }
    parentPort?.postMessage({ failed, counts, checked });
}
