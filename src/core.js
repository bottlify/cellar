/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The walks written in Rust (`rust/`), compiled once and opened once a memory of this thread's:
 * they go over the very words the JavaScript beside them does, which is what they are tested
 * against. Off unless a host turns them on (`useCore`), for what is opened from then on.
 */

import { MODULE_BASE64 } from './core-wasm.js';
import { isShared, memoryKind } from './memory64.js';

/** @typedef {{ to_own: (directory: number, frame: number, end: number) => number }} Core */

let isOn = false;
/** @type {WebAssembly.Module | null} */
let compiled = null;
/** @type {WeakMap<object, Core>} */
const opened = new WeakMap();

/** @param {boolean} on */
export const useCore = on=>{
    isOn = on;
};

/**
 * The walks over `memory`, or null: turned off, or a memory they do not address - a buffer alone,
 * or one of 64-bit addresses. An address past 2 GiB comes back below zero, and none does.
 *
 * @param {object} memory @returns {Core | null}
 */
export function coreOver(memory){
    if (!isOn || !(memory instanceof WebAssembly.Memory) || memoryKind(memory) === 'i64'
        || !isShared(memory.buffer))
    {
        return null;
    }
    let core = opened.get(memory);
    if (core === undefined)
    {
        compiled ??= new WebAssembly.Module(Uint8Array.from(atob(MODULE_BASE64),
            letter=>letter.charCodeAt(0)));
        core = /** @type {Core} */ (/** @type {unknown} */ (new WebAssembly.Instance(compiled,
            { env: { memory } }).exports));
        opened.set(memory, core);
    }
    return core;
}
