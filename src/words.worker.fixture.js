/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One thread of the words' gates (`words.itest.js`): a writer or the reader
 * of a ring of many writers, a taker of the lock, or a thread racing the
 * words' read-modify-writes - each in wasm (the guest's sequence,
 * `words-guest.fixture.js`) or in JS, by `guest`.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openWords } from './words.js';
import { guestOf, reading, writing } from './words-guest.fixture.js';

const { role } = workerData;
const never = ()=>false;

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
    writer: ()=>writing(workerData, never, workerData.count, meet),
    reader: ()=>reading(workerData.ring, workerData, never, meet),
    /**
     * `rounds` times the lock taken, a plain increment of the counter word, the
     * lock given back; the host calls the guest made counted.
     */
    lock(){
        const { words: place, rounds, guest } = workerData;
        const words = openWords(place);
        const lock = words.lock(0);
        const calls = { contended: 0, wakeOne: 0 };
        if (guest)
        {
            const g = guestOf(place.memory, {
                contended: ()=>{
                    calls.contended++;
                    lock.contended();
                },
                wakeOne: ()=>{
                    calls.wakeOne++;
                    lock.wakeOne();
                },
            });
            meet();
            g.section(lock.byte, words.byteOf(1), rounds);
        }
        else
        {
            const counter = words.view;
            meet();
            for (let i = 0; i < rounds; i++)
            {
                lock.take();
                counter[1]++;
                // Held a moment, as a host's section is: the guests meet it held and
                // sleep on it, rather than one thread running alone while the
                // others sleep.
                for (let k = 0; k < 64; k++)
                {
                    Atomics.load(counter, 0);
                }
                lock.release();
            }
        }
        return calls;
    },
    /**
     * The lock taken and held until word 1 of `signal` is set, then given back
     * and word 0 set: a release placed where its gate wants it.
     */
    hold(){
        const lock = openWords(workerData.words).lock(0);
        const signal = new Int32Array(workerData.signal);
        lock.take();
        Atomics.store(signal, 0, 1);
        Atomics.notify(signal, 0);
        Atomics.wait(signal, 1, 0);
        lock.release();
        Atomics.store(signal, 0, 2);
        Atomics.notify(signal, 0);
        return null;
    },
    /**
     * Each thread its own bit of word 0, set by `or` and cleared by `and`, the
     * word each answers checked against what this thread alone made of its bit;
     * and word 1 counted up by compare-exchange loops, word 2 by `xchg` tickets,
     * word 3 by `add`, the answers summed.
     */
    bits(){
        const { words: place, rounds, guest, bit } = workerData;
        const words = openWords(place);
        const ops = guest ? (()=>{
            const g = guestOf(place.memory, {});
            return { or: (/** @type {number} */ i, /** @type {number} */ v)=>g.or(words.byteOf(i),
                v),
            and: (/** @type {number} */ i, /** @type {number} */ v)=>g.and(words.byteOf(i), v),
            load: (/** @type {number} */ i)=>g.load(words.byteOf(i)),
            cmpxchg: (/** @type {number} */ i, /** @type {number} */ e,
                /** @type {number} */ v)=>g.cmpxchg(words.byteOf(i), e, v),
            xchg: (/** @type {number} */ i, /** @type {number} */ v)=>g.xchg(words.byteOf(i), v),
            add: (/** @type {number} */ i, /** @type {number} */ v)=>g.add(words.byteOf(i), v) };
        })() : words;
        const mine = 1 << bit;
        meet();
        let wrong = 0;
        let tickets = 0;
        let added = 0;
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
            added += ops.add(3, 1);
        }
        return { wrong, tickets, added };
    },
};

parentPort?.postMessage(roles[/** @type {keyof typeof roles} */ (role)]());
