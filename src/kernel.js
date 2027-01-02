/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The crate (`rust/`) as this thread calls it: compiled once for each width of address, and opened
 * once for each memory, whose words it works on. It keeps nothing of its own in between.
 */

import { KERNEL_32, KERNEL_64 } from './kernel-wasm.js';
import { movedBy } from './bytes.js';
import { isShared, memoryKind } from './memory64.js';

/**
 * What it exports (`rust/src/exports.rs`): lists by their first word and largest order, offsets and
 * lengths in bytes, answers in grains.
 *
 * @typedef {Object} Kernel
 * @property {(at: number, top: number) => void} buddy_fresh
 * @property {(at: number, top: number, into: number, wider: number) => void} buddy_grown
 * @property {(at: number, top: number, length: number, below: number, owner: number) => number}
 *     buddy_place
 * @property {(at: number, top: number, offset: number, length: number, owner: number) => number}
 *     buddy_place_at
 * @property {(at: number, top: number, offset: number, length: number, below: number) => number}
 *     buddy_grow
 * @property {(at: number, top: number, offset: number, length: number) => number} buddy_give
 * @property {(at: number, top: number, from: number, span: number) => number} buddy_first_in
 * @property {(at: number, top: number, body: number, to: number) => number} buddy_body_after
 * @property {(at: number, top: number, from: number) => number} buddy_body_from
 * @property {(at: number, top: number) => number} buddy_end
 * @property {(at: number, top: number, offset: number) => number} buddy_mark
 * @property {(at: number, top: number, offset: number, span: number) => number} buddy_bare
 * @property {(at: number, top: number, unit: number, below: number) => number} buddy_withdraw
 * @property {(at: number, top: number, offset: number, unit: number) => number} buddy_withdraw_at
 * @property {(at: number, top: number, offset: number) => number} buddy_restore
 * @property {(at: number, top: number, length: number, span: number, below: number,
 *     past: number) => number} buddy_formable
 * @property {(at: number, top: number, unit: number, below: number) => number} buddy_free_spans
 * @property {(at: number, top: number, order: number, block: number) => number} buddy_free_after
 * @property {(at: number, top: number, length: number, unit: number, below: number,
 *     except: number, to: number) => number} buddy_place_in_hole
 * @property {(at: number, top: number, below: number) => number} buddy_largest
 * @property {(at: number, top: number, grain: number, owner: number) => void} buddy_own
 * @property {(at: number, top: number, grain: number) => number} buddy_owner_of
 * @property {(at: number, top: number, grain: number) => number} buddy_length_of
 * @property {(at: number, top: number) => number} buddy_bodies
 * @property {(at: number, top: number) => number} buddy_used
 * @property {(at: number, top: number) => number} buddy_asked
 * @property {(at: number, top: number) => number} buddy_freed
 * @property {(at: number, top: number) => void} buddy_weighed
 * @property {(root: number, id: number, nameAt: number, nameLength: number,
 *     epoch: number) => number} cache_enter
 * @property {(root: number, id: number) => void} cache_leave
 * @property {(to: number, from: number, count: number, past: number) => void} memory_copy
 * @property {(at: number, count: number, past: number) => void} memory_zero
 * @property {(told: number, first: number, count: number) => number} space_pin
 * @property {(told: number, first: number, count: number, epoch: number) => number} space_unpin
 * @property {(data: number, bytes: number, head: number, from: number) => number} tape_whole
 * @property {(data: number, bytes: number, head: number, marks: number, slack: number,
 *     to: number) => number} tape_done
 * @property {(data: number, bytes: number, head: number, marks: number, slack: number,
 *     limit: number, to: number) => number} tape_turn
 * @property {(data: number, marks: number, from: number, to: number) => void} tape_read_through
 * @property {(head: number, marks: number) => number} tape_now
 * @property {(bytes: number, marks: number, place: number) => number} tape_passed
 */

/**
 * A width's module once asked for: null where the page lets none be compiled.
 *
 * @type {Partial<Record<import('./memory64.js').MemoryKind, WebAssembly.Module | null>>}
 */
const compiled = {};
/** @type {WeakMap<WebAssembly.Memory, Kernel>} */
const opened = new WeakMap();

/** @param {import('./memory64.js').MemoryKind} kind */
const compile = kind=>{
    const bytes = Uint8Array.from(atob(kind === 'i64' ? KERNEL_64 : KERNEL_32),
        letter=>letter.charCodeAt(0));
    try
    {
        return new WebAssembly.Module(bytes);
    }
    catch {
        // A page's policy may allow no compilation, and ran with none before there was a crate.
        return null;
    }
};

/** @param {WebAssembly.Memory} memory */
const open = memory=>{
    const kind = memoryKind(memory);
    const module = compiled[kind] === undefined ? compiled[kind] = compile(kind) : compiled[kind];
    if (module === null)
    {
        return null;
    }
    const kernel = /** @type {Kernel} */ (/** @type {unknown} */ (
        new WebAssembly.Instance(module, { env: { memory } }).exports));
    opened.set(memory, kernel);
    movedBy(memory, kernel);
    return kernel;
};

/**
 * The crate over `memory`, or null where it does not reach: a buffer alone, a memory of one
 * thread's, or a page whose policy lets no WebAssembly be compiled.
 *
 * @param {object} memory @returns {Kernel | null}
 */
export const kernelOver = memory=>(!(memory instanceof WebAssembly.Memory)
    || !isShared(memory.buffer) ? null : opened.get(memory) ?? open(memory));
