/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Words both guest code (x86 translated to WebAssembly) and host threads in
 * JS touch, in the run's one shared memory: a block of words with ordering
 * between threads and a wait that serves meanwhile (`openWords`), a lock word
 * over them (`words.lock`), and a ring many writers reserve records in,
 * guest and host alike, its one reader on the host (`openWritersRing`).
 *
 * The guest side is a contract, not code: the layout of each word and the
 * instruction sequence a guest uses for each operation, written down in
 * docs/words.md. What JS does here is the same sequence, so a word means one
 * thing whoever touches it. The three rest on one set of operations - a load,
 * a store, and the read-modify-writes add, or, and, xchg and cmpxchg, every one
 * sequentially consistent (`Atomics`; `i32.atomic.*` in wasm) - and on one
 * wait, the bell's (`waitFor`, `waitUntil`): nothing here orders, waits or
 * wraps another way.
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
 * `i32.atomic.rmw.*`. A record's body is the exception: plain stores, ordered
 * before its length by the length's atomic publish, and read by plain loads
 * after the reader's atomic load of the length - the happens-before of a
 * sequentially consistent write read by an atomic read, which the JS and wasm
 * memory model gives. Every word lies at a multiple of 4: a wasm atomic on any
 * other address traps.
 *
 * Words have no layout word: any value is one, and a block is opened over
 * memory its host laid out, never made here. They need a word after them,
 * the count of host waits asleep on any word of the block, which a guest
 * loads after it changes a word to know whether to call the host to wake.
 */

import { createSpin, deadlineOf, ring, waitFor, waitForAsync, waitUntil, waitUntilAsync,
    whole } from './bell.js';
import { alignUp, bytesOf } from './bytes.js';
import { isShared } from './memory64.js';
import { CLOSED_WORD, LAYOUT_WORD, READ_WORD, WRAP, WRITERS_LAYOUT, closedOf,
    WRITERS_LAYOUT_8, WRITTEN_WORD, openSides } from './ring.js';

/**
 * The lock word's states: free, held, held with a thread asleep or going to
 * sleep on it. The lock reads its own names of them: an exported constant
 * read in its own module is a load from the export's cell where a constant
 * of the module's own is folded in - a take and give free of contention cost
 * 20.5 ns read through the exports and 19.5 through its own (one thread,
 * Node 24), the lock written by hand 19.
 */
const FREE = 0;
const HELD = 1;
const SLEEPERS = 2;
export const LOCK_FREE = FREE;
export const LOCK_HELD = HELD;
export const LOCK_SLEEPERS = SLEEPERS;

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
        /**
         * The word before, `delta` added to it, wrapping at 32 bits: a guest's
         * `lock xadd`, a count many threads move.
         *
         * @param {number} index @param {number} delta
         */
        add: (/** @type {number} */ index, /** @type {number} */ delta)=>Atomics.add(view,
            checked(index), delta),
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
         * serving the thread's servers (`serveWhileWaiting`) while it sleeps, as every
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
     * One move of a take that found the lock held, the one decision of the
     * blocking take and the one on the event loop: `xchg 2`, and taken where
     * it found the lock free. Called first with no wait, then after each wait
     * with how it ended: where that wait timed out this exchange is the last,
     * and what it found is the answer - a release between the wait's end and
     * the exchange is taken, never left held by a take that answers false.
     * Null: not taken, and the take waits on 2 again.
     *
     * @param {import('./bell.js').WaitEnd} [end]
     */
    const move = end=>{
        const taken = Atomics.exchange(view, index, SLEEPERS) === FREE;
        // Not taken with time left: wait. Not taken and out of time: left in
        // state 2 with no sleeper of this thread's, so its next release wakes
        // nobody, at the cost of one notify.
        return taken || end === 'timed-out' ? taken : null;
    };
    /**
     * `move` until it answers, asleep on 2 between. It sleeps at once, with no
     * spin first, counted nowhere and with no look of its own (`waitFor`'s
     * -1): the state 2 says a thread sleeps, and the sleep compares the word
     * itself. Two threads taking and giving the lock as fast as they could took
     * 3 to 4 times as long a take while the waiter spun, the lock's line going
     * back and forth at each give where a waiter asleep lets the holder go on;
     * and about twice as long while it counted itself and looked (an
     * alternated A/B against the lock written by hand: medians of 15 runs, 282
     * ns counted, 158 by hand).
     *
     * @param {number} deadline @returns {boolean}
     */
    const contended = deadline=>{
        let taken = move();
        while (taken === null)
        {
            taken = move(waitFor(view, index, SLEEPERS, -1, deadline, 0));
        }
        return taken;
    };
    const lock = {
        index,
        /** The lock word's byte in the memory: a guest's address of it. */
        byte: at + 4 * index,
        /** Its state now (`FREE`, `HELD`, `SLEEPERS`): for diagnostics. */
        state: ()=>Atomics.load(view, index),
        /** Taken where it is free now, by a compare-exchange from free. */
        tryTake: ()=>Atomics.compareExchange(view, index, FREE, HELD) === FREE,
        /**
         * Takes it, waiting up to `timeoutMs` (for ever by default) and serving
         * the thread's hook meanwhile: whether it was taken. A compare-exchange
         * where it is free, `contended` where not. `CannotWait` where it is held
         * and the thread may not block.
         *
         * @param {number} [timeoutMs]
         */
        take: (/** @type {number | undefined} */ timeoutMs)=>Atomics.compareExchange(view, index,
            FREE, HELD) === FREE || contended(deadlineOf(timeoutMs)),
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
            // Counted in the block's count of waits: a wait on the event loop
            // has no uncounted form (`waitForAsync`).
            const deadline = deadlineOf(timeoutMs);
            let taken = move();
            while (taken === null)
            {
                taken = move(await waitForAsync(view, index, SLEEPERS, sleeps, deadline));
            }
            return taken;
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
            // Held, the common case, is one compare.
            const was = Atomics.exchange(view, index, FREE);
            if (was !== HELD)
            {
                if (was !== SLEEPERS)
                {
                    notReleased(view, index, was);
                }
                Atomics.notify(view, index, 1);
            }
        },
        /** The host's half of a guest's release that found the lock 2: one sleeper woken. */
        wakeOne: ()=>{
            Atomics.notify(view, index, 1);
        },
    };
    return lock;
}

/**
 * A release of a lock that was not held: the word put back as it was, and the
 * caller's error thrown. Apart, so that its message is made only where it throws.
 *
 * @param {Int32Array} view @param {number} index @param {number} was @returns {never}
 */
function notReleased(view, index, was){
    Atomics.store(view, index, was);
    throw new Error(`words: a release of the lock of word ${index}, which was`
        + ` ${was === FREE ? 'free' : `not a lock (${was})`}`);
}

/** @typedef {ReturnType<typeof openLock>} WordLock */

/**
 * A length word's flag: the record was given up after its reservation, and its
 * room is skipped (`abandon`). Above any length a record holds (`LENGTH_BITS`).
 */
const ABANDONED = 0x40000000;
const LENGTH_BITS = 0x3fffffff;

/**
 * Where a ring of many writers lies, for a guest: bytes of the memory, so a
 * translator is handed numbers, not views.
 *
 * @typedef {Object} WritersLayout
 * @property {number} read  the reader's count of bytes ever read (it frees room by it)
 * @property {number} reserved  the writers' count of bytes ever reserved (the cursor)
 * @property {number} closed  not zero once either side closed the ring
 * @property {number} bellSleeps  the count of the reader's waits asleep on its doorbell
 * @property {number} data  the first byte of the records
 * @property {number} capacity  bytes of records, a power of two
 * @property {number} align  where records lie, 4 or 8: a record's head is as long
 * @property {number} maxRecord  the longest record's length
 */

/**
 * A ring of records any number of writers reserve in - guest code by the
 * sequence of docs/words.md, JS by `reserve` and `commit` - and one reader
 * reads in reservation order, on the memory of `createRingMemory({ mode:
 * 'writers' })`. Nothing written is lost: a writer with no room waits for the
 * reader, it never writes over.
 *
 * A writer reserves by a compare-exchange on the count of bytes reserved,
 * after checking room against the count read; a record that would run past the
 * end is put at the start, the tail before it marked `WRAP` (the ring's own
 * wrap) by the same writer. It writes its body, then publishes the record's
 * length word with a sequentially consistent store, then loads the count of
 * the reader's waits and rings its doorbell where one sleeps. Until then the
 * length word is 0, and the reader stops there: it never passes a record not
 * ready, and a record reserved later waits behind it. The reader zeroes every
 * byte it consumed before it frees them, so the room a writer reserves holds
 * zeros, and a length word of a later lap reads 0 until its writer publishes.
 * A record's length is at least 1: its length word 0 means not ready.
 *
 * A writer stopped between its reservation and its publish holds the reader at
 * its record for good - nothing names the record's extent before its length -
 * so a guest thread that may be stopped there is one whose process ends with
 * it; the reader says it (`stalled`).
 *
 * @param {import('./ring.js').RingMemory} memory
 * @param {import('./ring.js').RingOpening} [opening]  the side this opening is, with its
 *     thread's identity: the reader's end held by it, a writer's waits for room ending once
 *     the reader's identity was said gone (a writer holds no end: they are many)
 */
export function openWritersRing(memory, opening){
    const sides = openSides(memory, WRITERS_LAYOUT, WRITERS_LAYOUT_8, opening, true);
    const { control, bytes, capacity, mask, load, freed } = sides;
    const data = new Int32Array(bytes.buffer, bytes.byteOffset, capacity >>> 2);
    const align = control[LAYOUT_WORD] === WRITERS_LAYOUT_8 ? 8 : 4;
    /** @param {number} n */
    const aligned = n=>alignUp(n, align);
    const maxRecord = capacity / 2 - align;
    const bellWords = new Int32Array(memory.bell.buffer);
    const bell = memory.bell.index;
    const bellSleeps = bell + 1;

    /**
     * This opening's reservation: its length word's offset, or -1; its length;
     * and the count of bytes reserved at its head, its place in reservation order.
     */
    let reservedAt = -1;
    let reservedLength = 0;
    let reservedCount = 0;
    /**
     * Room for a record of `length` bytes reserved now: its length word's
     * offset, or -1 where there is none now. The guest's sequence, in JS.
     *
     * @param {number} length
     */
    const reserveRoom = length=>{
        const need = align + aligned(length);
        for (;;)
        {
            // The count read first: read before the count reserved, it is never past it.
            const read = load(READ_WORD);
            const reserved = load(WRITTEN_WORD);
            const tail = capacity - (reserved & mask);
            const skip = tail < need ? tail : 0;
            if (((reserved - read) >>> 0) + skip + need > capacity)
            {
                return -1;
            }
            if (Atomics.compareExchange(control, WRITTEN_WORD, reserved | 0,
                (reserved + skip + need) | 0) === (reserved | 0))
            {
                if (skip > 0)
                {
                    Atomics.store(data, (reserved & mask) >>> 2, WRAP);
                }
                reservedCount = (reserved + skip) >>> 0;
                return (reserved + skip) & mask;
            }
        }
    };
    /** The length word at `at` published as `head`, and the reader rung where it sleeps. @param {number} at @param {number} head */
    const publish = (at, head)=>{
        Atomics.store(data, at >>> 2, head);
        if (Atomics.load(bellWords, bellSleeps) !== 0)
        {
            ring(bellWords, bell, bellSleeps);
        }
    };
    /** Room for `length` now, reserving nothing: 0, or -1. @param {number} length */
    const fits = length=>{
        const read = load(READ_WORD);
        const reserved = load(WRITTEN_WORD);
        const tail = capacity - (reserved & mask);
        const need = align + aligned(length);
        return ((reserved - read) >>> 0) + (tail < need ? tail : 0) + need > capacity ? -1 : 0;
    };
    /** @param {number} length */
    const checkLength = length=>{
        whole('ring', 'a record of bytes', length, 1);
        if (length > maxRecord)
        {
            throw new RangeError(`ring: a record of ${length} bytes is longer than ${maxRecord}`);
        }
    };
    /** The length word at the read count, or 0. */
    const headNow = ()=>Atomics.load(data, (load(READ_WORD) & mask) >>> 2);
    /** A record ready to read, or the ring closed: what the reader's wait waits for. */
    const ready = ()=>headNow() !== 0 || Atomics.load(control, CLOSED_WORD) !== 0;
    /** The reader is inside `drainAt`'s `take`. */
    let draining = false;

    /**
     * The end of every write: `taken` copied into the room reserved at `at`
     * and published, or false where nothing was reserved (-1). The bytes are
     * read here, after any wait for room - no copy is made first - so a record
     * detached or a value that throws meanwhile throws from the copy: the room
     * is given up (`abandon`) before the error goes on, or the reader would
     * wait at it, and at every record after it, for ever.
     *
     * @param {Uint8Array | ArrayLike<number>} taken @param {number} at @returns {boolean}
     */
    const put = (taken, at)=>{
        if (at < 0)
        {
            return false;
        }
        try
        {
            bytes.set(taken, at);
        }
        catch (e){
            self.abandon();
            throw e;
        }
        self.commit();
        return true;
    };
    const self = {
        memory,
        /** @type {WritersLayout} where it lies, for a guest */
        layout: Object.freeze({
            read: control.byteOffset + 4 * READ_WORD,
            reserved: control.byteOffset + 4 * WRITTEN_WORD,
            closed: control.byteOffset + 4 * CLOSED_WORD,
            bellSleeps: 4 * bellSleeps,
            data: bytes.byteOffset,
            capacity, align, maxRecord }),
        /** The records' bytes: a reservation's offsets are into them. */
        bytes,
        maxRecord,

        /**
         * A writer's: room for one record of `length` bytes (at least 1) at
         * `bytes[at]`, the offset it returns, or -1 and nothing reserved where
         * there is no room now; `RingClosed` once the ring is closed. The record
         * is published by `commit`, or its room given up by `abandon`: until one
         * of them the reader waits at it, and at every record reserved after it.
         * One reservation an opening at a time.
         *
         * @param {number} length @returns {number}
         */
        reserve(length){
            if (Atomics.load(control, CLOSED_WORD) !== 0)
            {
                throw closedOf(control);
            }
            if (reservedAt >= 0)
            {
                throw new Error('ring: reserved again before the last reservation was committed');
            }
            checkLength(length);
            const at = reserveRoom(length);
            if (at < 0)
            {
                return -1;
            }
            reservedAt = at;
            reservedLength = length;
            return at + align;
        },
        /**
         * A writer's: the count of bytes reserved at the head of the record `reserve`
         * gave last - its place in the order the reader reads in, as the reader's
         * count of bytes read is at it (`readCount`).
         */
        reservedCount: ()=>reservedCount,
        /** A writer's: the record `reserve` gave published, whole, and the reader rung. */
        commit(){
            if (reservedAt < 0)
            {
                throw new Error('ring: commit with nothing reserved');
            }
            const at = reservedAt;
            reservedAt = -1;
            publish(at, reservedLength);
        },
        /**
         * A writer's: the room `reserve` gave published as given up - the reader
         * skips it. Its room cannot go back: writers after it reserved past it.
         */
        abandon(){
            if (reservedAt >= 0)
            {
                const at = reservedAt;
                reservedAt = -1;
                publish(at, reservedLength | ABANDONED);
            }
        },
        /**
         * A writer's: one record, a copy of `record`, put in: false and nothing
         * written where there is no room now.
         *
         * @param {ArrayLike<number>} record @returns {boolean}
         */
        write(record){
            const taken = bytesOf(record, 'ring');
            return put(taken, self.reserve(taken.length));
        },
        /**
         * A writer's, where it may block: `write`, waiting up to `timeoutMs` for
         * the reader to make room, serving the thread's hook meanwhile. Whether
         * it was written. The record's bytes are read as they are copied in,
         * after the wait: they are the caller's to keep until the call returns.
         *
         * @param {ArrayLike<number>} record @param {number} [timeoutMs] @returns {boolean}
         */
        writeWaiting(record, timeoutMs){
            const taken = bytesOf(record, 'ring');
            return put(taken, sides.waiting(self.reserve, taken.length, deadlineOf(timeoutMs)));
        },
        /**
         * `writeWaiting` on the event loop: the record's bytes kept until it settles.
         *
         * @param {ArrayLike<number>} record @param {number} [timeoutMs]
         * @returns {Promise<boolean>}
         */
        async writeWaitingAsync(record, timeoutMs){
            const taken = bytesOf(record, 'ring');
            return put(taken, await sides.waitingAsync(self.reserve, taken.length,
                deadlineOf(timeoutMs)));
        },
        /**
         * The host's half of a guest's reservation that found no room (the guest
         * calls it from its trap, then tries again): blocks until there is room
         * for a record of `length` bytes, or `timeoutMs` passes - whether there
         * is - serving the thread's hook meanwhile. Reserves nothing. `RingClosed`
         * once the ring is closed.
         *
         * @param {number} length @param {number} [timeoutMs] @returns {boolean}
         */
        waitRoom(length, timeoutMs){
            checkLength(length);
            if (Atomics.load(control, CLOSED_WORD) !== 0)
            {
                throw closedOf(control);
            }
            return sides.waiting(fits, length, deadlineOf(timeoutMs)) >= 0;
        },
        /** The host's half of a guest's publish that found the reader asleep: its doorbell rung. */
        wakeReader: ()=>{
            ring(bellWords, bell, bellSleeps);
        },

        /**
         * The reader's: the records ready, in reservation order, each handed to
         * `take` as the ring's bytes, its offset and its length - valid until
         * `take` returns - `most` records at the most, those given up counted.
         * It stops at the first record reserved and not yet published. Each
         * record's bytes are zeroed and freed as `take` returns. How many it
         * handed on.
         *
         * @param {(ring: Uint8Array, at: number, length: number) => void} take
         * @param {number} [most]
         */
        drainAt(take, most = Infinity){
            if (draining)
            {
                throw new Error('ring: drained from inside its own take');
            }
            draining = true;
            let count = 0;
            try
            {
                for (let seen = 0; seen < most; seen++)
                {
                    let read = load(READ_WORD);
                    let at = read & mask;
                    let head = Atomics.load(data, at >>> 2);
                    if (head === (WRAP | 0))
                    {
                        data[at >>> 2] = 0;
                        read = (read + capacity - at) >>> 0;
                        freed(read);
                        at = 0;
                        head = Atomics.load(data, 0);
                    }
                    if (head === 0)
                    {
                        break;
                    }
                    const length = head & LENGTH_BITS;
                    const end = at + align + aligned(length);
                    if ((head & ABANDONED) === 0)
                    {
                        count++;
                        take(bytes, at + align, length);
                    }
                    bytes.fill(0, at, end);
                    freed(read + end - at);
                }
            }
            finally
            {
                draining = false;
            }
            return count;
        },
        /**
         * `drainAt` with each record handed as a view, valid until `take` returns.
         *
         * @param {(record: Uint8Array) => void} take @param {number} [most]
         */
        drain: (/** @type {(record: Uint8Array) => void} */ take, most = Infinity)=>self.drainAt(
            (all, at, length)=>take(all.subarray(at, at + length)), most),
        /**
         * The reader's, where it may block: waits until a record is ready or the
         * ring is closed, up to `timeoutMs` - whether one is ready or it closed -
         * serving the thread's hook meanwhile. Counted as asleep before it looks,
         * so a publish after its look rings it. `CannotWait` where the thread may
         * not block.
         *
         * @param {number} [timeoutMs] @returns {boolean}
         */
        wait: (/** @type {number | undefined} */ timeoutMs)=>waitUntil(bellWords, bell, bellSleeps,
            ready, deadlineOf(timeoutMs), 'ring: a wait for a record', 'waitAsync'),
        /**
         * The same on the event loop.
         *
         * @param {number} [timeoutMs] @returns {Promise<boolean>}
         */
        waitAsync: (/** @type {number | undefined} */ timeoutMs)=>waitUntilAsync(bellWords, bell,
            bellSleeps, ready, deadlineOf(timeoutMs)),
        /**
         * The reader's: bytes reserved past what it read and the next record not
         * published - a writer at work on it, or stopped there.
         */
        stalled: ()=>sides.held() !== 0 && headNow() === 0,
        /** The reader's count of bytes read: at a record's head inside `take`, its place. */
        readCount: ()=>load(READ_WORD),
        close: sides.close,
        closed: sides.closed,
        otherGone: sides.otherGone,
        /** Bytes reserved and not yet freed by the reader: for diagnostics. */
        held: sides.held,
    };
    return self;
}

/** @typedef {ReturnType<typeof openWritersRing>} WritersRing */

