/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * identity - the one name a thread goes by in shared memory, and the fence
 * that makes a thread said gone harmless while it still runs.
 *
 * A thread joins a table of identities in the memory (`join`) and is handed
 * an id; every primitive it opens - the pages, quiet's sections, a journal of
 * many writers, a lending - is opened with that identity, and writes the id
 * where it holds something (a lock word, a page taken, a writer's word, a
 * side). One thread, one id, everywhere.
 *
 * A browser says nothing when a worker it terminated has stopped: the worker
 * may run on for a while, and it cannot say so itself. So a host says a
 * thread gone (`gone`) as soon as it decides it is finished, terminated or
 * not, and Cellar makes that early word safe. `gone` first fences the id: its
 * word in the table changes, and every entry point of every primitive that
 * changes shared memory loads the word of its own identity before its first
 * store and throws `Fenced` where it is not its own any more - one load. A
 * thread fenced makes no change from its next entry on.
 *
 * It may be inside one when fenced: past the check, between two stores. So
 * each primitive's repair waits, a bounded time, for the id to leave what it
 * holds that it holds only inside a call - a lock word naming it, a writer's
 * word at work, a section - and then repairs from the words, as it would for
 * a thread that died there. The bound is `GONE_BOUND_MS`, 1 s: those holds
 * last microseconds, and a thread that is not run for a second is one the
 * system starved, not one that is slow. The risk left: a thread fenced while
 * inside such a call, and not run for longer than the bound, wakes and makes
 * the rest of that one call's stores after the repair - into state the repair
 * made anew. Its next call is refused. Memory it was handed before it was
 * fenced (a page it took, a range it reserved) is its own to write until it
 * stops: no fence can stop a plain store, so a host gives such memory to
 * another thread only once it knows the thread stopped, or after the bound.
 *
 * A repair is one a second `gone` makes the same, so a host may say a thread
 * gone again. The id's place in the table is freed once every repair this
 * opening knows (`onGone`) has run, and the next thread to join it is handed
 * another generation: a zombie still holding the old id stays fenced.
 *
 * A place's word: its generation in the upper 30 bits, and its state - free,
 * live, fenced. An id: the generation's low 19 bits above the place's number
 * (1 to 4095): a zombie is mistaken for a new thread only after 2^19 threads
 * joined that one place since.
 */

import { mayWait, sharedOnly, whole } from './bell.js';

/** A place's states. */
const FREE = 0;
const LIVE = 1;
const FENCED = 2;
const STATES = 3;
/** The head: the places' count, then figures: the ids fenced, and the waits that ran out. */
const H_COUNT = 0;
const H_FENCED = 1;
const H_BOUND = 2;
const HEAD_WORDS = 4;
/** An id's place, its low bits; its generation above. */
const PLACE_BITS = 12;
const PLACE_MASK = (1 << PLACE_BITS) - 1;
const GENERATION_MASK = 0x7ffff;

/**
 * An id's place in its table, 1 to its count: the index of a primitive's own
 * word for the thread (its quiet slot, its journal writer's word).
 *
 * @param {number} id
 */
export const placeOfId = id=>whole('identity', 'an id', id, 1, 0x7fffffff) & PLACE_MASK;

/** How long a repair waits for a fenced thread to leave what it holds inside a call. */
export const GONE_BOUND_MS = 1000;

/**
 * The bytes a table of `count` identities takes.
 *
 * @param {number} count
 */
export const identitiesBytes = count=>(HEAD_WORDS + 1 + whole('identity', 'a count of places',
    count, 1, PLACE_MASK)) * 4;

/** What an entry point of a fenced identity throws: the thread was said gone. */
export class Fenced extends Error {
    /** @param {number} id */
    constructor(id){
        super(`identity: ${id} was said gone, and makes no change`);
        this.name = 'Fenced';
    }
}

/**
 * The table of identities of `count` places at byte `at` of `memory`
 * (`identitiesBytes(count)`, zero when first opened). Every thread opens it
 * the same way.
 *
 * @param {{ memory: WebAssembly.Memory | ArrayBufferLike, at: number, count: number,
 *     boundMs?: number }} where  `boundMs`: how long a repair through this opening waits
 *     for a fenced thread to leave a call (`GONE_BOUND_MS` by default; a test whose
 *     threads are stopped for good shortens it)
 */
export function openIdentities({ memory, at, count, boundMs: bound = GONE_BOUND_MS }){
    const buffer = sharedOnly(memory instanceof WebAssembly.Memory ? memory.buffer : memory,
        'identity');
    const bytes = identitiesBytes(count);
    whole('identity', 'a place', at, 0, buffer.byteLength - bytes);
    if (at % 4 !== 0)
    {
        throw new RangeError(`identity: a place of ${at}, not a multiple of 4`);
    }
    const words = new Int32Array(buffer, at, bytes / 4);
    const said = Atomics.compareExchange(words, H_COUNT, 0, count);
    if (said !== 0 && said !== count)
    {
        throw new RangeError(`identity: the table at ${at} is of ${said} places, not ${count}`);
    }
    /** @param {number} id */
    const placeOf = id=>{
        const place = whole('identity', 'an id', id, 1, 0x7fffffff) & PLACE_MASK;
        if (place < 1 || place > count)
        {
            throw new RangeError(`identity: ${id} is no id of this table`);
        }
        return HEAD_WORDS + place;
    };
    /** Whether `word` is of `id`'s generation. @param {number} word @param {number} id */
    const ofId = (word, id)=>((word >>> 2) & GENERATION_MASK) === id >>> PLACE_BITS;
    /** The repairs known here, each with the id of the opening that gave it. @type {[number, (id: number) => void][]} */
    const repairs = [];
    const self = {
        count,
        /**
         * A place for this thread: its identity, which every primitive it opens
         * is given. Throws where every place is taken.
         *
         * @returns {Identity}
         */
        join(){
            for (let place = 1; place <= count; place++)
            {
                const was = Atomics.load(words, HEAD_WORDS + place);
                if ((was & STATES) !== FREE)
                {
                    continue;
                }
                // A new generation each time: an id said gone before stays fenced.
                const mine = ((((was >>> 2) + 1) & 0x3fffffff) << 2) | LIVE;
                if (Atomics.compareExchange(words, HEAD_WORDS + place, was, mine) === was)
                {
                    return identityOf(words, place, mine, self);
                }
            }
            throw new RangeError(`identity: all ${count} places are taken`);
        },
        /**
         * Fences `id`: its entry points refuse from now on. False where the id is
         * not live nor fenced any more (its place freed, or joined again).
         *
         * @param {number} id
         */
        fence(id){
            const word = placeOf(id);
            for (let was = Atomics.load(words, word); ofId(was, id);
                was = Atomics.load(words, word))
            {
                if ((was & STATES) === FENCED)
                {
                    return true;
                }
                if ((was & STATES) !== LIVE)
                {
                    return false;
                }
                if (Atomics.compareExchange(words, word, was, (was & ~STATES) | FENCED) === was)
                {
                    Atomics.add(words, H_FENCED, 1);
                    return true;
                }
            }
            return false;
        },
        /**
         * Waits, `GONE_BOUND_MS` at most, while `holds()` says a fenced thread is
         * still inside a call; whether it left. A wait that ran out is counted:
         * the repair goes on as for a thread that died there.
         *
         * @param {() => boolean} holds @param {number} [boundMs]
         */
        left(holds, boundMs = bound){
            const until = performance.now() + boundMs;
            const pause = mayWait() ? new Int32Array(new SharedArrayBuffer(4)) : null;
            while (holds())
            {
                if (performance.now() > until)
                {
                    Atomics.add(words, H_BOUND, 1);
                    return false;
                }
                if (pause !== null)
                {
                    Atomics.wait(pause, 0, 0, 1);
                }
            }
            return true;
        },
        /**
         * A repair to run when an id is said gone through this opening: each
         * primitive opened here with an identity of this table gives its own,
         * with that identity's id - a repair is not run for its own opening's.
         *
         * @param {number} owner @param {(id: number) => void} repair
         * @param {boolean} [first]  run before those given before it: a repair
         *     whose records another's depends on (the frames' before the pages')
         */
        onGone(owner, repair, first = false){
            // An opening by a thread said gone repairs nothing: its repair would
            // refuse at its own fence when another id is said gone after. So the
            // opening is refused here, for every primitive at once.
            if (!self.live(owner))
            {
                throw new Fenced(owner);
            }
            if (first)
            {
                repairs.unshift([owner, repair]);
            }
            else
            {
                repairs.push([owner, repair]);
            }
        },
        /**
         * `id`'s thread is finished, stopped or not: fenced, every repair known
         * here run (each waits for it to leave what it holds inside a call),
         * then its place freed. False where the id was gone already: its
         * repairs run again all the same, mending what a zombie did after the
         * first `gone`, and nothing else.
         *
         * @param {number} id
         */
        gone(id){
            // Fenced now, or gone before: the repairs run again either way (each
            // is the same made twice), so a host that says it again mends what
            // a zombie still did after the first.
            const fenced = self.fence(id);
            for (const [owner, repair] of repairs)
            {
                if (owner !== id)
                {
                    repair(id);
                }
            }
            // Its own openings here are finished with it: their repairs would
            // refuse at their fence when another id is said gone after.
            for (let n = repairs.length - 1; n >= 0; n--)
            {
                if (repairs[n][0] === id)
                {
                    repairs.splice(n, 1);
                }
            }
            const word = placeOf(id);
            const was = Atomics.load(words, word);
            if (ofId(was, id) && (was & STATES) === FENCED)
            {
                Atomics.compareExchange(words, word, was, (was & ~STATES) | FREE);
            }
            return fenced;
        },
        /**
         * Whether `id`'s place is another thread's now - joined again since `id`
         * was freed: a repair that finds a word by place, not by id, leaves it.
         *
         * @param {number} id
         */
        taken: (/** @type {number} */ id)=>{
            const was = Atomics.load(words, placeOf(id));
            return (was & STATES) !== FREE && !ofId(was, id);
        },
        /**
         * Whether `id` was said gone to the end: its place freed, or joined again
         * since. A fenced id is not: its repairs may still be running; nor is an
         * id of no place of this table (another table's, or a word that is no id).
         *
         * @param {number} id
         */
        freed: (/** @type {number} */ id)=>{
            // An id of no place of this table was never freed here: a caller
            // reads it as held, not as a wrong argument.
            const place = Number.isInteger(id) && id > 0 ? id & PLACE_MASK : 0;
            if (place < 1 || place > count)
            {
                return false;
            }
            const was = Atomics.load(words, HEAD_WORDS + place);
            return !ofId(was, id) || (was & STATES) === FREE;
        },
        /** Whether `id` is live: joined, not fenced. @param {number} id */
        live: (/** @type {number} */ id)=>{
            const was = Atomics.load(words, placeOf(id));
            return ofId(was, id) && (was & STATES) === LIVE;
        },
        /** The places live and fenced now, the ids fenced, and the waits that ran out. */
        figures(){
            let live = 0;
            let fenced = 0;
            for (let place = 1; place <= count; place++)
            {
                const state = Atomics.load(words, HEAD_WORDS + place) & STATES;
                live += state === LIVE ? 1 : 0;
                fenced += state === FENCED ? 1 : 0;
            }
            return { live, fenced, fencedEver: Atomics.load(words, H_FENCED),
                boundsReached: Atomics.load(words, H_BOUND) };
        },
    };
    return self;
}

/**
 * A thread's identity.
 *
 * @param {Int32Array} words @param {number} place @param {number} mine
 * @param {Identities} identities
 */
function identityOf(words, place, mine, identities){
    const word = HEAD_WORDS + place;
    const id = (((mine >>> 2) & GENERATION_MASK) << PLACE_BITS) | place;
    return {
        /** The id: what this thread writes where it holds something. */
        id,
        /** Its place in the table, 1 to its count: an index of per-thread words. */
        place,
        identities,
        /** Throws `Fenced` where this thread was said gone: one load. */
        check(){
            if (Atomics.load(words, word) !== mine)
            {
                throw new Fenced(id);
            }
        },
        /** Whether this thread was said gone. */
        fenced: ()=>Atomics.load(words, word) !== mine,
        /**
         * Throws `Fenced` where this thread's place is not its own any more:
         * freed by its `gone`, or another thread's. A call that only lets go of
         * what the thread holds (quiet's `leave`) checks this, not `check`: a
         * thread fenced inside its section leaves it, and the wait of `gone`
         * ends then rather than at its bound.
         */
        holds(){
            const now = Atomics.load(words, word);
            if (now !== mine && now !== ((mine & ~STATES) | FENCED))
            {
                throw new Fenced(id);
            }
        },
        /** This thread's place given back, as it ends of its own. */
        part(){
            Atomics.compareExchange(words, word, mine, (mine & ~STATES) | FREE);
        },
    };
}

/** @typedef {ReturnType<typeof openIdentities>} Identities */
/** @typedef {ReturnType<typeof identityOf>} Identity */
