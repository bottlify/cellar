/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Words both guest code (x86 translated to WebAssembly) and host threads in
 * JS touch, in the run's one shared memory: a block of words with ordering
 * between threads and a wait that serves meanwhile (`openWords`), and a lock
 * word over them (`words.lock`).
 *
 * The guest side is a contract, not code: the layout of each word and the
 * instruction sequence a guest uses for each operation, written down in
 * docs/words.md. What JS does here is the same sequence, so a word means one
 * thing whoever touches it. Both rest on one set of operations - a load,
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

/** The lock word's states: free, held, held with a thread asleep or going to sleep on it. */
export const LOCK_FREE = 0;
export const LOCK_HELD = 1;
export const LOCK_SLEEPERS = 2;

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
        /**
         * The lock of word `index` (`LOCK_FREE`, `LOCK_HELD`, `LOCK_SLEEPERS`).
         *
         * @param {number} index
         */
        lock: (/** @type {number} */ index)=>openLock(view, checked(index), sleeps, at),
    };
    return words;
}

/** @typedef {ReturnType<typeof openWords>} Words */

/**
 * A lock in one word, three states, as a futex lock: free (0), held (1),
 * held with sleepers (2). A guest takes it with `xchg 1` and is done where it
 * was free - one instruction, no host call - and releases it with `xchg 0`,
 * calling the host to wake one (`wakeOne`) only where it was 2. Where the
 * take found it held the guest calls `contended`, which ends with the lock
 * the guest's.
 *
 * Why a guest's `xchg 1` over a 2 loses no sleeper: the thread that did it
 * found the lock held, so it goes to `contended`, whose first act is
 * `xchg 2`. Between the two a release can find 1 and wake nobody; then that
 * `xchg 2` finds the lock free and takes it in state 2, so its own release
 * wakes. Every thread that sleeps sleeps on 2, and every thread that left a 2
 * as 1 puts the 2 back before it sleeps or holds the lock in state 2: a
 * release that finds 2 is always to come while one sleeps.
 *
 * @param {Int32Array} view @param {number} index @param {number} sleeps
 * @param {number} at  the block's byte
 */
function openLock(view, index, sleeps, at){
    /**
     * `xchg 2` until it finds the lock free, asleep on 2 between. It sleeps at
     * once, with no spin first: two threads taking and giving the lock as fast
     * as they could took 3 to 4 times as long a take while the waiter spun
     * (the speed gate's `words lock contended`), the lock's line going back and
     * forth at each give, where a waiter asleep lets the holder go on.
     *
     * @param {number} deadline
     */
    const contended = deadline=>{
        while (Atomics.exchange(view, index, LOCK_SLEEPERS) !== LOCK_FREE)
        {
            if (waitFor(view, index, LOCK_SLEEPERS, sleeps, deadline, 0) === 'timed-out'
                && Atomics.exchange(view, index, LOCK_SLEEPERS) !== LOCK_FREE)
            {
                // Left in state 2 with no sleeper of this thread's: its next
                // release wakes nobody, at the cost of one notify.
                return false;
            }
        }
        return true;
    };
    const lock = {
        index,
        /** The lock word's byte in the memory: a guest's address of it. */
        byte: at + 4 * index,
        /** Its state now (`LOCK_FREE`, `LOCK_HELD`, `LOCK_SLEEPERS`): for diagnostics. */
        state: ()=>Atomics.load(view, index),
        /** Taken where it is free now, by a compare-exchange from free. */
        tryTake: ()=>Atomics.compareExchange(view, index, LOCK_FREE, LOCK_HELD) === LOCK_FREE,
        /**
         * Takes it, waiting up to `timeoutMs` (for ever by default) and serving
         * the thread's hook meanwhile: whether it was taken. A compare-exchange
         * where it is free, `contended` where not. `CannotWait` where it is held
         * and the thread may not block.
         *
         * @param {number} [timeoutMs]
         */
        take: (/** @type {number | undefined} */ timeoutMs)=>Atomics.compareExchange(view, index,
            LOCK_FREE, LOCK_HELD) === LOCK_FREE || contended(deadlineOf(timeoutMs)),
        /**
         * The same on the event loop.
         *
         * @param {number} [timeoutMs] @returns {Promise<boolean>}
         */
        async takeAsync(timeoutMs){
            if (lock.tryTake())
            {
                return true;
            }
            const deadline = deadlineOf(timeoutMs);
            while (Atomics.exchange(view, index, LOCK_SLEEPERS) !== LOCK_FREE)
            {
                if (await waitForAsync(view, index, LOCK_SLEEPERS, sleeps, deadline)
                    === 'timed-out' && Atomics.exchange(view, index, LOCK_SLEEPERS) !== LOCK_FREE)
                {
                    return false;
                }
            }
            return true;
        },
        /**
         * The host's half of a guest's take that found the lock held (the guest
         * calls it from its trap): it takes the lock for the guest's thread, in
         * state 2, waiting up to `timeoutMs` - whether it did.
         *
         * @param {number} [timeoutMs]
         */
        contended: (/** @type {number | undefined} */ timeoutMs)=>contended(deadlineOf(timeoutMs)),
        /**
         * Gives it back, `xchg 0` as a guest does, and wakes one sleeper where the
         * word was 2. Throws where it was free: a release of a lock nobody held is
         * a caller's error, and changes nothing.
         */
        release(){
            const was = Atomics.exchange(view, index, LOCK_FREE);
            if (was === LOCK_SLEEPERS)
            {
                Atomics.notify(view, index, 1);
            }
            else if (was !== LOCK_HELD)
            {
                Atomics.store(view, index, was);
                throw new Error(`words: a release of the lock of word ${index}, which was`
                    + ` ${was === LOCK_FREE ? 'free' : `not a lock (${was})`}`);
            }
        },
        /** The host's half of a guest's release that found the lock 2: one sleeper woken. */
        wakeOne: ()=>{
            Atomics.notify(view, index, 1);
        },
    };
    return lock;
}

/** @typedef {ReturnType<typeof openLock>} WordLock */
