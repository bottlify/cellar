/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * memory64 - the one place memory is made (`newMemory`, `newBuffer`: a refusal is
 * Cellar's RangeError) and a memory's kind chosen and its growth made: one whose
 * `most` passes 4 GiB is a memory64 (`address: 'i64'`, its sizes and growth
 * BigInts), any other a memory32. The kind follows from how
 * much the host asks for and nothing else, and is recorded with the memory where
 * it is made (`newMemory`) or, on another thread, where it is opened with the
 * kind its maker wrote down (`adoptMemory`): nothing here looks at a memory to
 * guess it.
 *
 * Engines, measured 2026-12-06: Node 24 (V8 13.6) and Chrome 158 make a shared
 * memory64 of up to 262 144 pages (16 GiB), the standard API with BigInt sizes;
 * views, `subarray`, `DataView` and Atomics, `wait` and `notify` included,
 * work at offsets past 4 GiB, and a reservation costs no resident memory until
 * its pages are touched. A memory32 is up to 65 536 pages (4 GiB) on every
 * engine with shared memory.
 */

/** The most bytes a memory32 holds: 65 536 pages. */
export const MEMORY32_MOST = 2 ** 32;
/** The most bytes a memory64 holds on the engines measured: 262 144 pages, 16 GiB. */
export const MEMORY64_MOST = 2 ** 34;
const PAGE = 65536;

/** @typedef {'i32' | 'i64'} MemoryKind */

/**
 * Each memory's kind, as made or adopted on this thread.
 *
 * @type {WeakMap<WebAssembly.Memory, MemoryKind>}
 */
const kinds = new WeakMap();

/**
 * A memory of `bytes` now and `most` at most (whole 64 KiB pages), shared unless
 * `shared` is false: refused past 16 GiB, as a memory64 on an engine without
 * one, or with no room (`ulimit -v`), `refused`'s RangeError.
 *
 * @param {{ bytes: number, most: number, shared?: boolean }} sizes
 * @returns {{ memory: WebAssembly.Memory, kind: MemoryKind }}
 */
export function newMemory({ bytes, most, shared = true }){
    if (!(Number.isInteger(bytes) && Number.isInteger(most) && bytes >= 0 && most >= bytes
        && bytes % PAGE === 0 && most % PAGE === 0 && most > 0))
    {
        throw new RangeError(`memory: ${bytes} bytes, ${most} at most: whole 64 KiB pages,`
            + ' the most no less than the first');
    }
    const kind = most > MEMORY32_MOST ? 'i64' : 'i32';
    if (most > MEMORY64_MOST)
    {
        throw new RangeError(`memory: ${most} bytes at most, past the ${MEMORY64_MOST} a`
            + ' memory64 holds on Node 24 and Chrome');
    }
    /** @type {WebAssembly.Memory} */
    let memory;
    try
    {
        memory = kind === 'i64'
            ? new WebAssembly.Memory(/** @type {any} */ ({ address: 'i64',
                initial: BigInt(bytes / PAGE), maximum: BigInt(most / PAGE), shared }))
            : new WebAssembly.Memory({ initial: bytes / PAGE, maximum: most / PAGE, shared });
    }
    catch (e){
        // An engine with no memory64 drops the descriptor's `address` and refuses a
        // memory32's maximum past 65 536 pages: said here with the rule.
        const rule = kind === 'i64' ? `a memory64 is needed past ${MEMORY32_MOST} bytes; Node 24`
            + ` and Chrome take up to ${MEMORY64_MOST}` : `a memory32 holds up to ${MEMORY32_MOST}`;
        throw refused(`${shared ? 'shared ' : ''}${kind === 'i64' ? 'memory64' : 'memory32'} of`
            + ` ${bytes} bytes, ${most} at most (${rule})`, e);
    }
    kinds.set(memory, kind);
    return { memory, kind };
}

/** The engine's refusal `e` of `what`: Cellar's RangeError, `e` its cause. @param {string} what @param {unknown} e */
const refused = (what, e)=>new RangeError(`memory: this engine made no ${what}:`
    + ` ${e instanceof Error ? e.message : e}`, { cause: e });

/**
 * A buffer of `bytes`, shared unless `shared` is false; refused, `refused`'s.
 *
 * @param {number} bytes @param {boolean} [shared]
 * @returns {SharedArrayBuffer}  typed as shared: a plain one is read the same way
 */
export function newBuffer(bytes, shared = true){
    try
    {
        return /** @type {SharedArrayBuffer} */ (shared ? new SharedArrayBuffer(bytes)
            : new ArrayBuffer(bytes));
    }
    catch (e){
        throw refused(`${shared ? 'SharedArrayBuffer' : 'ArrayBuffer'} of ${bytes} bytes`, e);
    }
}

/**
 * A memory another thread made, its kind as its maker wrote it down: recorded
 * on this thread, so it grows as its kind does.
 *
 * @param {WebAssembly.Memory} memory @param {MemoryKind} kind
 */
export function adoptMemory(memory, kind){
    if (kind !== 'i32' && kind !== 'i64')
    {
        throw new RangeError(`memory: a kind of ${kind}`);
    }
    kinds.set(memory, kind);
}

/**
 * Whether `buffer` is a `SharedArrayBuffer`: false, never a `ReferenceError`,
 * where the host has none (a page not cross-origin isolated).
 *
 * @param {unknown} buffer @returns {buffer is SharedArrayBuffer}
 */
export const isShared = buffer=>typeof SharedArrayBuffer === 'function'
    && buffer instanceof SharedArrayBuffer;

/**
 * `memory`'s kind on this thread: as made or adopted here; a memory neither is a
 * memory32, as every memory made before memory64 was.
 *
 * @param {WebAssembly.Memory} memory @returns {MemoryKind}
 */
export const memoryKind = memory=>kinds.get(memory) ?? 'i32';

/**
 * Grows `memory` by `pages` pages, as its kind takes the count.
 *
 * @param {WebAssembly.Memory} memory @param {number} pages
 */
export function growMemory(memory, pages){
    if (memoryKind(memory) === 'i64')
    {
        memory.grow(/** @type {any} */ (BigInt(pages)));
    }
    else
    {
        memory.grow(pages);
    }
}
