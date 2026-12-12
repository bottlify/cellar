/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest side of the words' contract (docs/words.md) as a translator emits
 * it: a wasm module built here byte by byte, each function the instruction
 * sequence the contract gives a guest, every guest `mov` of a shared word an
 * `i32.atomic.load` or `i32.atomic.store`, every locked instruction its
 * `i32.atomic.rmw.*`. The gates run it in workers racing JS host code
 * (`words.itest.js`), so the contract is tested as code that is not JS.
 */

/** @param {number} n */
const leb = n=>{
    const out = [];
    for (; n >= 0x80; n >>>= 7)
    {
        out.push((n & 0x7f) | 0x80);
    }
    out.push(n);
    return out;
};
/** @param {number[][]} items */
const vec = items=>[...leb(items.length), ...items.flat()];
/** @param {number} id @param {number[]} bytes */
const section = (id, bytes)=>[id, ...leb(bytes.length), ...bytes];
/** @param {string} name */
const text = name=>[...leb(name.length), ...new TextEncoder().encode(name)];

const I32 = 0x7f;
const get = (/** @type {number} */ i)=>[0x20, ...leb(i)];
const END = [0x0b];
/** The atomics, alignment 4: a guest `mov` load and store of a shared word, and the locked instructions. */
const ATOMIC_LOAD = [0xfe, 0x10, 2, 0];
const ATOMIC_STORE = [0xfe, 0x17, 2, 0];
const RMW_AND = [0xfe, 0x2c, 2, 0];
const RMW_OR = [0xfe, 0x33, 2, 0];
const RMW_XCHG = [0xfe, 0x41, 2, 0];
const RMW_CMPXCHG = [0xfe, 0x48, 2, 0];

/** The module's own functions, exported by these names in this order. */
const OWN = ['load', 'store', 'or', 'and', 'xchg', 'cmpxchg'];

/**
 * The bytes of the guest module.
 *
 */
export function guestBytes(){
    const types = [
        [0x60, 0, 0], // 0: () -> ()
        [0x60, 1, I32, 0], // 1: (i32) -> ()
        [0x60, 1, I32, 1, I32], // 2: (i32) -> i32
        [0x60, 3, I32, I32, I32, 0], // 3: (i32 i32 i32) -> ()
        [0x60, 2, I32, I32, 0], // 4: (i32 i32) -> ()
        [0x60, 2, I32, I32, 1, I32], // 5: (i32 i32) -> i32
        [0x60, 3, I32, I32, I32, 1, I32], // 6: (i32 i32 i32) -> i32
    ];
    /** @type {Record<string, [number, number[], number[]]>} by name: type, locals, code */
    const functions = {
        load: [2, [], [...get(0), ...ATOMIC_LOAD]],
        store: [4, [], [...get(0), ...get(1), ...ATOMIC_STORE]],
        or: [5, [], [...get(0), ...get(1), ...RMW_OR]],
        and: [5, [], [...get(0), ...get(1), ...RMW_AND]],
        xchg: [5, [], [...get(0), ...get(1), ...RMW_XCHG]],
        cmpxchg: [6, [], [...get(0), ...get(1), ...get(2), ...RMW_CMPXCHG]],
    };
    const own = OWN.map(name=>functions[name]);
    const bodies = own.map(([, locals, code])=>{
        const fn = [...(locals.length === 0 ? [0] : locals), ...code, ...END];
        return [...leb(fn.length), ...fn];
    });
    return new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        ...section(1, vec(types)),
        ...section(2, vec([[...text('m'), ...text('mem'), 0x02, 0x03, ...leb(1),
            ...leb(65536)]])),
        ...section(3, vec(own.map(([type])=>leb(type)))),
        ...section(7, vec(OWN.map((name, i)=>[...text(name), 0x00, ...leb(i)]))),
        ...section(10, vec(bodies)),
    ]);
}

/**
 * The guest's functions over `memory`.
 *
 * @typedef {{ load: (at: number) => number, store: (at: number, value: number) => void,
 *     or: (at: number, value: number) => number, and: (at: number, value: number) => number,
 *     xchg: (at: number, value: number) => number,
 *     cmpxchg: (at: number, expected: number, value: number) => number }} Guest
 * @param {WebAssembly.Memory} memory
 * @returns {Guest}
 */
export function guestOf(memory){
    return /** @type {Guest} */ (/** @type {unknown} */ (new WebAssembly.Instance(
        new WebAssembly.Module(guestBytes()), { m: { mem: memory } }).exports));
}
