/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One thread of the words' gate (`words.itest.js`): a thread racing the
 * words' read-modify-writes - in wasm (the guest's sequences,
 * `words-guest.fixture.js`) or in JS, by `guest`.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openWords } from './words.js';
import { guestOf } from './words-guest.fixture.js';

const { role } = workerData;

/**
 * The threads of one gate begin together where they are given a meeting word,
 * each once it is set up (its guest compiled): started one by one, a fast role
 * could be done before the next one began.
 */
const meet = ()=>{
    if (workerData.meet)
    {
        const words = new Int32Array(workerData.meet);
        Atomics.add(words, 0, 1);
        while (Atomics.load(words, 0) < words[1])
        {
            // Meeting the others, as they start.
        }
    }
};

/** The roles, by name: each answers what its gate checks. */
const roles = {
    /**
     * Each thread its own bit of word 0, set by `or` and cleared by `and`, the
     * word each answers checked against what this thread alone made of its bit;
     * and word 1 counted up by compare-exchange loops, word 2 by `xchg` tickets.
     */
    bits(){
        const { words: place, rounds, guest, bit } = workerData;
        const words = openWords(place);
        const ops = guest ? (()=>{
            const g = guestOf(place.memory);
            return { or: (/** @type {number} */ i, /** @type {number} */ v)=>g.or(words.byteOf(i),
                v),
            and: (/** @type {number} */ i, /** @type {number} */ v)=>g.and(words.byteOf(i), v),
            load: (/** @type {number} */ i)=>g.load(words.byteOf(i)),
            cmpxchg: (/** @type {number} */ i, /** @type {number} */ e,
                /** @type {number} */ v)=>g.cmpxchg(words.byteOf(i), e, v),
            xchg: (/** @type {number} */ i, /** @type {number} */ v)=>g.xchg(words.byteOf(i), v) };
        })() : words;
        const mine = 1 << bit;
        meet();
        let wrong = 0;
        let tickets = 0;
        // The count alone first, every thread at it at once: a compare-exchange
        // that is not one loses counts only where two meet on the word.
        for (let i = 0; i < rounds; i++)
        {
            for (let seen = ops.load(1); ;)
            {
                const was = ops.cmpxchg(1, seen, seen + 1);
                if (was === seen)
                {
                    break;
                }
                seen = was;
            }
        }
        for (let i = 0; i < rounds; i++)
        {
            wrong += (ops.or(0, mine) & mine) === 0 ? 0 : 1;
            wrong += (ops.and(0, ~mine) & mine) !== 0 ? 0 : 1;
            // A ticket: this thread's number swapped in. Each value stored is what
            // the next swap answers, so the answers less the values stored sum to
            // minus the last value.
            tickets += ops.xchg(2, bit + 1) - (bit + 1);
        }
        return { wrong, tickets };
    },
};

parentPort?.postMessage(roles[/** @type {keyof typeof roles} */ (role)]());
