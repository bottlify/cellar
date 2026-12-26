/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Spans that grow (`Memory.spans` with `most`): a first run of spans and, as it fills, steps
 * beside it, each spans of its own in a run of its own, linked from the first in the memory's
 * records. So a holder that may need 16 MiB holds one till it does. A span never crosses two
 * steps; one larger than a step has a step its size. Every thread's opening reads the same list,
 * under the memory's lock of places, and what a thread placed in a step outlives the thread that
 * took it, as the memory's repair holds on to the first run for any span of any step.
 */

import { mayBlock } from './bell.js';
import { PAGE_BYTES } from './pages.js';
import { NoRoom } from './reader.js';
import { spansBytes, spansWithin } from './spans.js';

/** How long a step is empty before it is given back: one taken and given at each frame costs more. */
const EMPTY_MS = 3000;
/** How often a place or a give looks for steps empty: the look reads every step. */
const LOOK_MS = 500;

/**
 * What the memory does for its spans' steps, each named by its run's record.
 *
 * @typedef {Object} Steps
 * @property {number} first  the first run
 * @property {number} most  the bytes all may take
 * @property {number} longest  the bytes of the longest run steps grow to, each run filled; 0 where
 *     every step has the first's bytes
 * @property {() => void} lock  the lock of places taken
 * @property {() => void} unlock
 * @property {(n: number) => number} next  the step after `n`, -1 for none
 * @property {(n: number) => import('./spans.js').Spans} spans  its spans, this thread's opening
 * @property {(bytes: number, wait: boolean) => number} take  a run of spans of `bytes`, this
 *     thread's and in no list yet; -1 where there is no room for it
 * @property {(n: number) => void} link  it in the list. Under the lock
 * @property {(before: number, n: number) => void} drop  the one after `before` out of the list and
 *     given back. Under the lock
 * @property {(n: number) => number} emptySince  when it was found empty, 0 where it was not
 * @property {(n: number, at: number) => void} setEmpty
 */

/** The clock of `emptySince`, one for every thread: 32 bits, never 0. */
const clock = ()=>Date.now() | 0 || 1;

/** @param {Steps} steps */
export function growSpans(steps){
    const { first, most, longest, spans } = steps;
    const base = spans(first);
    /** The bytes of a step as long as steps get. */
    const step = longest > 0 ? spansWithin(longest) : base.bytes;

    /**
     * `visit` of each step in turn till one answers what is not undefined: that. Under the lock.
     *
     * @template T
     * @param {(of: import('./spans.js').Spans, n: number, before: number) => T | undefined} visit
     * @returns {T | undefined}
     */
    const each = visit=>{
        let before = -1;
        for (let n = first; n >= 0;)
        {
            // Read first: the visit may drop it.
            const next = steps.next(n);
            const found = visit(spans(n), n, before);
            if (found !== undefined)
            {
                return found;
            }
            // Dropped, the one before it is before the next as well.
            before = before >= 0 && steps.next(before) === next ? before : n;
            n = next;
        }
        return undefined;
    };
    /**
     * `work` under the lock. Not for what a sound's thread calls: a function made for it at each
     * call is garbage there.
     *
     * @template T
     * @param {() => T} work
     */
    const locked = work=>{
        steps.lock();
        try
        {
            return work();
        }
        finally
        {
            steps.unlock();
        }
    };
    /** The step `at` lies in, -1 for none. Under the lock. @param {number} at */
    const stepAt = at=>{
        let n = first;
        while (n >= 0 && !spans(n).reaches(at))
        {
            n = steps.next(n);
        }
        return n;
    };
    /** The spans of the step `at` lies in. @param {number} at */
    const stepOf = at=>{
        steps.lock();
        try
        {
            const n = stepAt(at);
            return n < 0 ? base : spans(n);
        }
        finally
        {
            steps.unlock();
        }
    };
    /** The bytes all the steps may give. Under the lock. */
    const held = ()=>{
        let bytes = 0;
        for (let n = first; n >= 0; n = steps.next(n))
        {
            bytes += spans(n).bytes;
        }
        return bytes;
    };
    /** Those of them free. Under the lock. */
    const spareInAll = ()=>{
        let bytes = 0;
        for (let n = first; n >= 0; n = steps.next(n))
        {
            bytes += spans(n).spare();
        }
        return bytes;
    };
    /** Whether a step but the first is empty, or was as they were looked at last. Under the lock. */
    const mayGo = ()=>{
        for (let n = steps.next(first); n >= 0; n = steps.next(n))
        {
            if (steps.emptySince(n) !== 0 || spans(n).empty())
            {
                return true;
            }
        }
        return false;
    };
    /** Whether no step has a span. Under the lock. */
    const allEmpty = ()=>{
        for (let n = first; n >= 0; n = steps.next(n))
        {
            if (!spans(n).empty())
            {
                return false;
            }
        }
        return true;
    };
    /**
     * The bytes of the step after `bytes` held in all: as many pages as are held, so all the steps
     * double, up to the longest.
     *
     * @param {number} bytes
     */
    const nextAfter = bytes=>longest === 0 ? step
        : Math.min(step, spansWithin(Math.ceil(bytes / PAGE_BYTES) * PAGE_BYTES));
    /** Whether under a quarter of the next step is left in all. Under the lock. */
    const nearlyFull = ()=>spareInAll() < nextAfter(held()) / 4;
    let looked = clock() - LOOK_MS | 0;
    /** The steps empty a while given back, but the first. Under the lock. */
    const dropEmpty = ()=>{
        // The clock's number is made on the heap: read only while a step may have to go.
        if (!mayGo())
        {
            return;
        }
        const now = clock();
        if ((now - looked | 0) >= LOOK_MS)
        {
            looked = now;
            dropEmptyAt(now);
        }
    };
    /** Apart, as its function is made for this look alone. @param {number} now */
    const dropEmptyAt = now=>{
        each((of, n, before)=>{
            if (n === first)
            {
                return;
            }
            if (!of.empty())
            {
                steps.setEmpty(n, 0);
                return;
            }
            const since = steps.emptySince(n);
            since === 0 && steps.setEmpty(n, now);
            since !== 0 && (now - since | 0) >= EMPTY_MS && steps.drop(before, n);
        });
    };
    /**
     * A step more, for a span of `bytes`: the span placed in it, -1 where the most is reached or
     * the memory has no room. Outside the lock till it is linked: a wait for room is no other's.
     *
     * @param {number} bytes  0 for none: the step had ahead
     * @param {boolean} wait
     */
    const placeAhead = (bytes, wait)=>{
        const all = locked(held);
        let room = Math.max(nextAfter(all), bytes);
        if (longest > 0)
        {
            // A longer span's run is filled too, and the last one ends at the most.
            const pages = Math.ceil(spansBytes({ bytes: room }) / PAGE_BYTES);
            room = Math.max(bytes, Math.min(spansWithin(pages * PAGE_BYTES), most - all));
        }
        if (room <= 0 || all + room > most)
        {
            return -1;
        }
        const n = steps.take(room, wait);
        if (n < 0)
        {
            return -1;
        }
        const at = bytes > 0 ? spans(n).placeIfRoom(bytes) : 0;
        locked(()=>steps.link(n));
        return at;
    };

    const self = {
        /** Where the first run lies: what another thread opens them by (`spansAt`). */
        memory: base.memory,
        /** The bytes the spans may take, all steps had. */
        bytes: most,
        /** `Spans.place`. @param {number} bytes */
        place(bytes){
            const at = self.placeIfRoom(bytes);
            if (at < 0)
            {
                // Counted and said by the first, in its own words.
                const { usedBytes, bytes: now } = self.figures();
                throw new NoRoom('a span', bytes, 'pieces', { what: 'spans',
                    detail: `${usedBytes} of ${now} bytes in use, ${most} at the most, and no`
                        + ' room for a step more' });
            }
            return at;
        },
        /**
         * `Spans.placeIfRoom`: in the first step with room, else in one more, which a thread that
         * may block waits for. The next is had ahead, with no wait, once under a quarter of a step
         * is left in all, so that a place seldom takes one.
         *
         * @param {number} bytes
         */
        placeIfRoom(bytes){
            let spare = step;
            let found = -1;
            /** @type {boolean} */
            let ahead;
            steps.lock();
            try
            {
                dropEmpty();
                for (let n = first; n >= 0 && found < 0; n = steps.next(n))
                {
                    const of = spans(n);
                    found = of.spare() < bytes ? -1 : of.placeIfRoom(bytes);
                    // What is left in all only as the one placed in is nearly full.
                    spare = found < 0 ? spare : of.spare();
                }
                ahead = found >= 0 && spare < step / 4 && nearlyFull();
            }
            finally
            {
                steps.unlock();
            }
            if (found < 0)
            {
                return placeAhead(bytes, mayBlock());
            }
            ahead && placeAhead(0, false);
            return found;
        },
        /** `Spans.give`. @param {number} at */
        give(at){
            if (!self.giveIfPlaced(at))
            {
                throw new RangeError(`spans: no span placed at ${at}`);
            }
        },
        /** `Spans.giveIfPlaced`. @param {number} at */
        giveIfPlaced(at){
            steps.lock();
            try
            {
                const n = stepAt(at);
                const given = n >= 0 && spans(n).giveIfPlaced(at);
                dropEmpty();
                return given;
            }
            finally
            {
                steps.unlock();
            }
        },
        /** `Spans.grow`: within its step. @param {number} at @param {number} bytes */
        grow: (at, bytes)=>stepOf(at).grow(at, bytes),
        /** `Spans.growIfRoom`: within its step. @param {number} at @param {number} bytes */
        growIfRoom: (at, bytes)=>stepOf(at).growIfRoom(at, bytes),
        /** `Spans.lend`. @param {number} at @param {number} to */
        lend: (at, to)=>stepOf(at).lend(at, to),
        /** `Spans.takeBack`. @param {number} at */
        takeBack: at=>stepOf(at).takeBack(at),
        /** `Spans.holds`. @param {number} at */
        holds: at=>stepOf(at).holds(at),
        /** `Spans.ownerOf`. @param {number} at */
        ownerOf: at=>stepOf(at).ownerOf(at),
        /** `Spans.lenderOf`. @param {number} at */
        lenderOf: at=>stepOf(at).lenderOf(at),
        /** `Spans.reaches`: any step does. @param {number} at */
        reaches(at){
            steps.lock();
            try
            {
                return stepAt(at) >= 0;
            }
            finally
            {
                steps.unlock();
            }
        },
        /** `Spans.spare`, of the steps there are. */
        spare(){
            steps.lock();
            try
            {
                return spareInAll();
            }
            finally
            {
                steps.unlock();
            }
        },
        /** `Spans.lengthOf`. @param {number} at */
        lengthOf: at=>stepOf(at).lengthOf(at),
        /** `Spans.empty`: no step has a span. */
        empty: ()=>locked(allEmpty),
        /** `Spans.gone`, of every step. @param {number} id */
        gone(id){
            let changed = 0;
            locked(()=>each(of=>{
                changed += of.gone(id);
            }));
            return changed;
        },
        /** `Spans.owners`, of every step. @returns {Set<number>} */
        owners(){
            /** @type {Set<number>} */
            const found = new Set();
            locked(()=>each(of=>void of.owners().forEach(owner=>found.add(owner))));
            return found;
        },
        /** `Spans.figures` of all the steps together, the largest of any: how many there are. */
        figures: ()=>locked(()=>{
            const all = { steps: 0, bytes: 0, usedBytes: 0, largestBytes: 0, largestSlotBytes: 0,
                lent: 0, refused: 0, packed: 0, packedBytes: 0 };
            each(of=>{
                const one = of.figures();
                all.largestBytes = Math.max(all.largestBytes, one.largestBytes);
                all.largestSlotBytes = Math.max(all.largestSlotBytes, one.largestSlotBytes);
                for (const name of /** @type {const} */ (['steps', 'bytes', 'usedBytes', 'lent',
                    'refused', 'packed', 'packedBytes']))
                {
                    all[name] += one[name];
                }
            });
            return all;
        }),
    };
    return self;
}
