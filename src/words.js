/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Words both guest code (x86 translated to WebAssembly) and host threads in
 * JS touch, in the run's one shared memory: a block of words with ordering
 * between threads and a wait that serves meanwhile (`openWords`).
 *
 * The guest side is a contract, not code: the layout of each word and the
 * instruction sequence a guest uses for each operation, written down in
 * docs/words.md. What JS does here is the same sequence, so a word means one
 * thing whoever touches it. It rests on one set of operations - a load,
 * a store, and the read-modify-writes or, and, xchg and cmpxchg, every one
 * sequentially consistent (`Atomics`; `i32.atomic.*` in wasm) - and on one
 * wait, the bell's (`waitFor`): nothing here orders or waits another way.
 *
 * Why a guest's sequence needs the instruction it names. x86 is TSO: an
 * aligned `mov` load is an acquire, a `mov` store a release, and a locked
 * instruction (`xchg` with memory, `lock cmpxchg`, `lock or`, `lock and`,
 * `lock xadd`) is sequentially consistent. The one reordering TSO allows is a
 * store followed by a load of another word: the load may be satisfied while
 * the store still sits in the store buffer. Every wake here is that pattern -
 * a side stores what it publishes, then loads whether anyone sleeps - and the
 * sleeper does the mirror: counts itself, then loads what it waits for. With
 * both pairs sequentially consistent one of the two sees the other's store;
 * with a `mov` store the guest could miss the sleeper while the sleeper
 * misses its store, and the sleeper would sleep on. So a guest publishes with
 * a locked instruction wherever it then looks for a sleeper.
 *
 * What the translator must emit. WebAssembly's atomics are all sequentially
 * consistent, and its plain accesses carry no ordering at all between threads
 * (an engine may keep a plain load out of a loop, and an arm64 host reorders
 * plain accesses freely): so a guest load of one of these words is
 * `i32.atomic.load` (stronger than x86's acquire, which is allowed), a guest
 * store `i32.atomic.store`, and each locked instruction its
 * `i32.atomic.rmw.*`. Every word lies at a multiple of 4: a wasm atomic on any
 * other address traps.
 *
 * Words have no layout word: any value is one, and a block is opened over
 * memory its host laid out, never made here. They need a word after them,
 * the count of host waits asleep on any word of the block, which a guest
 * loads after it changes a word to know whether to call the host to wake.
 */

import { createSpin, deadlineOf, waitFor, waitForAsync, whole } from './bell.js';
import { isShared } from './memory64.js';

/**
 * The bytes a block of `count` words takes: the words, then the count of the
 * waits asleep on them.
 *
 * @param {{ count: number }} options
 */
export const wordsBytes = ({ count })=>4 * (whole('words', 'a count of words', count, 1,
    (1 << 28) - 1) + 1);

/**
 * A block of `count` words at byte `at` of `memory`, and the count of waits
 * asleep on them in the word after (`wordsBytes`): opened, never made - the
 * host laid the words out, and every thread opens the same place. `at` is a
 * multiple of 4. The options are a plain value a thread posts to another,
 * which opens the same words with them.
 *
 * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer, at: number, count: number }} place
 */
export function openWords(place){
    const { memory, at, count } = place ?? /** @type {any} */ ({});
    const buffer = memory instanceof WebAssembly.Memory ? memory.buffer : memory;
    if (!isShared(buffer))
    {
        throw new RangeError('words: the memory is not shared, and its words are for threads');
    }
    const bytes = wordsBytes({ count });
    whole('words', 'a place', at, 0, buffer.byteLength - bytes);
    if (at % 4 !== 0)
    {
        throw new RangeError(`words: a place of ${at}, not a multiple of 4`);
    }
    const view = new Int32Array(buffer, at, count + 1);
    const sleeps = count;
    /** The spin of this opening's waits: the thread that waits opens its own. */
    const spin = createSpin();
    /** @param {number} index */
    const checked = index=>{
        if (!(index >>> 0 < count && index === (index | 0)))
        {
            throw new RangeError(`words: word ${index} of ${count}`);
        }
        return index;
    };
    const words = {
        /** Where the words lie: the value they were opened with. */
        place: { memory, at, count },
        /** The words, and the count of waits after them: for a reader of many at once. */
        view,
        count,
        /** The byte of word `index` in the memory: a guest's address of it. @param {number} index */
        byteOf: (/** @type {number} */ index)=>at + 4 * checked(index),
        /** The byte of the count of waits asleep: a guest loads it to know whether to wake. */
        sleepsByte: at + 4 * count,
        /** @param {number} index */
        load: (/** @type {number} */ index)=>Atomics.load(view, checked(index)),
        /** @param {number} index @param {number} value */
        store: (/** @type {number} */ index, /** @type {number} */ value)=>{
            Atomics.store(view, checked(index), value);
        },
        /** The word before. @param {number} index @param {number} bits */
        or: (/** @type {number} */ index, /** @type {number} */ bits)=>Atomics.or(view,
            checked(index), bits),
        /** The word before. @param {number} index @param {number} bits */
        and: (/** @type {number} */ index, /** @type {number} */ bits)=>Atomics.and(view,
            checked(index), bits),
        /** The word before. @param {number} index @param {number} value */
        xchg: (/** @type {number} */ index, /** @type {number} */ value)=>Atomics.exchange(view,
            checked(index), value),
        /**
         * The word before: `value` stored where it was `expected`.
         *
         * @param {number} index @param {number} expected @param {number} value
         */
        cmpxchg: (/** @type {number} */ index, /** @type {number} */ expected,
            /** @type {number} */ value)=>Atomics.compareExchange(view, checked(index), expected,
            value),
        /**
         * Blocks until word `index` is no longer `seen`, or `timeoutMs` passes,
         * serving the thread's hook (`whileWaiting`) while it sleeps, as every
         * wait of Cellar does. Throws `CannotWait` where the thread may not
         * block. Whoever moves the word wakes it: a host by `wake`, a guest by
         * calling the host where the count of waits says one sleeps.
         *
         * @param {number} index @param {number} seen @param {number} [timeoutMs]
         * @returns {import('./bell.js').WaitEnd}
         */
        wait: (/** @type {number} */ index, /** @type {number} */ seen,
            /** @type {number | undefined} */ timeoutMs)=>waitFor(view, checked(index), seen,
            sleeps, deadlineOf(timeoutMs), spin),
        /**
         * The same on the event loop.
         *
         * @param {number} index @param {number} seen @param {number} [timeoutMs]
         * @returns {Promise<import('./bell.js').WaitEnd>}
         */
        waitAsync: (/** @type {number} */ index, /** @type {number} */ seen,
            /** @type {number | undefined} */ timeoutMs)=>waitForAsync(view, checked(index), seen,
            sleeps, deadlineOf(timeoutMs)),
        /**
         * Wakes the waits on word `index`, which its caller has just changed, where
         * the count says one sleeps: the host's half of a guest's wake, and what a
         * host calls after its own store. Whether it notified.
         *
         * @param {number} index
         */
        wake(index){
            checked(index);
            if (Atomics.load(view, sleeps) === 0)
            {
                return false;
            }
            Atomics.notify(view, index);
            return true;
        },
    };
    return words;
}

/** @typedef {ReturnType<typeof openWords>} Words */
