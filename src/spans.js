/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * spans - byte spans of one range of a memory, placed and given by any thread,
 * each its owner's, lent and taken back, and given back for a thread said gone.
 *
 * The range is divided by the one allocator Cellar has for blocks of a power of
 * two (`buddy.js`), its lists kept in the range's head, so every thread places
 * and gives under one owned lock (`lockOwned`). Each span says whose it is: the
 * buddy writes its owner before the block says it is a span, so no span is
 * ever seen with none. A span may be lent to another owner - its owner word
 * the borrower's, the lender's id beside it, a word a grain - and taken back by
 * its lender. A thread said gone has each span it owns given back, or, where it
 * holds one lent, returned to its lender; a span it lent stays its borrower's,
 * given back when the borrower gives it or is gone.
 *
 * A value of `PACKED_MOST` bytes or fewer is packed: a grain is a slab of one
 * class of sizes (`CLASSES`), its head the class, a count and a bitmap of its
 * slots, and the value a slot. A slab is a span of its placer, marked by a
 * lender's word of `SLAB` (a slab is never lent), so a thread said gone has its
 * slabs given back with every value in them, as any span of its. The slabs of
 * a class with a slot free are listed through their heads from the spans' head;
 * a repair makes the lists and the counts again from the slabs' bits.
 *
 * A memory's small ranges are spans of the head's segment (`memory.js`), never
 * packed, and `run.spans(bytes)` places a run of spans of its own, which the
 * memory's repair visits too.
 *
 *     word 0  layout          word 3  the lock: its holder's id
 *     word 1  bytes           word 4  places refused for want of room
 *     word 2  the segment     word 5  spans lent now
 *     word 6  values packed   word 7  the bytes of their slots
 *     word 8  by class: the first slab with a slot free (its grain + 1, 0 none)
 *     word 31 the longest run of a step, for a first run whose steps grow (`growSpans`)
 *     byte 128 the buddy's lists, then a lender's id a grain (0 for none, `SLAB`)
 *     a slab  word 0 its class, 1 slots held, 2-3 the slots held by bit,
 *             4-5 the next and previous slab of its list (grain + 1), then slots
 *     then    the spans, from a multiple of 512 past the range's start
 */

import { WrongLayout, alignUp, bufferTo, placeIn, viewsTo, zero } from './bytes.js';
import { GRAIN, blockOf, buddyBytes, createBuddy } from './buddy.js';
import { lockForRepair, lockOwned, unlockOwned } from './identity.js';
import { NoRoom } from './reader.js';
import { whole } from './bell.js';

const LAYOUT = 0;
const BYTES = 1;
const SEGMENT = 2;
const LOCK = 3;
const REFUSED = 4;
const LENT = 5;
const PACKED = 6;
const PACKED_BYTES = 7;
const FIRST_SLAB = 8;
const HEAD_BYTES = 128;
/** The word of a first run's head that says how long its steps grow, in bytes. */
export const SPANS_STEP = 31;
const SPANS_LAYOUT = 0x53504e02;
/**
 * The sizes a packed value takes, each a multiple of 8: a slab's room divided
 * into 61 slots of 8 down to 2 of 240, so no class wastes more than a slot's
 * rounding and its slab's tail (measured on a Windows registry hive: 345 values,
 * 6746 bytes, in 21 grains: 10 752 bytes).
 */
const CLASSES = [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 120, 160, 240];
/** The most bytes a packed value has: larger ones are spans of their own. */
export const PACKED_MOST = CLASSES[CLASSES.length - 1];
/** A slab's head: its words before its slots. */
const SLAB_HEAD = 24;
/** A lender's word of a grain that is a slab. */
const SLAB = -1;
const S_CLASS = 0;
const S_HELD = 1;
const S_BITS = 2;
const S_NEXT = 4;
const S_PREVIOUS = 5;
/** @param {number} bytes */
const classOf = bytes=>{
    if (bytes > PACKED_MOST)
    {
        return -1;
    }
    // No `findIndex`: its function holds `bytes`, 96 bytes a place where it is not inlined.
    let k = 0;
    while (CLASSES[k] < bytes)
    {
        k++;
    }
    return k;
};
/**
 * `count` words of `all` zeroed from `at`: a few by stores, as a `fill` is a call into the runtime
 * that costs more than they do.
 *
 * @param {Int32Array} all @param {number} at @param {number} count
 */
const zeroWords = (all, at, count)=>{
    if (count > 16)
    {
        all.fill(0, at, at + count);
        return;
    }
    for (let word = at; word < at + count; word++)
    {
        all[word] = 0;
    }
};
/** The slots of a slab of class `k`. @param {number} k */
const slotsOf = k=>Math.floor((GRAIN - SLAB_HEAD) / CLASSES[k]);

/** What runs after each store of a slab's change: nothing, or a test's that stops a thread there. */
const NO_STEP = ()=>{};
let step = NO_STEP;
/**
 * Has `hook` run after each store a slab's change makes, null for none: a test throws
 * from it to leave the change where a thread that ended there would.
 *
 * @internal
 * @param {(() => void) | null} hook
 */
export const onSlabStep = hook=>{
    step = hook ?? NO_STEP;
};
/** The most bytes of spans: a buddy's segment is 1 GiB at most. */
const MOST = 2 ** 30;

/** The buddy's segment for `bytes` of spans: a power of two, 4 KiB at least. @param {number} bytes */
const segmentOf = bytes=>Math.max(4096, 2 ** Math.ceil(Math.log2(bytes)));

/** `bytes` checked and rounded up to a grain. @param {number} bytes */
const spanRoom = bytes=>alignUp(whole('spans', 'a count of bytes', bytes, 1, MOST), GRAIN);

/**
 * The bytes of the head of spans of `bytes`: its words, the buddy's lists and a
 * lender's word a grain - to a grain, so the spans after it keep the range's
 * alignment.
 *
 * @param {number} bytes
 */
export const spansHeadBytes = bytes=>{
    const segment = segmentOf(spanRoom(bytes));
    return alignUp(alignUp(HEAD_BYTES + buddyBytes(segment), 4) + 4 * (segment / GRAIN), GRAIN);
};

/**
 * The bytes spans of `bytes` take where they are placed (`createSpansMemory`'s `memory`
 * and `at`): their head, then the spans.
 *
 * @param {{ bytes: number }} options
 */
export const spansBytes = ({ bytes })=>spansHeadBytes(bytes) + spanRoom(bytes);

/**
 * The most bytes of spans that lie with their head in `bytes`, which hold one grain of them at
 * least: a run of whole pages filled.
 *
 * @param {number} bytes
 */
export const spansWithin = bytes=>{
    const least = bytes - spansHeadBytes(bytes);
    // Just past a power of two, spans of the segment below take a head half as long.
    const more = Math.min(bytes - spansHeadBytes(least), segmentOf(least));
    return Math.floor(Math.max(least, more) / GRAIN) * GRAIN;
};

/**
 * Where spans lie: byte `at` of `memory`, a `WebAssembly.Memory` or a
 * `SharedArrayBuffer`. A plain value: posted to another thread, which opens it.
 *
 * @typedef {{ memory: WebAssembly.Memory | SharedArrayBuffer, at: number }} SpansMemory
 */

/**
 * The head of spans of `bytes` written at `head`, every byte free; the spans lie
 * where their opener says (`spansOver`'s `base`), right after it by default. The
 * memory's own small ranges keep their head in the memory's head.
 *
 * @param {{ buffer: ArrayBufferLike } | ArrayBufferLike} memory
 * @param {number} head @param {number} bytes
 */
export const writeSpansHead = (memory, head, bytes)=>{
    const buffer = bufferTo(memory, head + HEAD_BYTES);
    const room = spanRoom(bytes);
    const words = new Int32Array(buffer, head, HEAD_BYTES / 4);
    words[BYTES] = room;
    words[SEGMENT] = segmentOf(room);
    createBuddy(segmentOf(room), { memory, at: head + HEAD_BYTES, fresh: true });
    Atomics.store(words, LAYOUT, SPANS_LAYOUT);
};

/**
 * New spans of `bytes`, every byte free: at byte `at` of `memory` (a range of one
 * shared memory, `spansBytes` long, as every primitive is placed), or in a buffer of
 * their own.
 *
 * @param {{ bytes: number, memory?: WebAssembly.Memory | SharedArrayBuffer, at?: number }}
 *     options
 * @returns {SpansMemory}
 */
export function createSpansMemory({ bytes, memory, at }){
    const place = placeIn('spans', { memory, at }, spansBytes({ bytes }));
    writeSpansHead(memory ?? place.buffer, place.at, bytes);
    return { memory: memory ?? place.buffer, at: place.at };
}

/**
 * Spans on this thread, from their memory as made or posted, opened with this
 * thread's identity (`identities.join()`): its repair runs when an id is said gone
 * through its table, and `close()` takes it off.
 *
 * @param {SpansMemory} where
 * @param {{ identity: import('./identity.js').Identity }} options
 */
export function openSpans({ memory, at }, { identity }){
    spansHeadOf(memory, at);
    const spans = spansOver({ memory, head: at, identity });
    const unrepair = identity.identities.onGone(identity.id, spans.gone, false, 'spans');
    return Object.assign(spans, {
        /** Its repair taken off its identity's table: an opening that ends before its thread. */
        close: unrepair,
    });
}

/**
 * The head's bytes of the spans at `at`, read from it: `WrongLayout` where none lie
 * there.
 *
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory @param {number} at
 */
const spansHeadOf = (memory, at)=>{
    const buffer = bufferTo(memory, at + HEAD_BYTES);
    if (!(Number.isInteger(at) && at >= 0 && at % 64 === 0 && at + HEAD_BYTES <= buffer.byteLength))
    {
        throw new RangeError(`spans: a place of ${at}`);
    }
    const words = new Int32Array(buffer, at, HEAD_BYTES / 4);
    const bytes = Atomics.load(words, BYTES);
    if (Atomics.load(words, LAYOUT) !== SPANS_LAYOUT || !(bytes >= GRAIN && bytes <= MOST
        && bytes % GRAIN === 0) || Atomics.load(words, SEGMENT) !== segmentOf(bytes))
    {
        throw new WrongLayout('spans', { at });
    }
    return spansHeadBytes(bytes);
};

/**
 * The spans whose head lies at `head` and whose spans start at `base` (right after
 * the head by default), opened by `identity` with no repair of its own: the
 * memory's places, whose one repair visits them (`memory.js`), and `openSpans`,
 * which adds it.
 *
 * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer, head: number, base?: number,
 *     identity: import('./identity.js').Identity }} where
 */
export function spansOver({ memory, head, base: said, identity }){
    if (typeof identity?.check !== 'function')
    {
        throw new TypeError('spans: opened with no identity (identity.js\'s join)');
    }
    const its = new Int32Array(bufferTo(memory, head + HEAD_BYTES), head, HEAD_BYTES / 4);
    if (Atomics.load(its, LAYOUT) !== SPANS_LAYOUT)
    {
        throw new WrongLayout('spans', { at: head });
    }
    const room = its[BYTES];
    const segment = its[SEGMENT];
    const base = said ?? head + spansHeadBytes(room);
    const buddy = createBuddy(segment, { memory, at: head + HEAD_BYTES, fresh: false });
    const grains = segment / GRAIN;
    /** The word the head begins at, and the one the grains' lenders do, of the memory's. */
    const HEAD = head / 4;
    const LENDERS = alignUp(head + HEAD_BYTES + buddyBytes(segment), 4) / 4;
    /** The memory's words as far as the spans go: read of here at each call, never kept. */
    const views = viewsTo(memory, base + room);
    const { identities } = identity;

    const lock = ()=>{
        lockOwned(views.ints, HEAD + LOCK, identity, self.gone, 'spans');
    };
    const unlock = ()=>{
        unlockOwned(views.ints, HEAD + LOCK, identity);
    };
    /**
     * The span at byte `at` of the memory, as an offset of the buddy's; throws where
     * none starts there.
     *
     * @param {number} at
     */
    const spanOf = at=>{
        const offset = at - base;
        if (!buddy.holds(offset) || views.ints[LENDERS + offset / GRAIN] === SLAB)
        {
            throw new RangeError(`spans: no span placed at ${at}`);
        }
        return offset;
    };
    /** Word `w` of the head of the slab at grain `g`, as a place in `views.ints`. @param {number} g @param {number} w */
    const slabWord = (g, w)=>(base + g * GRAIN) / 4 + w;
    /** The slab at grain `g` put first on its class's list. Under the lock. @param {number} g @param {number} k */
    const listSlab = (g, k)=>{
        const all = views.ints;
        const first = all[HEAD + FIRST_SLAB + k];
        all[slabWord(g, S_NEXT)] = first;
        step();
        all[slabWord(g, S_PREVIOUS)] = 0;
        step();
        if (first !== 0)
        {
            all[slabWord(first - 1, S_PREVIOUS)] = g + 1;
            step();
        }
        all[HEAD + FIRST_SLAB + k] = g + 1;
        step();
    };
    /** The slab at grain `g` taken off its class's list. Under the lock. @param {number} g @param {number} k */
    const unlistSlab = (g, k)=>{
        const all = views.ints;
        const next = all[slabWord(g, S_NEXT)];
        const previous = all[slabWord(g, S_PREVIOUS)];
        if (previous !== 0)
        {
            all[slabWord(previous - 1, S_NEXT)] = next;
        }
        else
        {
            all[HEAD + FIRST_SLAB + k] = next;
        }
        step();
        if (next !== 0)
        {
            all[slabWord(next - 1, S_PREVIOUS)] = previous;
            step();
        }
    };
    /** What `packedAt` answers, filled by each look: a give makes none. */
    const packedOne = { g: 0, slot: 0, k: 0 };
    /** @param {number} g @param {number} slot @param {number} k */
    const packedHere = (g, slot, k)=>{
        packedOne.g = g;
        packedOne.slot = slot;
        packedOne.k = k;
        return packedOne;
    };
    /**
     * The packed value at byte `at`: its slab's grain, its slot and its class, or
     * null where no value is packed there. Good until the next look: one record for all.
     *
     * @param {number} at
     */
    const packedAt = at=>{
        const all = views.ints;
        const offset = at - base;
        const into = offset % GRAIN;
        const g = (offset - into) / GRAIN;
        if (!(into >= SLAB_HEAD && offset < room && all[LENDERS + g] === SLAB))
        {
            return null;
        }
        const k = all[slabWord(g, S_CLASS)];
        const slot = (into - SLAB_HEAD) / CLASSES[k];
        return Number.isInteger(slot) && slot < slotsOf(k)
            && (all[slabWord(g, S_BITS + (slot >>> 5))] & 1 << (slot & 31)) !== 0
            ? packedHere(g, slot, k) : null;
    };
    /**
     * A slot of class `k` this thread's: in a slab of its with one free, else in a
     * new slab. Its offset from the spans' start, -1 where no grain is free. Under the
     * lock.
     *
     * @param {number} k
     */
    const packLocked = k=>{
        const all = views.ints;
        let g = -1;
        for (let next = all[HEAD + FIRST_SLAB + k], seen = 0; next !== 0;
            next = all[slabWord(next - 1, S_NEXT)])
        {
            // A list longer than the grains is no list: said, never walked for ever.
            if (++seen > grains)
            {
                throw new Error(`spans: the list of slabs of ${CLASSES[k]} bytes goes round`);
            }
            if (buddy.ownerOf((next - 1) * GRAIN) === identity.id)
            {
                g = next - 1;
                break;
            }
        }
        if (g < 0)
        {
            const offset = buddy.place(GRAIN, room, identity.id);
            if (offset < 0)
            {
                return -1;
            }
            g = offset / GRAIN;
            step();
            all[LENDERS + g] = SLAB;
            step();
            zeroWords(all, slabWord(g, 0), SLAB_HEAD / 4);
            step();
            all[slabWord(g, S_CLASS)] = k;
            step();
            listSlab(g, k);
        }
        const low = all[slabWord(g, S_BITS)];
        const slot = ~low !== 0 ? 31 - Math.clz32(~low & low + 1)
            : 63 - Math.clz32(~all[slabWord(g, S_BITS + 1)]
                & all[slabWord(g, S_BITS + 1)] + 1);
        all[slabWord(g, S_BITS + (slot >>> 5))] |= 1 << (slot & 31);
        step();
        const held = ++all[slabWord(g, S_HELD)];
        step();
        if (held === slotsOf(k))
        {
            unlistSlab(g, k);
        }
        all[HEAD + PACKED]++;
        step();
        all[HEAD + PACKED_BYTES] += CLASSES[k];
        step();
        return g * GRAIN + SLAB_HEAD + slot * CLASSES[k];
    };
    /**
     * The slab at grain `g` given back with the values still in it. Under the lock.
     *
     * @param {number} g
     */
    const giveSlabLocked = g=>{
        const all = views.ints;
        const k = all[slabWord(g, S_CLASS)];
        const held = all[slabWord(g, S_HELD)];
        if (held < slotsOf(k))
        {
            unlistSlab(g, k);
        }
        all[HEAD + PACKED] -= held;
        step();
        all[HEAD + PACKED_BYTES] -= held * CLASSES[k];
        step();
        // The grain first, its mark after: a mark left on a grain free is cleared by a
        // repair, where a grain held with no mark would be a span its owner never gives.
        buddy.give(g * GRAIN, GRAIN);
        step();
        all[LENDERS + g] = 0;
        step();
    };
    /**
     * The packed value `packedAt` found, given back, and its slab with it where it
     * was the last. Under the lock.
     *
     * @param {{ g: number, slot: number, k: number }} value
     */
    const unpackLocked = ({ g, slot, k })=>{
        const all = views.ints;
        all[slabWord(g, S_BITS + (slot >>> 5))] &= ~(1 << (slot & 31));
        step();
        all[HEAD + PACKED]--;
        step();
        all[HEAD + PACKED_BYTES] -= CLASSES[k];
        step();
        const held = --all[slabWord(g, S_HELD)];
        step();
        if (held === 0)
        {
            giveSlabLocked(g);
        }
        else if (held === slotsOf(k) - 1)
        {
            listSlab(g, k);
        }
    };
    /**
     * The slabs' lists and counts made again from the slabs themselves - each one's class
     * and the bits of its slots, which a change of it stores before its count and its list
     * - for a thread that ended in the middle of one: a slab with a slot free listed
     * once, an empty one given back, the counts summed. Under the lock.
     */
    const relistLocked = ()=>{
        views.ints.fill(0, HEAD + FIRST_SLAB, HEAD + FIRST_SLAB + CLASSES.length);
        /** @type {number[]} */
        const slabs = [];
        for (let g = 0; g < grains; g++)
        {
            if (views.ints[LENDERS + g] === SLAB)
            {
                if (buddy.holds(g * GRAIN))
                {
                    slabs.push(g);
                }
                else
                {
                    views.ints[LENDERS + g] = 0;
                }
            }
        }
        let packed = 0;
        let packedBytes = 0;
        for (const g of slabs)
        {
            const k = views.ints[slabWord(g, S_CLASS)];
            let held = 0;
            for (let bits = views.ints[slabWord(g, S_BITS)]; bits !== 0; bits &= bits - 1)
            {
                held++;
            }
            for (let bits = views.ints[slabWord(g, S_BITS + 1)]; bits !== 0; bits &= bits - 1)
            {
                held++;
            }
            views.ints[slabWord(g, S_HELD)] = held;
            if (held === 0)
            {
                buddy.give(g * GRAIN, GRAIN);
                views.ints[LENDERS + g] = 0;
                continue;
            }
            packed += held;
            packedBytes += held * CLASSES[k];
            if (held < slotsOf(k))
            {
                listSlab(g, k);
            }
        }
        views.ints[HEAD + PACKED] = packed;
        views.ints[HEAD + PACKED_BYTES] = packedBytes;
    };
    /** The largest class this opening has a slab of with a slot free, 0 for none. */
    const largestSlot = ()=>{
        lock();
        try
        {
            for (let k = CLASSES.length - 1; k >= 0; k--)
            {
                for (let next = views.ints[HEAD + FIRST_SLAB + k], seen = 0;
                    next !== 0 && seen < grains;
                    next = views.ints[slabWord(next - 1, S_NEXT)], seen++)
                {
                    if (buddy.ownerOf((next - 1) * GRAIN) === identity.id)
                    {
                        return CLASSES[k];
                    }
                }
            }
            return 0;
        }
        finally
        {
            unlock();
        }
    };
    /** The span at `offset` given back, its lender's word cleared. Under the lock. @param {number} offset */
    const giveLocked = offset=>{
        if (views.ints[LENDERS + offset / GRAIN] === SLAB)
        {
            giveSlabLocked(offset / GRAIN);
            return;
        }
        if (views.ints[LENDERS + offset / GRAIN] !== 0)
        {
            views.ints[LENDERS + offset / GRAIN] = 0;
            views.ints[HEAD + LENT]--;
        }
        buddy.give(offset, buddy.lengthOf(offset));
    };

    const self = {
        /** Where the spans lie, to post to another thread. */
        memory: { memory, at: head },
        /** The bytes the spans may take. */
        bytes: room,
        /** Whether byte `at` of the memory lies among the spans, placed or free. @param {number} at */
        reaches: (/** @type {number} */ at)=>at >= base && at < base + room,
        /**
         * A span of `bytes`, this thread's: its byte in the memory, its bytes zeros, a
         * multiple of 512 from the spans' start - or, of `PACKED_MOST` bytes or fewer,
         * a slot of a grain this thread's small values share, a multiple of 8. Throws
         * `NoRoom` (`'pieces'`) where no
         * free block holds it, saying the largest that does, and counts it.
         *
         * @param {number} bytes
         */
        place(bytes){
            const at = self.placeIfRoom(bytes);
            if (at < 0)
            {
                Atomics.add(views.ints, HEAD + REFUSED, 1);
                throw new NoRoom('a span', bytes, 'pieces', { what: 'spans',
                    detail: `the largest free block is ${buddy.largest(room)}`
                        + ` bytes, ${room - buddy.used()} of ${room} free` });
            }
            return at;
        },
        /**
         * `place`, answering -1 where no free block holds it, counted nowhere: for a
         * caller with a place of its own to turn to (the memory's small ranges, a run).
         *
         * @param {number} bytes
         */
        placeIfRoom(bytes){
            identity.check();
            if (!(Number.isInteger(bytes) && bytes > 0))
            {
                throw new RangeError(`spans: a span of ${bytes} bytes`);
            }
            const k = classOf(bytes);
            /** @type {number} */
            let offset;
            lock();
            try
            {
                // Its lender's word is 0: a give clears it.
                offset = k >= 0 ? packLocked(k)
                    : bytes <= room ? buddy.place(bytes, room, identity.id) : -1;

            }
            finally
            {
                unlock();
            }
            if (offset < 0)
            {
                return -1;
            }
            const at = base + offset;
            if (k >= 0)
            {
                // A slot is whole words at a multiple of 8: zeroed by words, with none of
                // zero's checks, which cost a small value more than its stores.
                zeroWords(views.ints, at / 4, CLASSES[k] / 4);
                return at;
            }
            const length = buddy.lengthOf(offset);
            zero(views.ints.buffer, at, length);
            return at;
        },
        /**
         * Gives back the span at `at`, whoever holds it, lent or not. Throws where
         * none is placed there.
         *
         * @param {number} at
         */
        give(at){
            if (!self.giveIfPlaced(at))
            {
                throw new RangeError(`spans: no span placed at ${at}`);
            }
        },
        /**
         * `give`, answering false where no span is placed at `at`: for a caller that
         * says so in its own words (the memory's `give`).
         *
         * @param {number} at
         */
        giveIfPlaced(at){
            identity.check();
            lock();
            try
            {
                const offset = at - base;
                if (!buddy.holds(offset) || views.ints[LENDERS + offset / GRAIN] === SLAB)
                {
                    const value = packedAt(at);
                    if (value !== null)
                    {
                        unpackLocked(value);
                    }
                    return value !== null;
                }
                giveLocked(offset);
                return true;
            }
            finally
            {
                unlock();
            }
        },
        /**
         * The span at `at` made `bytes` long in place, whoever holds it: the bytes it
         * gains zeros. A span lies in the block of a power of two it was placed in, so
         * it grows only within that block, and only where the grains after it are free;
         * else `NoRoom` (`'after'`), naming the block. A packed value grows only within
         * its slot. Never moved: whoever reads it
         * where it lies reads it there still.
         *
         * @param {number} at @param {number} bytes
         */
        grow(at, bytes){
            if (self.growIfRoom(at, bytes) < 0)
            {
                const value = packedAt(at);
                throw new NoRoom('a span', bytes, 'after', { what: 'spans', detail: value !== null
                    ? `the value at ${at} is packed in a slot of ${CLASSES[value.k]}`
                        + ' bytes, and a packed value grows only inside its slot'
                    : `the span at ${at} lies in a block of ${blockOf(buddy.lengthOf(spanOf(at)))}`
                        + ' bytes, and a span grows only inside its block, over grains free' });
            }
            return at;
        },
        /**
         * `grow`, a refusal its answer, -1, and nothing made for it: for a caller with another way.
         *
         * @param {number} at @param {number} bytes
         */
        growIfRoom(at, bytes){
            identity.check();
            // More than the spans hold is no room after it, as any growth its block does not hold.
            whole('spans', 'a span\'s bytes', bytes, 1);
            /** @type {number} */
            let was;
            /** @type {boolean} */
            let grown;
            lock();
            try
            {
                const value = packedAt(at);
                if (value !== null)
                {
                    return bytes > CLASSES[value.k] ? -1 : at;
                }
                const offset = spanOf(at);
                was = buddy.lengthOf(offset);
                grown = bytes <= room && buddy.grow(offset, bytes, room);
            }
            finally
            {
                unlock();
            }
            if (!grown)
            {
                return -1;
            }
            const length = buddy.lengthOf(at - base);
            if (length > was)
            {
                zero(views.ints.buffer, at + was, length - was);
            }
            return at;
        },
        /**
         * The span at `at`, this thread's, lent to `to` (another live thread's id): its
         * owner `to` until `takeBack`, `to` gone, or a give. Throws where it is not this
         * thread's or is lent already, and where `to` is this thread (a span is its own
         * already) or no live thread: a span lent to an id said gone, or to none, would
         * be no one's once its lender went.
         *
         * @param {number} at @param {number} to
         */
        lend(at, to){
            identity.check();
            whole('spans', 'an owner', to, 1, 2 ** 31 - 1);
            lock();
            try
            {
                if (to === identity.id || !identities.live(to))
                {
                    throw new Error(`spans: the span at ${at} lent to identity ${to}, ${to
                        === identity.id ? 'this thread itself' : 'no live thread'}: only`
                        + ' another live thread borrows a span');
                }
                if (packedAt(at) !== null)
                {
                    throw new Error(`spans: the value at ${at} is packed in a grain with others:`
                        + ` only a span of more than ${PACKED_MOST} bytes is lent`);
                }
                const offset = spanOf(at);
                const owner = self.ownerOf(at);
                if (owner !== identity.id || views.ints[LENDERS + offset / GRAIN] !== 0)
                {
                    throw new Error(`spans: the span at ${at} is ${owner === identity.id
                        ? 'lent already' : `identity ${owner}'s`}, not this thread's to lend`);
                }
                views.ints[LENDERS + offset / GRAIN] = identity.id;
                views.ints[HEAD + LENT]++;
                buddy.own(offset, to);
            }
            finally
            {
                unlock();
            }
        },
        /**
         * The span at `at`, which this thread lent, its own again. Throws where this
         * thread did not lend it, or it came back already.
         *
         * @param {number} at
         */
        takeBack(at){
            identity.check();
            lock();
            try
            {
                const offset = spanOf(at);
                if (views.ints[LENDERS + offset / GRAIN] !== identity.id)
                {
                    throw new Error(`spans: the span at ${at} is not lent by this thread`);
                }
                views.ints[LENDERS + offset / GRAIN] = 0;
                views.ints[HEAD + LENT]--;
                buddy.own(offset, identity.id);
            }
            finally
            {
                unlock();
            }
        },
        /** Whether a span or a packed value starts at `at`. @param {number} at */
        holds: (/** @type {number} */ at)=>(buddy.holds(at - base)
            && views.ints[LENDERS + (at - base) / GRAIN] !== SLAB) || packedAt(at) !== null,
        /** The owner of the span at `at`: a borrower's id while lent. @param {number} at */
        ownerOf: (/** @type {number} */ at)=>{
            const value = packedAt(at);
            return buddy.ownerOf(value === null ? spanOf(at) : value.g * GRAIN);
        },
        /** The id that lent the span at `at`, 0 where it is not lent (a packed value never is). @param {number} at */
        lenderOf: (/** @type {number} */ at)=>(packedAt(at) === null
            ? views.ints[LENDERS + spanOf(at) / GRAIN] : 0),
        /**
         * The bytes the span at `at` takes: its length rounded to a grain, or a packed
         * value's slot. @param {number} at
         */
        lengthOf: (/** @type {number} */ at)=>{
            const value = packedAt(at);
            return value === null ? buddy.lengthOf(spanOf(at)) : CLASSES[value.k];
        },
        /** Whether no span is placed. */
        empty: ()=>buddy.empty(),
        /** The bytes of the grains free, one after another or not. */
        spare: ()=>room - buddy.used(),
        /**
         * The owners of the spans placed, each once. @returns {Set<number>}
         */
        owners(){
            /** @type {Set<number>} */
            const found = new Set();
            buddy.bodies((_, owner)=>found.add(owner));
            return found;
        },
        /**
         * Thread `id` said gone: the lock broken where it held it, each span it owns
         * given back - or, lent to it, its lender's again where that lender lives -
         * and each it lent left its borrower's alone, or given back where the borrower
         * is gone too (one that never opened these spans has no repair of its own here).
         * Made twice, the same. How many spans it changed.
         *
         * @param {number} id
         */
        gone(id){
            lockForRepair(views.ints, HEAD + LOCK, identity, id, self.gone, 'spans');
            try
            {
                /** @type {number[]} */
                const found = [];
                buddy.bodies((offset, owner)=>{
                    if (owner === id || views.ints[LENDERS + offset / GRAIN] === id)
                    {
                        found.push(offset);
                    }
                });
                for (const offset of found)
                {
                    const lender = views.ints[LENDERS + offset / GRAIN];
                    // Lent by it: its borrower's alone, where the borrower lives.
                    if (lender === id && identities.live(buddy.ownerOf(offset)))
                    {
                        views.ints[LENDERS + offset / GRAIN] = 0;
                        views.ints[HEAD + LENT]--;
                    }
                    else if (lender > 0 && lender !== id && identities.live(lender))
                    {
                        views.ints[LENDERS + offset / GRAIN] = 0;
                        views.ints[HEAD + LENT]--;
                        buddy.own(offset, lender);
                    }
                    else if (views.ints[LENDERS + offset / GRAIN] === SLAB)
                    {
                        // Its slab, whatever its head says: the lists are made again below.
                        buddy.give(offset, GRAIN);
                        views.ints[LENDERS + offset / GRAIN] = 0;
                    }
                    else
                    {
                        giveLocked(offset);
                    }
                }
                relistLocked();
                return found.length;
            }
            finally
            {
                unlock();
            }
        },
        /**
         * What the spans hold now: `largestBytes` the largest free block, what any
         * place finds room in; `largestSlotBytes` the largest slot free in a slab of
         * this opening's, where a value of its class is placed with no block free.
         */
        figures(){
            // One step, as spans that grow have several.
            return { steps: 1, bytes: room, usedBytes: buddy.used(),
                largestBytes: buddy.largest(room), largestSlotBytes: largestSlot(),
                lent: Atomics.load(views.ints, HEAD + LENT),
                refused: Atomics.load(views.ints, HEAD + REFUSED),
                packed: Atomics.load(views.ints, HEAD + PACKED),
                packedBytes: Atomics.load(views.ints, HEAD + PACKED_BYTES) };
        },
    };
    return self;
}

/** @typedef {ReturnType<typeof spansOver>} Spans */
