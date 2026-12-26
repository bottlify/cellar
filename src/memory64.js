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
 * kind its maker wrote down (`adoptMemory`). A shared one that came by a message, with no
 * kind written down here, is asked: what it takes a growth by says it for sure (`askedKind`).
 *
 * How large a memory64 may be is the engine's to say, not Cellar's: a memory is
 * asked for at the size the host wants, and an engine's refusal is said in its
 * own words, which name its bound. Measured 2026-12-13: Node 24 (V8 13.6) makes a
 * shared memory64 of up to 262 144 pages (16 GiB) and refuses one more ("value
 * 262145 is above the upper bound 262144"), whatever `--wasm-max-mem-pages`
 * says, as Node 26 and Chrome 158 did on 2026-12-06; views, `subarray`,
 * `DataView` and Atomics, `wait` and `notify` included, work at offsets past 4
 * GiB, and a reservation costs no resident memory until its pages are touched.
 * A memory32 is up to 65 536 pages (4 GiB), the standard's own bound.
 */

/** The most bytes a memory32 holds: 65 536 pages. */
export const MEMORY32_MOST = 2 ** 32;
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
 * `shared` is false: refused past the most this engine makes, as a memory64 on
 * an engine without one, or with no room (`ulimit -v`), `refused`'s RangeError
 * with the engine's own words.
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
        // memory32's maximum past 65 536 pages; one with it refuses past its own bound,
        // which its words name: said here with the rule.
        const rule = kind === 'i64' ? `a memory64 is needed past ${MEMORY32_MOST} bytes, up to`
            + ' the most this engine makes' : `a memory32 holds up to ${MEMORY32_MOST}`;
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
 * The kind of a memory made or adopted nowhere on this thread, asked of it once: a memory64 takes
 * a growth by a BigInt alone, and refuses a number before anything is done. Only of a shared one:
 * a growth by nothing detaches the buffer of any other, a memory32 as every one before memory64.
 *
 * @param {WebAssembly.Memory} memory @returns {MemoryKind}
 */
const askedKind = memory=>{
    if (!(memory instanceof WebAssembly.Memory && isShared(memory.buffer)))
    {
        return 'i32';
    }
    /** @type {MemoryKind} */
    let kind = 'i32';
    try
    {
        memory.grow(0);
    }
    catch (e){
        if (!(e instanceof TypeError))
        {
            throw e;
        }
        kind = 'i64';
    }
    kinds.set(memory, kind);
    return kind;
};

/**
 * `memory`'s kind on this thread: as made or adopted here, else as it says itself (`askedKind`).
 *
 * @param {WebAssembly.Memory} memory @returns {MemoryKind}
 */
export const memoryKind = memory=>kinds.get(memory) ?? askedKind(memory);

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
