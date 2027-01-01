/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { sharedOnly, whole } from './bell.js';
import { growMemory, isShared, newBuffer } from './memory64.js';

/** Why something is not bytes. @param {string} what @returns {never} */
const notBytes = what=>{
    throw new TypeError(`${what}: bytes are a Uint8Array or an array of integers from 0 to 255`);
};

/**
 * The bytes of `record` as they are now, to be copied: `record` itself, or,
 * for a view over shared memory that grows (another thread may grow it
 * between its length taken and the copy), a view of its own of the length it
 * has now. Bytes are a view of one-byte elements, or an array whose every
 * element is an integer from 0 to 255; anything else throws rather than be
 * written as something it is not: a typed array of wider elements would be
 * cut to their low bytes, a buffer, a view of no length, a string or an
 * object that only has a length written as zeros or nothing, a number past a
 * byte as its low byte. Makes nothing on the heap for any of them.
 *
 * @param {ArrayLike<number>} record @param {string} what
 * @returns {ArrayLike<number>}
 */
export const bytesOf = (record, what)=>{
    if (ArrayBuffer.isView(record))
    {
        if (/** @type {any} */ (record).BYTES_PER_ELEMENT !== 1)
        {
            notBytes(what);
        }
        return /** @type {any} */ (record.buffer).growable === true
            ? /** @type {Uint8Array} */ (record).subarray(0, /** @type {Uint8Array} */ (record).length)
            : record;
    }
    if (!Array.isArray(record))
    {
        notBytes(what);
    }
    for (let at = 0; at < record.length; at++)
    {
        const value = record[at];
        // An integer from 0 to 255, holes and NaN and strings refused: `& 255`
        // leaves only those unchanged.
        if ((value & 255) !== value)
        {
            notBytes(what);
        }
    }
    return record;
};

/**
 * `n` up to the next multiple of `to`, and down to the one at or before it:
 * arithmetic, never a bit mask. A byte position or a length in a memory can
 * pass 2 GiB, where `& ~7` turns it negative (`eslint-rules.mjs`'s
 * `no-bit-align` refuses the mask).
 *
 * @param {number} n @param {number} to
 */
export const alignUp = (n, to)=>Math.ceil(n / to) * to;
/** @param {number} n @param {number} to */
export const alignDown = (n, to)=>Math.floor(n / to) * to;

/**
 * Whether `memory` (a WebAssembly.Memory, or anything with a `buffer`) holds
 * `end` bytes. A shared WebAssembly.Memory another thread grew can hand this
 * thread its old, shorter buffer even after an atomic handshake with the
 * grower: V8 refreshes it at its next interrupt (measured, node 22: 1 to 3
 * of 2000 grows seen short). `grow(0)` refreshes it now, so a memory that
 * looks short is asked once more before it is called so.
 *
 * @param {{ buffer: ArrayBufferLike }} memory @param {number} end
 */
export function reaches(memory, end){
    if (memory.buffer.byteLength >= end)
    {
        return true;
    }
    // Only a shared one: a memory of one thread is never stale, and its
    // grow(0) would detach the buffer every view of it holds.
    if (typeof WebAssembly === 'object' && memory instanceof WebAssembly.Memory
        && isShared(memory.buffer))
    {
        growMemory(memory, 0);
    }
    return memory.buffer.byteLength >= end;
}

/**
 * The buffers each shared memory is reached through on this thread, shortest first with their
 * lengths, and every one handed out. A shared memory answers another object each time it grows,
 * and an engine counts each at its whole length while a view lives on it: 34 of one memory of
 * 512 MiB read as 10 GiB held, and JavaScriptCore put its collections off by as much. The first
 * of each doubling is kept (`buffers`); the others are here for as long as a view of somebody's
 * holds them (`others`), as a list that held each would be the ill itself, but the one answered
 * last (`last`, `lastOf` its entry), as a look at a weak one makes garbage.
 *
 * @typedef {{ buffers: (SharedArrayBuffer | null)[], others: (WeakRef<SharedArrayBuffer> | null)[],
 *     lengths: number[], count: number, known: WeakSet<object>, last: SharedArrayBuffer | null,
 *     lastOf: WeakRef<SharedArrayBuffer> | null }} Reached
 */
/** @type {WeakMap<object, Reached>} */
const reached = new WeakMap();
/** The memory each buffer handed out is of. @type {WeakMap<object, object>} */
const memories = new WeakMap();
/** @typedef {Pick<import('./kernel.js').Kernel, 'memory_copy' | 'memory_zero'>} Mover */
/** @type {WeakMap<object, Mover>} */
const movers = new WeakMap();
/**
 * The bytes of `memory` are copied and zeroed by the crate from now on. Told by `kernel.js`, so
 * that a thread that has no other use for the crate does not carry it.
 *
 * @param {object} memory @param {Mover} mover
 */
export const movedBy = (memory, mover)=>void movers.set(memory, mover);
/**
 * What moves the bytes of two buffers of one memory, null where they are none this thread was
 * handed, or of two.
 *
 * @param {object} buffer @param {object} [other] @returns {Mover | null}
 */
export const moverOf = (buffer, other = buffer)=>{
    const memory = memories.get(buffer);
    return memory === undefined || other !== buffer && memories.get(other) !== memory ? null
        : movers.get(memory) ?? null;
};

/** @param {Reached} known @param {number} i  one let go of, left out from now on */
const leaveOut = ({ buffers, others, lengths }, i)=>{
    buffers.splice(i, 1);
    others.splice(i, 1);
    lengths.splice(i, 1);
};

/**
 * The one of `known` that reaches `end`, null where none does: the shortest kept, which all that
 * lies in a doubling shares, and past the last of those the shortest somebody holds.
 *
 * @param {Reached} known @param {number} end
 */
const reaching = (known, end)=>{
    const { buffers, others, lengths } = known;
    for (let i = 0; i < lengths.length; i++)
    {
        const buffer = buffers[i];
        if (buffer !== null && lengths[i] >= end)
        {
            return buffer;
        }
    }
    for (let i = 0; i < lengths.length; i++)
    {
        const other = others[i];
        if (other === null || lengths[i] < end)
        {
            continue;
        }
        const buffer = other === known.lastOf ? known.last : other.deref() ?? null;
        if (buffer !== null)
        {
            known.last = buffer;
            known.lastOf = other;
            return buffer;
        }
    }
    return null;
};

/**
 * `buffer`, longer than each of `known`, one of them from now on; those let go of left out, so
 * the list is no longer than what is held. Apart from `bufferTo`: a closure there took a context
 * off the heap at every call.
 *
 * @param {Reached} known @param {SharedArrayBuffer} buffer
 */
const addBuffer = (known, buffer)=>{
    const { buffers, others, lengths } = known;
    const doublingOf = (/** @type {number} */ length)=>31 - Math.clz32(length / 65536);
    let first = true;
    for (let i = lengths.length - 1; i >= 0; i--)
    {
        if (buffers[i] === null)
        {
            others[i]?.deref() === undefined && leaveOut(known, i);
            continue;
        }
        first &&= doublingOf(lengths[i]) !== doublingOf(buffer.byteLength);
    }
    const other = first ? null : new WeakRef(buffer);
    known.count++;
    lengths.push(buffer.byteLength);
    buffers.push(first ? buffer : null);
    others.push(other);
    known.last = first ? null : buffer;
    known.lastOf = other;
};

/**
 * `memory`'s buffer as far as `end`, or as far as the memory goes where that is less: one of
 * those in use that reaches `end` (`reaching`), so views made as a memory grows share a few
 * buffers rather than have one each, and a place low in it never holds a long one. Every one of
 * them stays whole and is the same memory, waits and wakes too. Not for a memory of one thread,
 * whose growth detaches its buffer.
 *
 * @param {{ buffer: ArrayBufferLike } | ArrayBufferLike} memory  a buffer is its own
 * @param {number} end
 * @returns {any}
 */
export function bufferTo(memory, end){
    const known = reached.get(memory);
    const found = known === undefined ? null : reaching(known, end);
    if (found !== null)
    {
        return found;
    }
    if (!(typeof WebAssembly === 'object' && memory instanceof WebAssembly.Memory))
    {
        return /** @type {any} */ (memory).buffer ?? memory;
    }
    const long = reaches(memory, end);
    const buffer = memory.buffer;
    if (!isShared(/** @type {unknown} */ (buffer)))
    {
        return buffer;
    }
    const those = known ?? { buffers: [], others: [], lengths: [], count: 0,
        known: new WeakSet(), last: null, lastOf: null };
    known ?? reached.set(memory, those);
    (long || those.lengths.length === 0) && addBuffer(those, buffer);
    those.known.add(buffer);
    memories.set(buffer, memory);
    return buffer;
}

/**
 * Whether `buffer` is one of `memory`'s on this thread: the one it holds now, or one handed out
 * of it (`bufferTo`), which stays its as it grows.
 *
 * @param {unknown} memory  a memory, or a buffer @param {unknown} buffer
 */
export const isBufferOf = (memory, buffer)=>buffer === memory
    || (buffer !== undefined && buffer === /** @type {any} */ (memory)?.buffer)
    || reached.get(/** @type {any} */ (memory))?.known.has(/** @type {any} */ (buffer)) === true;

/**
 * `memory`'s buffer as far as `end` at least (`bufferTo`), so a host that needs only the buffer
 * makes no view. What makes a view that lives takes its buffer here, never of the memory. A
 * place past the memory as it truly is is a `RangeError`, never a short buffer.
 *
 * @param {{ buffer: ArrayBufferLike }} memory @param {number} end
 */
export function bufferReaching(memory, end){
    /** @type {ArrayBufferLike} */
    const buffer = bufferTo(memory, end);
    if (!(buffer.byteLength >= end))
    {
        throw new RangeError(`memory: ${end} bytes asked of a memory of ${buffer.byteLength}`);
    }
    return buffer;
}

/**
 * How far the last buffer kept for a doubling of `memory`'s length goes (`Reached`): a view past
 * it holds a buffer that is there for its sake alone, so one kept to spare a view a read
 * is let go of once this moves, or `buffersOf`, how many buffers there were, does.
 *
 * @param {object} memory
 */
export const keptEnd = memory=>{
    const known = reached.get(memory);
    if (known === undefined)
    {
        return Infinity;
    }
    const { buffers, lengths } = known;
    return lengths.reduce((end, length, i)=>(buffers[i] === null ? end : length), 0);
};
/** @param {object} memory */
export const buffersOf = memory=>reached.get(memory)?.count ?? 0;

/**
 * `length` bytes of `memory` at `at`, for one that keeps them for long: over the shortest buffer
 * in use that reaches them (`bufferTo`), where a part cut of a thread's long view holds the
 * longest there is, however low the bytes lie.
 *
 * @param {{ buffer: ArrayBufferLike }} memory @param {number} at @param {number} length
 */
export const bytesKept = (memory, at, length)=>
    new Uint8Array(bufferReaching(memory, at + length), at, length);

/**
 * The view to use over `memory` as far as `end` at least: `view` itself where
 * it reaches `end` - one length compare, nothing read of the memory - and only
 * where it falls short a view of the same type made again over the memory as
 * it is now, asked again where that looks short too (`reaches`). The caller
 * keeps the answer for its next call. Never a view shorter than `end`, whose
 * reads and copies would be cut at the end its thread saw before another grew
 * the memory: a place past the memory as it truly is is a `RangeError`. A view
 * of a memory of one thread that grew (detached, of no length) is made again
 * the same way.
 *
 * @template {Uint8Array | Uint16Array | Int32Array | Float64Array} V
 * @param {V} view  over the memory from its first byte
 * @param {{ buffer: ArrayBufferLike }} memory @param {number} end
 * @returns {V}
 */
export function viewReaching(view, memory, end){
    if (view.byteLength >= end)
    {
        return view;
    }
    const Type = /** @type {new (buffer: ArrayBufferLike, at: number, length: number) => V} */ (
        view.constructor);
    // Whole elements only, as a shared buffer may end mid-word.
    const buffer = bufferReaching(memory, end);
    const made = new Type(buffer, 0, Math.floor(buffer.byteLength / view.BYTES_PER_ELEMENT));
    if (made.byteLength < end)
    {
        throw new RangeError(`memory: ${end} bytes asked of a view of whole elements of a`
            + ` memory of ${buffer.byteLength}`);
    }
    return made;
}

/**
 * A memory's views on this thread, made again in the one place that does so (`viewsTo`): its
 * words, its bytes, signed, and its doubles, all over one buffer.
 *
 * @typedef {{ ints: Int32Array, signed: Int8Array, doubles: Float64Array }} Views
 */
/** @type {WeakMap<object, Views>} */
const wholeViews = new WeakMap();

/**
 * The views of `memory` as far as `end` at least, in an object that is the same for all of this
 * thread: what a table laid while the memory grows keeps, with its place, in the stead of a view.
 * A view holds the buffer it was made of, and JavaScriptCore counts every buffer held at the
 * memory's whole length: 46 of them put its full collections off for minutes. So a view is read
 * of the object at each call and never kept (eslint's `style/no-kept-view`). The end is asked
 * once, as a table is opened: a shared memory never shrinks. A place past the memory as it truly
 * is is a `RangeError`, the views left as they were.
 *
 * @param {{ buffer: ArrayBufferLike } | ArrayBufferLike} memory  the memory itself: a buffer of
 *     one that grows is only as long as it was
 * @param {number} end
 * @returns {Views}
 */
export function viewsTo(memory, end){
    let views = wholeViews.get(memory);
    if (views === undefined || views.signed.byteLength < end)
    {
        const buffer = bufferReaching(/** @type {any} */ (memory), end);
        const { byteLength } = buffer;
        const made = { ints: new Int32Array(buffer, 0, Math.floor(byteLength / 4)),
            signed: new Int8Array(buffer),
            doubles: new Float64Array(buffer, 0, Math.floor(byteLength / 8)) };
        if (views === undefined)
        {
            views = made;
            wholeViews.set(memory, views);
        }
        else
        {
            views.ints = made.ints;
            views.signed = made.signed;
            views.doubles = made.doubles;
        }
    }
    return views;
}

/**
 * The options a `...Bytes` takes, checked to be an object: one of 1.4.3's took a
 * number, which read as options would size nothing and say so nowhere.
 *
 * @template {object} T
 * @param {string} name  the call, in the refusal @param {string} shape  the object it takes
 * @param {T} options
 * @returns {T}
 */
export const bytesOptions = (name, shape, options)=>{
    if (typeof options !== 'object' || options === null)
    {
        throw new TypeError(`${name} takes ${shape}, not ${String(options)}`);
    }
    return options;
};

/**
 * `memory`'s length now, a stale buffer refreshed (`reaches`).
 *
 * @param {{ buffer: ArrayBufferLike }} memory
 */
export const lengthOf = memory=>(reaches(memory, Infinity), memory.buffer.byteLength);

/**
 * Where a primitive's memory lies - the one placement rule of every primitive
 * (a ring, a table, a journal, a channel, a link, a doorbell, a lending):
 * `bytes` at byte `at` (a multiple of 64) of `memory` - a range of one shared
 * memory, a `WebAssembly.Memory` or a `SharedArrayBuffer`, an arena's or a
 * keeper's reservation - zeroed as it may hold anything; or, with no
 * `memory`, a `SharedArrayBuffer` of its own. `what` names the primitive in a
 * refusal.
 *
 * `zeroed`: how many of its first bytes are, where the rest is written before it is read: a page
 * written is memory the process pays for.
 *
 * @param {string} what @param {{ memory?: { buffer: ArrayBufferLike } | SharedArrayBuffer,
 *     at?: number }} place @param {number} bytes @param {number} [zeroed]  all by default
 * @returns {{ buffer: SharedArrayBuffer, at: number }}
 */
export function placeIn(what, { memory, at = 0 }, bytes, zeroed = bytes){
    if (memory === undefined)
    {
        if (at !== 0)
        {
            throw new RangeError(`${what}: a place of ${at} with no memory to place it in`);
        }
        return { buffer: newBuffer(bytes), at: 0 };
    }
    whole(what, 'a place', at, 0, Number.MAX_SAFE_INTEGER);
    if (at % 64 !== 0)
    {
        throw new RangeError(`${what}: a place of ${at}, not a multiple of 64`);
    }
    const found = bufferTo(memory, at + bytes);
    if (found.byteLength < at + bytes)
    {
        throw new RangeError(`${what}: ${bytes} bytes at ${at} lie past the memory`);
    }
    const buffer = sharedOnly(found, what);
    zero(buffer, at, zeroed);
    return { buffer, at };
}

/**
 * A number drawn at random into words `at` and `at + 1` of `words` as a primitive is
 * made: what names it on every thread whatever object a thread reaches its memory
 * through - two copies of one memory posted apart are two objects over one primitive
 * (a keeper's index, a link, a channel). Drawn into a buffer of its own: the platform
 * fills no view of shared memory.
 *
 * @param {Int32Array} words @param {number} at
 */
export const drawNumber = (words, at)=>{
    words.set(crypto.getRandomValues(new Int32Array(2)), at);
};

/**
 * The number `drawNumber` wrote at `at` of `words`, as one integer of 53 bits: a key
 * the same on every thread and through every copy of the memory.
 *
 * @param {Int32Array} words @param {number} at
 */
export const numberOf = (words, at)=>(words[at] & 0x1fffff) * 2 ** 32 + (words[at + 1] >>> 0);

/**
 * The number whose words are `high`, signed, and `low`. One that `low` alone says is answered as
 * the word it is: a sum of the two is a double in JavaScriptCore for good, however small, and so
 * is each place reckoned from it, at which a view's access leaves the optimized code.
 *
 * @param {number} high @param {number} low
 */
export const joinWords = (high, low)=>(high === 0 && (low | 0) >= 0 ? low | 0
    : high * 2 ** 32 + (low >>> 0));

/**
 * The one refusal of every primitive opened from memory by its layout word (a
 * ring, a table, a journal, a channel, a link, a seqlock, an account, a run's
 * memory, a lending, a cache's index a reader opens): the memory holds none of it there - zeros,
 * another primitive, a layout of another version - or one of another shape
 * than the open names. A caller tells it from every other failure by its
 * class, and the primitive by `kind` (an open set, as a minor version may add a
 * primitive); nothing of the memory is changed.
 */
export class WrongLayout extends RangeError {
    /**
     * @param {string} kind  the primitive, as its messages name it
     * @param {{ at?: number, detail?: string }} [where]  its place, and what was found
     */
    constructor(kind, { at, detail } = {}){
        super(`${kind}: the memory${at === undefined ? '' : ` at ${at}`} is not`
            + ` a${/^[aeiou]/.test(kind) ? 'n' : ''} ${kind} of this layout`
            + `${detail === undefined ? '' : ` (${detail})`}`);
        this.name = 'WrongLayout';
        this.kind = kind;
    }
}

/**
 * Each buffer's views for `zero`, made at its first zeroing and again only
 * when it has grown: a zeroing makes nothing on a hit. Keyed by the buffer,
 * so a memory grown into a new one gets new views and the old go with it.
 *
 * @type {WeakMap<ArrayBufferLike, { bytes: Uint8Array, eights: Float64Array }>}
 */
const views = new WeakMap();

const FOUR_GIB = 2 ** 32;
/** The whole eights in `bytes`, by a shift, which makes no number, in any memory32. @param {number} bytes */
const eightsOf = bytes=>(bytes < FOUR_GIB ? bytes >>> 3 : Math.floor(bytes / 8));
/** The whole fours in `bytes`, so too. @param {number} bytes */
export const foursOf = bytes=>(bytes < FOUR_GIB ? bytes >>> 2 : Math.floor(bytes / 4));

/**
 * Zeroes `length` bytes from `at` of `bytes` - a buffer, or a Uint8Array of
 * one, `at` then its own offset - eight bytes a store between its unaligned
 * edges. A Uint8Array's own `fill(0)` over shared memory goes a byte at a time
 * in V8: 9.5 us for 64 KiB and 159 to 192 us for 1 MiB, against 1.7 and 22
 * so. Every zeroing of shared memory goes through here. Makes nothing: its
 * views are the buffer's own, kept (a caller that has only the buffer passes
 * it, and keeps no view of its own for this).
 *
 * Its places are counted in eights, small integers wherever they lie in a memory: a place
 * past 2^30 is a number made on the heap at each step where the code is not optimized yet, and
 * at each call of a built-in where it is.
 *
 * @param {Uint8Array | ArrayBufferLike} bytes @param {number} at @param {number} length
 */
export function zero(bytes, at, length){
    const view = ArrayBuffer.isView(bytes);
    // A view's `length` too: V8 13.6's Maglev has it below zero from 2 GiB on.
    const size = bytes.byteLength;
    whole('bytes', 'a place', at, 0, size);
    whole('bytes', 'a length', length, 0, size - at);
    const buffer = view ? bytes.buffer : bytes;
    const base = view ? bytes.byteOffset : 0;
    const mover = moverOf(buffer);
    if (mover !== null)
    {
        const over = (base & 3) + (at & 3);
        mover.memory_zero(foursOf(base) + foursOf(at) + (over >>> 2), foursOf(length),
            over & 3 | (length & 3) << 2);
        return;
    }
    // The bytes before the first eight-byte boundary, the eights, and the bytes after them.
    const past = (base & 7) + (at & 7);
    const head = Math.min(length, -past & 7);
    const count = eightsOf(length - head);
    const tail = length - head & 7;
    const first = eightsOf(base) + eightsOf(at) + (past + 7 >>> 3);
    let kept = views.get(buffer);
    // Made again only where the buffer grew past the views: a range ending in a last few
    // bytes that are no eight reuses them (those bytes go by the byte view).
    if (kept === undefined || (count > 0 && first + count > kept.eights.length)
        || (!view && tail > 0 && at + length > kept.bytes.byteLength))
    {
        kept = { bytes: new Uint8Array(buffer),
            eights: new Float64Array(buffer, 0, Math.floor(buffer.byteLength / 8)) };
        views.set(buffer, kept);
    }
    if (count > 0)
    {
        kept.eights.fill(0, first, first + count);
    }
    if (head + tail > 0)
    {
        const all = view ? bytes : kept.bytes;
        for (let k = 0; k < head; k++)
        {
            all[at + k] = 0;
        }
        for (let k = length - tail; k < length; k++)
        {
            all[at + k] = 0;
        }
    }
}
