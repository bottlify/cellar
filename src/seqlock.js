/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A block of words one thread writes and any thread reads whole, with no lock:
 * a seqlock. A reader never holds the writer up, nor the writer a reader for
 * longer than its write - a few stores - so a thread that may not block (an
 * AudioWorklet, a page's own) reads it too.
 *
 * A generation word counts the writes twice: odd while one is under way, even
 * once it is done. A write moves it odd, stores the words it changes and moves
 * it even again; a read loads it, copies the words and loads it again, and the
 * copy is whole where both loads are the same even number. Every access is
 * through `Atomics`, the words included, and every one is sequentially
 * consistent (ECMA-262's memory model): one order of them all that every thread
 * agrees on. A copy whose two loads say the same even `g` sits in that order
 * between two points where the generation was `g`; a write that began between
 * them would have moved it, and it only moves on (2^31 writes during one copy
 * would wrap it), so none did, and each word loaded is what the last write
 * before the first load stored. With plain loads of the words a JIT may move
 * them past the second load of the generation - JavaScript has no fence to stop
 * it, where C++ puts an acquire fence there - and a copy so moved could be torn
 * and pass: an atomic load of an aligned word costs a plain one on x86 and
 * about that on ARM64.
 *
 * One writer is the contract, and it is enforced, not served: a write begins by
 * a compare-exchange from an even generation, so a second write begun while one
 * is under way - from another thread or the same opening - throws rather than
 * interleave its stores. Writes from several threads one after another are
 * whole, each its own; ordering them is their callers'. The same compare-exchange
 * from a generation read before (`begin(expected)`) begins a write only where no
 * write began since, and answers false otherwise: a read, a change made of what
 * it read, and a write of it that fails rather than overwrite a write between -
 * how writers in several threads race, each read again until its begin wins.
 *
 * A writer stopped inside a write leaves the generation odd: no read is whole
 * again until a writer that knows it stopped (its host said its thread gone)
 * rewrites the whole block (`takeOver`). A read waits for it a bounded time:
 * `tryRead` a few looks and answers -1, `read` sleeps until its deadline and
 * throws `WriteUnderWay` - never a hang, never a torn copy. A write ending
 * wakes a read asleep on it, notifying only where the count of sleepers says
 * one sleeps (`bell.js`).
 *
 * A single word another thread changes needs none of this: an `Atomics.load`
 * reads it whole, and a compare-exchange settles two sides' changes of it.
 */

import { WrongLayout, placeIn } from './bytes.js';
import { checkTimeout, deadlineOf, sharedOnly, waitFor, wake, whole } from './bell.js';
import { GONE_BOUND_MS } from './identity.js';

/** What the words mean (`SEQLOCK_LAYOUT`): memory of another primitive is refused. */
const LAYOUT = 0;
/** The block's length in words, said once when the memory is made. */
const WORDS = 1;
/** Twice the writes done, plus one while one is under way. */
const GENERATION = 2;
/** The reads asleep on the generation, which a write's end wakes. */
const SLEEPS = 3;
/** The block, after the head. */
const HEAD_WORDS = 4;
const SEQLOCK_LAYOUT = 0x53514c01;
/** The most words a block holds: its length stays a count every view takes. */
const MOST_WORDS = 1 << 24;
/**
 * The copies `tryRead` makes at most: a write is a few stores, so a read that
 * met one mostly finds it done at its next look, and one that does not is
 * meeting a writer that was not run.
 */
const TRIES = 64;

/**
 * Where a seqlock lies: byte `at` of a shared buffer. A plain value: posted to
 * another thread as it is, which opens it there (`openSeqlock`).
 *
 * @typedef {{ buffer: SharedArrayBuffer, at: number }} SeqlockMemory
 */

/**
 * Where a guest finds a seqlock's words, as bytes of its memory (docs/seqlock.md,
 * "A guest's read"): the generation word, the block's first word and its length
 * in words.
 *
 * @typedef {{ generation: number, words: number, count: number }} SeqlockLayout
 */

/**
 * What a read throws where a write was under way for all of its time: its
 * writer stopped inside it (rewrite the block with `takeOver` once its thread
 * is known stopped), or was not run for that long.
 */
export class WriteUnderWay extends Error {
    /** @param {number} waitedMs */
    constructor(waitedMs){
        super(`seqlock: a write under way for ${Math.round(waitedMs)} ms: its writer stopped`
            + ' inside it, or was not run; once its thread is known stopped, takeOver rewrites'
            + ' the block');
        this.name = 'WriteUnderWay';
        this.waitedMs = waitedMs;
    }
}

/**
 * The bytes a seqlock of `words` takes where it is placed (`createSeqlockMemory`'s
 * `memory` and `at`): its head of four words, then the block, to a line.
 *
 * @param {{ words: number }} options
 */
export const seqlockBytes = ({ words })=>Math.ceil((HEAD_WORDS
    + whole('seqlock', 'a count of words', words, 1, MOST_WORDS)) / 16) * 64;

/**
 * The memory of a new seqlock of `words` words, all 0 at generation 0: at byte
 * `at` of `memory` (a range of one shared memory, `seqlockBytes` long, as every
 * primitive is placed), or in a buffer of its own.
 *
 * @param {{ words: number, memory?: WebAssembly.Memory | SharedArrayBuffer, at?: number }} options
 * @returns {SeqlockMemory}
 */
export function createSeqlockMemory({ words, memory, at }){
    const place = placeIn('seqlock', { memory, at }, seqlockBytes({ words }));
    const head = new Int32Array(place.buffer, place.at, HEAD_WORDS);
    head[WORDS] = words;
    Atomics.store(head, LAYOUT, SEQLOCK_LAYOUT);
    return { buffer: place.buffer, at: place.at };
}

/**
 * Opens a seqlock on any thread, from its memory as it was made or posted: one
 * opening writes and reads alike, the writes of one thread at a time.
 *
 * @param {SeqlockMemory} memory
 */
export function openSeqlock({ buffer, at = 0 }){
    sharedOnly(buffer, 'seqlock');
    if (!Number.isInteger(at) || at < 0 || at % 64 !== 0 || at + 64 > buffer.byteLength)
    {
        throw new RangeError(`seqlock: a place of ${at}`);
    }
    const head = new Int32Array(buffer, at, HEAD_WORDS);
    const count = Atomics.load(head, WORDS);
    if (Atomics.load(head, LAYOUT) !== SEQLOCK_LAYOUT
        || at + seqlockBytes({ words: count }) > buffer.byteLength)
    {
        throw new WrongLayout('seqlock', { at });
    }
    /** The head and the block as one view: the generation and the words a read loads. */
    const words = new Int32Array(buffer, at, HEAD_WORDS + count);
    /** The generation this opening's write made odd; -1 while it writes none. */
    let mine = -1;
    /** @param {string} why @returns {never} */
    const refuse = why=>{
        throw new Error(`seqlock: ${why}`);
    };
    /** @param {number} index */
    const inBlock = index=>{
        if ((index >>> 0) !== index || index >= count)
        {
            throw new RangeError(`seqlock: no word ${index} in a block of ${count}`);
        }
        return HEAD_WORDS + index;
    };
    /** @param {ArrayLike<number>} into */
    const holds = into=>{
        if (!(into?.length >= count))
        {
            throw new RangeError(`seqlock: a copy of ${count} words into ${into?.length}`);
        }
    };
    /**
     * One copy into `into`: its even generation where it is whole, else -1.
     *
     * @param {Int32Array | number[]} into
     */
    const copy = into=>{
        const before = Atomics.load(words, GENERATION);
        if ((before & 1) !== 0)
        {
            return -1;
        }
        for (let index = 0; index < count; index++)
        {
            into[index] = Atomics.load(words, HEAD_WORDS + index);
        }
        return Atomics.load(words, GENERATION) === before ? before >>> 0 : -1;
    };
    /** @param {Int32Array | number[]} into */
    const tryRead = into=>{
        holds(into);
        for (let tries = 0; tries < TRIES; tries++)
        {
            const read = copy(into);
            if (read >= 0)
            {
                return read;
            }
        }
        return -1;
    };
    /**
     * Begins a write where the generation is still `expected`, an even one read before
     * (by `generation` or a read): one compare-exchange of the generation from it to the
     * odd number after it, so no write began since it was read - a write done since, or
     * one under way, or another writer's begin racing this one leaves it false, nothing
     * changed. With no `expected`, the generation now: false there is a write under way
     * where one writer is the contract, thrown.
     *
     * @param {number} [expected]
     */
    const begin = expected=>{
        if (mine >= 0)
        {
            refuse('a write begun inside this opening\'s own');
        }
        const even = expected === undefined ? Atomics.load(words, GENERATION)
            : whole('seqlock', 'an expected generation', expected, 0, 0xffffffff) | 0;
        if ((even & 1) !== 0 || Atomics.compareExchange(words, GENERATION, even, even + 1) !== even)
        {
            if (expected === undefined)
            {
                refuse('a write begun while another is under way: one writer at a time');
            }
            return false;
        }
        mine = (even + 1) >>> 0;
        return true;
    };
    /** Ends this opening's write: the generation even again, a read asleep on it woken. */
    const end = ()=>{
        if (mine < 0)
        {
            refuse('an end with no write begun');
        }
        const odd = mine | 0;
        mine = -1;
        // Moved from the odd number this write made, not added to: a take-over
        // moved it on, and this writer, which stopped too long, must hear so.
        if (Atomics.compareExchange(words, GENERATION, odd, odd + 1) !== odd)
        {
            refuse('the write was taken over while it was under way');
        }
        wake(words, GENERATION, SLEEPS);
        return (odd + 1) >>> 0;
    };
    return {
        /** Where it lies, to post to another thread. */
        memory: /** @type {SeqlockMemory} */ ({ buffer, at }),
        /** @type {SeqlockLayout} where it lies, for a guest */
        layout: Object.freeze({ generation: at + 4 * GENERATION, words: at + 4 * HEAD_WORDS,
            count }),
        /** The block's length in words. */
        words: count,
        /**
         * The generation now, as an unsigned number: even, twice the writes done, or odd
         * while one is under way. One load: what a reader compares with the one it last
         * read to know the block changed.
         */
        generation: ()=>Atomics.load(words, GENERATION) >>> 0,
        /**
         * Copies the block into `into` (at least `words` long) whole, without blocking:
         * the generation of the copy, or -1 where a write was under way at every look -
         * `into` then holds no whole copy.
         */
        tryRead,
        /**
         * Copies the block into `into` whole, sleeping while a write is under way: the
         * generation of the copy. Past `timeoutMs` (`GONE_BOUND_MS` by default) of
         * writes under way it throws `WriteUnderWay`. For a thread that may block.
         *
         * @param {Int32Array | number[]} into @param {number} [timeoutMs]
         */
        read(into, timeoutMs = GONE_BOUND_MS){
            checkTimeout(timeoutMs);
            // Read at once, mostly: no clock asked for it, whose number is made on the heap.
            const first = tryRead(into);
            if (first >= 0)
            {
                return first;
            }
            const started = performance.now();
            const deadline = deadlineOf(timeoutMs);
            for (;;)
            {
                const read = tryRead(into);
                if (read >= 0)
                {
                    return read;
                }
                const seen = Atomics.load(words, GENERATION);
                // An even generation is a writer that wrote on through every try, not one
                // stopped: tried again, as long as the deadline lets.
                if (((seen & 1) !== 0 ? waitFor(words, GENERATION, seen, SLEEPS, deadline, 0)
                    : performance.now() < deadline ? 'moved' : 'timed-out') === 'timed-out')
                {
                    throw new WriteUnderWay(performance.now() - started);
                }
            }
        },
        /**
         * Begins a write: true. With `expected`, a generation read before, only where no
         * write began since - false otherwise, nothing changed, and the caller reads
         * again; two writers that each begin from the generation they read race safely,
         * one of them true. With none, a write under way is refused (thrown): one writer
         * at a time.
         */
        begin,
        /**
         * Stores `value` in word `index` of the block, inside a write.
         *
         * @param {number} index @param {number} value
         */
        store(index, value){
            if (mine < 0)
            {
                refuse('a store with no write begun');
            }
            Atomics.store(words, inBlock(index), value);
        },
        end,
        /**
         * Writes `from` into the block from word `index` (0 by default) as one write:
         * the generation after it.
         *
         * @param {ArrayLike<number>} from @param {number} [index]
         */
        write(from, index = 0){
            inBlock(index);
            if (index + from.length > count)
            {
                throw new RangeError(`seqlock: ${from.length} words from ${index} in a block`
                    + ` of ${count}`);
            }
            begin();
            for (let i = 0; i < from.length; i++)
            {
                Atomics.store(words, HEAD_WORDS + index + i, from[i]);
            }
            return end();
        },
        /**
         * Rewrites the whole block from `from` as the writer now, whatever the generation:
         * for a host that knows the writer stopped, inside a write or not - its thread said
         * gone. A write left under way is ended by it, whole; the stopped writer's `end`, if
         * it ever runs, is refused. The generation after it.
         *
         * @param {ArrayLike<number>} from
         */
        takeOver(from){
            holds(from);
            const was = Atomics.load(words, GENERATION);
            // Odd until the block is whole again, and never the odd number the stopped
            // writer holds: odd stays odd (two on), even goes odd (one on).
            const odd = (was & 1) !== 0 ? was + 2 : was + 1;
            if (Atomics.compareExchange(words, GENERATION, was, odd) !== was)
            {
                refuse('a take-over while a writer is still writing');
            }
            for (let i = 0; i < count; i++)
            {
                Atomics.store(words, HEAD_WORDS + i, from[i]);
            }
            mine = odd >>> 0;
            return end();
        },
    };
}

/** @typedef {ReturnType<typeof openSeqlock>} Seqlock */
