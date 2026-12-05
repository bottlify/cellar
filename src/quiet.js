/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * quiet - work that waits until no thread holds what it read before the work
 * was asked for.
 *
 * A thread that reads a mapping (a frame's delta) and keeps it in a local -
 * generated code does, for as long as a region runs - may write through it
 * after the mapping changed. So whatever the old mapping led to is given back,
 * or written out, only once every such thread has left the section it read it
 * in. Each thread that may hold such a reading has an epoch word in the
 * memory, odd inside a section: one that was even when the work was asked
 * for, or has moved on since, holds nothing from before. Nothing is added to
 * an access, and nobody waits: the work runs at a later `settle` of the thread
 * that asked for it, which keeps its pending work itself - the work is that
 * thread's own (its disk, its keeper calls).
 */

/** The words before the threads' epochs: how many there are. */
const HEAD_WORDS = 1;

/**
 * The bytes the epochs of `slots` threads take.
 *
 * @param {number} slots
 */
export const quietBytes = slots=>(HEAD_WORDS + slots) * 4;

/**
 * Opens the epochs of up to `slots` threads at byte `at` of `memory`
 * (`quietBytes(slots)`, zero when first opened). Every thread opens it the same
 * way; one that reads mappings joins it (`join`).
 *
 * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer, at: number, slots: number }} where
 */
export function openQuiet({ memory, at, slots }){
    const buffer = memory instanceof WebAssembly.Memory ? memory.buffer : memory;
    if (!(Number.isInteger(slots) && slots > 0 && Number.isInteger(at) && at >= 0 && at % 4 === 0
        && at + quietBytes(slots) <= buffer.byteLength))
    {
        throw new RangeError(`quiet: ${slots} threads at ${at}`);
    }
    const words = new Int32Array(buffer, at, HEAD_WORDS + slots);
    const said = Atomics.compareExchange(words, 0, 0, slots);
    if (said !== 0 && said !== slots)
    {
        throw new RangeError(`quiet: the epochs at ${at} are of ${said} threads, not ${slots}`);
    }
    /**
     * This thread's work asked for and not run yet: what it waits for, as a slot
     * and the epoch it was in, one after the other.
     *
     * @type {{ held: number[], work: () => void }[]}
     */
    let pending = [];
    /** @param {number} slot */
    const checkSlot = slot=>{
        if (!(Number.isInteger(slot) && slot >= 0 && slot < slots))
        {
            throw new RangeError(`quiet: no thread ${slot}`);
        }
    };
    /** @param {{ held: number[] }} one */
    const isQuiet = one=>{
        for (let i = 0; i < one.held.length; i += 2)
        {
            if (Atomics.load(words, HEAD_WORDS + one.held[i]) === one.held[i + 1])
            {
                return false;
            }
        }
        return true;
    };
    return {
        /**
         * A slot for this thread, even (outside) now: -1 where every one is taken.
         * A slot's word is 0 while free, so a thread gone and its slot given back
         * holds nothing.
         */
        join(){
            for (let slot = 0; slot < slots; slot++)
            {
                if (Atomics.compareExchange(words, HEAD_WORDS + slot, 0, 2) === 0)
                {
                    return slot;
                }
            }
            return -1;
        },
        /**
         * The slot given back: the thread holds nothing from now on.
         *
         * @param {number} slot
         */
        part(slot){
            checkSlot(slot);
            Atomics.store(words, HEAD_WORDS + slot, 0);
        },
        /**
         * The thread enters a section in which it may read and keep mappings.
         *
         * @param {number} slot
         */
        enter(slot){
            const was = Atomics.add(words, HEAD_WORDS + slot, 1);
            if ((was & 1) !== 0 || was === 0)
            {
                Atomics.sub(words, HEAD_WORDS + slot, 1);
                throw new Error(`quiet: thread ${slot} entered twice, or not joined`);
            }
        },
        /**
         * The thread leaves its section: it holds nothing it read in it.
         *
         * @param {number} slot
         */
        leave(slot){
            const was = Atomics.add(words, HEAD_WORDS + slot, 1);
            if ((was & 1) === 0)
            {
                Atomics.sub(words, HEAD_WORDS + slot, 1);
                throw new Error(`quiet: thread ${slot} left a section it was not in`);
            }
            // Wrapped to 0, which says free: an epoch of its own instead.
            if (was === -1)
            {
                Atomics.compareExchange(words, HEAD_WORDS + slot, 0, 2);
            }
        },
        /** Whether `slot` is inside a section now. @param {number} slot */
        inside: slot=>(Atomics.load(words, HEAD_WORDS + slot) & 1) !== 0,
        /**
         * Runs `work` once every thread inside a section now has left it: at once
         * where none is, else at a later `settle` of this thread.
         *
         * @param {() => void} work
         */
        after(work){
            /** @type {number[]} */
            const held = [];
            for (let slot = 0; slot < slots; slot++)
            {
                const epoch = Atomics.load(words, HEAD_WORDS + slot);
                if ((epoch & 1) !== 0)
                {
                    held.push(slot, epoch);
                }
            }
            if (held.length === 0)
            {
                work();
                return;
            }
            pending.push({ held, work });
        },
        /** Runs this thread's work no thread holds back any longer: how much still waits. */
        settle(){
            if (pending.length === 0)
            {
                return 0;
            }
            const ready = pending.filter(isQuiet);
            if (ready.length > 0)
            {
                pending = pending.filter(one=>!ready.includes(one));
                for (const one of ready)
                {
                    one.work();
                }
            }
            return pending.length;
        },
        /** How much of this thread's work waits. */
        waiting: ()=>pending.length,
    };
}

/** @typedef {ReturnType<typeof openQuiet>} Quiet */
