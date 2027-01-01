/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Room in one segment of the cache's hot part, in blocks of a power of two
 * from `GRAIN` to the segment's size: a body is placed in the smallest free
 * block that holds it, split from a larger one where none is free, and the
 * end of the block it leaves is free again at once, as the blocks of a power
 * of two that make it up: a body takes its length rounded to a grain, and
 * small bodies lie several to a page. A block given back joins its twin when
 * the twin is free too, so a segment whose bodies all went is one free block
 * again and can be let go whole. `wasted` counts what the rounding to a grain
 * costs.
 *
 * Only the keeper touches its lists in the arena. Threads sharing the lists
 * of a memory's small ranges place and give under the memory's lock.
 * Each body placed says
 * whose it is, so the keeper can tell what would have to leave for a larger
 * block to form (`ownersWithin`), and a memory gives back a thread's bodies
 * when it is said gone (`bodies`).
 *
 * What is decided here is decided by the crate (`rust/src/buddy.rs`), over the words both sides
 * have; `buddy-plain.js` is the same in JavaScript, where there is no memory WebAssembly reaches.
 */

import { createPlainBuddy } from './buddy-plain.js';
import { GRAIN, brokenLists, buddyBytes, checkSegmentBytes, log2 } from './buddy-sizes.js';
import { viewsTo } from './bytes.js';
import { kernelOver } from './kernel.js';

export { GRAIN, UNIT, blockOf, buddyBytes, checkSegmentBytes, grainsOf } from './buddy-sizes.js';

/**
 * The tests' own look at every keeper's segments (`test.fixture.js`), told of each keeper as it
 * opens: nobody's in a run, and asked nothing after.
 *
 * @type {{ opened: ((keeper: object, pastLists: () => string | null) => void) | null }}
 */
export const watchSegments = { opened: null };
/** A block given away (`withdraw`), and one free: a mark's bits past its order. */
const AWAY = 0x60;
const BODY = 0x20;
/** A walk answers this less the grain where the lists are not whole. */
const BROKEN = -2;

/** @typedef {import('./buddy-plain.js').Buddy} Buddy */

/**
 * @param {number} bytes  the segment's size (`checkSegmentBytes`)
 * @param {{ memory: { buffer: ArrayBufferLike } | ArrayBufferLike, at: number, fresh: boolean }}
 *     [store]  where its lists lie (`buddyBytes` long, `at` a multiple of 4), made there where
 *     `fresh`, else read as another thread left them; none, arrays of its own
 * @returns {Buddy}
 */
export function createBuddy(bytes, store){
    checkSegmentBytes(bytes);
    const kernel = store === undefined ? null : kernelOver(store.memory);
    if (kernel === null || store === undefined)
    {
        return createPlainBuddy(bytes, store);
    }
    const buddy = openBuddy(bytes, kernel, store.memory, store.at);
    store.fresh && kernel.buddy_fresh(store.at / 4, log2(bytes / GRAIN));
    return buddy;
}

/**
 * The buddy whose lists lie at byte `place` of `memory`, as the crate has them.
 *
 * @param {number} bytes @param {import('./kernel.js').Kernel} kernel
 * @param {{ buffer: ArrayBufferLike } | ArrayBufferLike} memory @param {number} place
 * @returns {Buddy}
 */
function openBuddy(bytes, kernel, memory, place){
    const top = log2(bytes / GRAIN);
    const at = place / 4;
    /** @param {number} grain @returns {never} */
    const notWhole = grain=>{
        throw brokenLists(viewsTo(memory, place + buddyBytes(bytes)), at, bytes, grain);
    };
    /** A grain in bytes, none as it is. @param {number} grain */
    const inBytes = grain=>(grain < 0 ? -1 : grain * GRAIN);
    /** @param {number} offset */
    const isGrain = offset=>offset >= 0 && offset < bytes && offset % GRAIN === 0;
    /** @param {number} offset */
    const grainOf = offset=>{
        if (!isGrain(offset))
        {
            throw new RangeError(`cache: ${offset} is no grain of a segment of ${bytes} bytes`);
        }
        return offset / GRAIN;
    };
    /** @type {Buddy} */
    const self = {
        bytes,
        place: (length, below = bytes, owner = -1)=>
            inBytes(kernel.buddy_place(at, top, length, below, owner)),
        placeAt: (offset, length, owner = -1)=>
            kernel.buddy_place_at(at, top, offset, length, owner) === 1,
        grow(offset, length, below = bytes){
            const grew = kernel.buddy_grow(at, top, offset, length, below);
            if (grew < 0)
            {
                throw new Error(`cache: no body at ${offset} to grow`);
            }
            return grew === 1;
        },
        give(offset, length){
            if (kernel.buddy_give(at, top, offset, length) === 0)
            {
                throw new Error(`cache: no body at ${offset} to give back`);
            }
        },
        own(offset, owner){
            kernel.buddy_own(at, top, grainOf(offset), owner);
        },
        ownersWithin(from, span){
            /** @type {number[]} */
            const found = [];
            found.length = self.ownersInto(from, span, found);
            return found;
        },
        ownersInto(from, span, found){
            let count = 0;
            const to = (from + span) / GRAIN;
            let body = kernel.buddy_first_in(at, top, grainOf(from), span / GRAIN);
            while (body >= 0)
            {
                found[count++] = kernel.buddy_owner_of(at, top, body);
                body = kernel.buddy_body_after(at, top, body, to);
            }
            return body <= BROKEN ? notWhole(BROKEN - body) : count;
        },
        bodies(visit){
            for (let body = kernel.buddy_body_from(at, top, 0); body >= 0;)
            {
                // What is asked of it may give it back.
                const end = body + kernel.buddy_length_of(at, top, body);
                visit(body * GRAIN, kernel.buddy_owner_of(at, top, body));
                body = kernel.buddy_body_from(at, top, end);
            }
        },
        grown(size, into){
            checkSegmentBytes(size);
            if (!(size > bytes))
            {
                throw new RangeError(`cache: room lists of ${bytes} bytes grown to ${size}`);
            }
            kernel.buddy_grown(at, top, into.at / 4, log2(size / GRAIN));
            return openBuddy(size, kernel, into.memory, into.at);
        },
        ownerOf: offset=>kernel.buddy_owner_of(at, top, grainOf(offset)),
        holds: offset=>kernel.buddy_mark(at, top, offset) === BODY,
        lengthOf: offset=>kernel.buddy_length_of(at, top, grainOf(offset)) * GRAIN,
        metadataBytes: ()=>buddyBytes(bytes),
        // A memory grows under the crate with nothing for it to make again.
        lost: ()=>false,
        freed(span){
            const most = kernel.buddy_freed(at, top);
            return most >= 0 && 1 << most >= span / GRAIN;
        },
        weighed(){
            kernel.buddy_weighed(at, top);
        },
        withdraw: (span, below)=>
            inBytes(kernel.buddy_withdraw(at, top, log2(span / GRAIN), below)),
        withdrawAt: (offset, span)=>
            kernel.buddy_withdraw_at(at, top, offset, log2(span / GRAIN)) === 1,
        restore(offset){
            if (kernel.buddy_restore(at, top, grainOf(offset) * GRAIN) !== 1)
            {
                throw new Error(`cache: no room withdrawn at ${offset}`);
            }
        },
        bare: (offset, span)=>kernel.buddy_bare(at, top, offset, span / GRAIN) === 1,
        away(offset){
            const mark = kernel.buddy_mark(at, top, offset);
            return mark >= 0 && (mark & AWAY) === AWAY;
        },
        formable: (length, span, below, past = 0)=>
            inBytes(kernel.buddy_formable(at, top, length, span / GRAIN, below, past / GRAIN)),
        end(){
            const end = kernel.buddy_end(at, top);
            return end < 0 ? notWhole(BROKEN - end) : end * GRAIN;
        },
        freeSpans: (span, below)=>kernel.buddy_free_spans(at, top, log2(span / GRAIN), below),
        holesIn(span, below, into){
            const unit = log2(span / GRAIN);
            let sum = 0;
            for (let order = 0; order < unit; order++)
            {
                for (let block = kernel.buddy_free_after(at, top, order, -1); block >= 0;
                    block = kernel.buddy_free_after(at, top, order, block))
                {
                    const free = block * GRAIN < below ? GRAIN << order : 0;
                    into[block >>> unit] += free;
                    sum += free;
                }
            }
            return sum;
        },
        placeInHole: (length, span, below, except, to)=>inBytes(kernel.buddy_place_in_hole(at,
            top, length, log2(span / GRAIN), below, except, to)),
        empty: ()=>kernel.buddy_bodies(at, top) === 0,
        used: ()=>kernel.buddy_used(at, top),
        wasted: ()=>kernel.buddy_used(at, top) - kernel.buddy_asked(at, top),
        largest: (below = bytes)=>kernel.buddy_largest(at, top, below),
    };
    return self;
}
