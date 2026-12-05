/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * quiet - whether any thread may still hold what it read before a change.
 *
 * A thread that reads a mapping (a frame's delta) and keeps it in a local -
 * generated code does, for as long as a region runs - may write through it
 * after the mapping changed. So whatever the old mapping led to is given back,
 * or written out, only once no thread that may have read it before is still
 * inside the section it read it in. Nothing is added to an access and nobody
 * waits: whoever changes a mapping takes a ticket and keeps it in the shared
 * memory beside what waits on it, and any thread that later finds the ticket
 * passed does the work - not only the one that took it, which may never run
 * again.
 *
 * An era counts the tickets. A thread entering a section reads the era and
 * says it in its word, inside; leaving, it says it is outside. A ticket moves
 * the era on after the change it is for is stored: a thread that entered at
 * the ticket's era or later read the era after the change, and so sees the
 * change in whatever it reads next. A ticket has passed once every thread
 * inside a section entered at its era or later.
 */

import { sharedOnly } from './bell.js';

/** The era's word, the slots' count, then a word a thread: `era << 1 | inside`, 0 free. */
const H_ERA = 0;
const H_SLOTS = 1;
const HEAD_WORDS = 2;
/** Eras are 30-bit, compared in a window that wraps. */
const ERA_MASK = 0x3fffffff;

/**
 * The bytes the words of `slots` threads take.
 *
 * @param {number} slots
 */
export const quietBytes = slots=>(HEAD_WORDS + slots) * 4;

/** Whether era `a` comes before era `b`, in a window that wraps. @param {number} a @param {number} b */
const before = (a, b)=>((a - b) & ERA_MASK) > ERA_MASK >>> 1;

/**
 * Opens the words of up to `slots` threads at byte `at` of `memory`
 * (`quietBytes(slots)`, zero when first opened). Every thread opens it the same
 * way; one that reads mappings and keeps them joins it (`join`).
 *
 * @param {{ memory: WebAssembly.Memory | ArrayBufferLike, at: number, slots: number }} where
 */
export function openQuiet({ memory, at, slots }){
    const buffer = sharedOnly(memory instanceof WebAssembly.Memory ? memory.buffer : memory,
        'quiet');
    if (!(Number.isInteger(slots) && slots > 0 && Number.isInteger(at) && at >= 0 && at % 4 === 0
        && at + quietBytes(slots) <= buffer.byteLength))
    {
        throw new RangeError(`quiet: ${slots} threads at ${at}`);
    }
    const words = new Int32Array(buffer, at, HEAD_WORDS + slots);
    const said = Atomics.compareExchange(words, H_SLOTS, 0, slots);
    if (said !== 0 && said !== slots)
    {
        throw new RangeError(`quiet: the words at ${at} are of ${said} threads, not ${slots}`);
    }
    // Era 0 is never one a slot says: a slot taken never reads 0.
    Atomics.compareExchange(words, H_ERA, 0, 1);
    /** @param {number} slot */
    const wordOf = slot=>{
        if (!(Number.isInteger(slot) && slot >= 0 && slot < slots))
        {
            throw new RangeError(`quiet: no thread ${slot}`);
        }
        return HEAD_WORDS + slot;
    };
    return {
        /** Where its words lie: the memory it was opened over, their byte and their length. */
        memory,
        at,
        bytes: quietBytes(slots),
        /** A slot for this thread, outside: -1 where every one is taken. */
        join(){
            for (let slot = 0; slot < slots; slot++)
            {
                if (Atomics.compareExchange(words, HEAD_WORDS + slot, 0,
                    Atomics.load(words, H_ERA) << 1) === 0)
                {
                    return slot;
                }
            }
            return -1;
        },
        /**
         * The slot given back: the thread holds nothing from now on. Any thread
         * parts it - the thread itself as it ends, or whoever owns a thread that
         * ended without (a worker terminated inside a section: its `exit` event),
         * as only then do the tickets it held back pass.
         *
         * @param {number} slot
         */
        part(slot){
            Atomics.store(words, wordOf(slot), 0);
        },
        /**
         * The thread enters a section in which it may read and keep mappings.
         *
         * @param {number} slot
         */
        enter(slot){
            const word = wordOf(slot);
            const now = Atomics.load(words, word);
            if (now === 0 || (now & 1) !== 0)
            {
                throw new Error(`quiet: thread ${slot} entered twice, or not joined`);
            }
            Atomics.store(words, word, (Atomics.load(words, H_ERA) << 1) | 1);
        },
        /**
         * The thread leaves its section: it holds nothing it read in it.
         *
         * @param {number} slot
         */
        leave(slot){
            const word = wordOf(slot);
            const now = Atomics.load(words, word);
            if ((now & 1) === 0)
            {
                throw new Error(`quiet: thread ${slot} left a section it was not in`);
            }
            Atomics.store(words, word, now & ~1);
        },
        /** Whether `slot` is inside a section now. @param {number} slot */
        inside: slot=>(Atomics.load(words, wordOf(slot)) & 1) !== 0,
        /**
         * A ticket for a change just stored: the era moved on. Kept in the shared
         * memory beside the work that waits on it (never 0).
         */
        ticket(){
            for (;;)
            {
                const era = Atomics.load(words, H_ERA);
                const next = era >= ERA_MASK ? 1 : era + 1;
                if (Atomics.compareExchange(words, H_ERA, era, next) === era)
                {
                    return next;
                }
            }
        },
        /**
         * The threads that hold ticket `ticket` back: each inside a section it entered
         * before the ticket, and how many eras before. A ticket that never passes
         * names here the thread it waits on - one that ended inside its section and
         * was never parted.
         *
         * @param {number} ticket @returns {{ slot: number, behind: number }[]}
         */
        holders(ticket){
            /** @type {{ slot: number, behind: number }[]} */
            const held = [];
            for (let slot = 0; slot < slots; slot++)
            {
                const word = Atomics.load(words, HEAD_WORDS + slot);
                if ((word & 1) !== 0 && before(word >>> 1, ticket))
                {
                    held.push({ slot, behind: (ticket - (word >>> 1)) & ERA_MASK });
                }
            }
            return held;
        },
        /**
         * Of two tickets, the older: in a window that wraps.
         *
         * @param {number} a @param {number} b
         */
        older: (a, b)=>(before(a, b) ? a : b),
        /**
         * Whether ticket `ticket` has passed: every thread inside a section now
         * entered at its era or later. Any thread asks it.
         *
         * @param {number} ticket
         */
        passed(ticket){
            for (let slot = 0; slot < slots; slot++)
            {
                const word = Atomics.load(words, HEAD_WORDS + slot);
                if ((word & 1) !== 0 && before(word >>> 1, ticket))
                {
                    return false;
                }
            }
            return true;
        },
    };
}

/** @typedef {ReturnType<typeof openQuiet>} Quiet */
