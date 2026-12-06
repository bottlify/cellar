/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { whole } from './bell.js';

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
        && typeof SharedArrayBuffer === 'function' && memory.buffer instanceof SharedArrayBuffer)
    {
        memory.grow(0);
    }
    return memory.buffer.byteLength >= end;
}

/**
 * `memory`'s buffer as far as `end` at least (`reaches`): never one shorter,
 * whose views would be cut short. A place past the memory throws.
 *
 * @template {ArrayBufferLike} B
 * @param {{ buffer: B }} memory @param {number} end
 * @returns {B}
 */
export function bufferReaching(memory, end){
    if (!reaches(memory, end))
    {
        throw new RangeError(`memory: ${end} bytes asked of a memory of`
            + ` ${memory.buffer.byteLength}`);
    }
    return memory.buffer;
}

/**
 * `memory`'s length now, a stale buffer refreshed (`reaches`).
 *
 * @param {{ buffer: ArrayBufferLike }} memory
 */
export const lengthOf = memory=>(reaches(memory, Infinity), memory.buffer.byteLength);

/**
 * Each buffer's views for `zero`, made at its first zeroing and again only
 * when it has grown: a zeroing makes nothing on a hit. Keyed by the buffer,
 * so a memory grown into a new one gets new views and the old go with it.
 *
 * @type {WeakMap<ArrayBufferLike, { bytes: Uint8Array, eights: Float64Array }>}
 */
const views = new WeakMap();

/**
 * Zeroes `length` bytes from `at` of `bytes` - a buffer, or a Uint8Array of
 * one, `at` then its own offset - eight bytes a store between its unaligned
 * edges. A Uint8Array's own `fill(0)` over shared memory goes a byte at a time
 * in V8: 9.5 us for 64 KiB and 159 to 192 us for 1 MiB, against 1.7 and 22
 * so. Every zeroing of shared memory goes through here. Makes nothing: its
 * views are the buffer's own, kept (a caller that has only the buffer passes
 * it, and keeps no view of its own for this).
 *
 * @param {Uint8Array | ArrayBufferLike} bytes @param {number} at @param {number} length
 */
export function zero(bytes, at, length){
    const view = ArrayBuffer.isView(bytes);
    const size = view ? bytes.length : bytes.byteLength;
    whole('bytes', 'a place', at, 0, size);
    whole('bytes', 'a length', length, 0, size - at);
    const buffer = view ? bytes.buffer : bytes;
    const from = (view ? bytes.byteOffset : 0) + at;
    const end = from + length;
    // The first eight-byte boundary at or past `from`, and the last at or before `end`.
    const head = Math.min(end, alignUp(from, 8));
    const tail = Math.max(head, alignDown(end, 8));
    let kept = views.get(buffer);
    // Made again only where the buffer grew past the views: `tail` is a whole
    // eight, so a range ending in a last few bytes that are no eight reuses
    // them (those bytes go by the byte view).
    if (kept === undefined || tail / 8 > kept.eights.length || end > kept.bytes.length)
    {
        kept = { bytes: new Uint8Array(buffer),
            eights: new Float64Array(buffer, 0, Math.floor(buffer.byteLength / 8)) };
        views.set(buffer, kept);
    }
    const { bytes: all, eights } = kept;
    for (let k = from; k < head; k++)
    {
        all[k] = 0;
    }
    eights.fill(0, head / 8, tail / 8);
    for (let k = tail; k < end; k++)
    {
        all[k] = 0;
    }
}
