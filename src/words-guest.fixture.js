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
 * `i32.atomic.rmw.*`. The host's halves are its imports, the traps a guest
 * calls: `contended` (a take that found the lock held), `wakeOne` (a release
 * that found it 2). The gates run it in workers racing JS host code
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
/** @param {number} n */
const sleb = n=>{
    const out = [];
    for (n |= 0; ;)
    {
        const byte = n & 0x7f;
        n >>= 7;
        if (n === 0 && (byte & 0x40) === 0 || n === -1 && (byte & 0x40) !== 0)
        {
            out.push(byte);
            return out;
        }
        out.push(byte | 0x80);
    }
};
/** @param {number[][]} items */
const vec = items=>[...leb(items.length), ...items.flat()];
/** @param {number} id @param {number[]} bytes */
const section = (id, bytes)=>[id, ...leb(bytes.length), ...bytes];
/** @param {string} name */
const text = name=>[...leb(name.length), ...new TextEncoder().encode(name)];

const I32 = 0x7f;
const get = (/** @type {number} */ i)=>[0x20, ...leb(i)];
const set = (/** @type {number} */ i)=>[0x21, ...leb(i)];
const c = (/** @type {number} */ n)=>[0x41, ...sleb(n)];
const call = (/** @type {number} */ f)=>[0x10, ...leb(f)];
const ADD = [0x6a];
const SUB = [0x6b];
const EQZ = [0x45];
const EQ = [0x46];
const IF = [0x04, 0x40];
const BLOCK = [0x02, 0x40];
const LOOP = [0x03, 0x40];
const END = [0x0b];
const br = (/** @type {number} */ depth)=>[0x0c, ...leb(depth)];
const brIf = (/** @type {number} */ depth)=>[0x0d, ...leb(depth)];
/** A plain load and store of a word, `offset` past the address: a record's body. */
const load = (offset = 0)=>[0x28, 2, ...leb(offset)];
const store = (offset = 0)=>[0x36, 2, ...leb(offset)];
/** The atomics, alignment 4: a guest `mov` load and store of a shared word, and the locked instructions. */
const ATOMIC_LOAD = [0xfe, 0x10, 2, 0];
const ATOMIC_STORE = [0xfe, 0x17, 2, 0];
const RMW_AND = [0xfe, 0x2c, 2, 0];
const RMW_OR = [0xfe, 0x33, 2, 0];
const RMW_XCHG = [0xfe, 0x41, 2, 0];
const RMW_CMPXCHG = [0xfe, 0x48, 2, 0];

/**
 * The traps, imported in this order, each its name and type: a call's index is
 * its place here, and a function of the module's own comes after them all.
 */
const TRAPS = [['contended', 0], ['wakeOne', 0]];
/** The module's own functions, exported by these names in this order. */
const OWN = ['load', 'store', 'or', 'and', 'xchg', 'cmpxchg', 'take', 'release', 'section'];
/** The index a call names: a trap's, or one of the module's own. @param {string} name */
const callOf = name=>call(OWN.includes(name) ? TRAPS.length + OWN.indexOf(name)
    : TRAPS.findIndex(([trap])=>trap === name));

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
    const imports = [...TRAPS.map(([name, type])=>[...text('h'), ...text(String(name)), 0x00,
        /** @type {number} */ (type)]),
    [...text('m'), ...text('mem'), 0x02, 0x03, ...leb(1), ...leb(65536)]];
    // take(lock): mov eax, 1 / xchg [lock], eax / test eax, eax / jnz contended
    const take = [...get(0), ...c(1), ...RMW_XCHG, ...IF, ...callOf('contended'), ...END];
    // release(lock): xor eax, eax / xchg [lock], eax / cmp eax, 2 / je wakeOne
    const release = [...get(0), ...c(0), ...RMW_XCHG, ...c(2), ...EQ, ...IF, ...callOf('wakeOne'),
        ...END];
    // section(lock, counter, n): n times the lock taken, a plain increment, the lock given back.
    const sectionLoop = [...BLOCK, ...LOOP,
        ...get(2), ...EQZ, ...brIf(1),
        ...get(0), ...callOf('take'),
        ...get(1), ...get(1), ...load(), ...c(1), ...ADD, ...store(),
        ...get(0), ...callOf('release'),
        ...get(2), ...c(1), ...SUB, ...set(2),
        ...br(0), ...END, ...END];
    /** @type {Record<string, [number, number[], number[]]>} by name: type, locals, code */
    const functions = {
        load: [2, [], [...get(0), ...ATOMIC_LOAD]],
        store: [4, [], [...get(0), ...get(1), ...ATOMIC_STORE]],
        or: [5, [], [...get(0), ...get(1), ...RMW_OR]],
        and: [5, [], [...get(0), ...get(1), ...RMW_AND]],
        xchg: [5, [], [...get(0), ...get(1), ...RMW_XCHG]],
        cmpxchg: [6, [], [...get(0), ...get(1), ...get(2), ...RMW_CMPXCHG]],
        take: [1, [], take],
        release: [1, [], release],
        section: [3, [], sectionLoop],
    };
    const own = OWN.map(name=>functions[name]);
    const bodies = own.map(([, locals, code])=>{
        const fn = [...(locals.length === 0 ? [0] : locals), ...code, ...END];
        return [...leb(fn.length), ...fn];
    });
    return new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        ...section(1, vec(types)),
        ...section(2, vec(imports)),
        ...section(3, vec(own.map(([type])=>leb(type)))),
        ...section(7, vec(OWN.map((name, i)=>[...text(name), 0x00, ...leb(TRAPS.length + i)]))),
        ...section(10, vec(bodies)),
    ]);
}

/**
 * The guest's functions over `memory`, its traps the host's `traps`.
 *
 * @typedef {{ contended: () => void, wakeOne: () => void }} Traps
 * @typedef {{ take: (lock: number) => void, release: (lock: number) => void,
 *     section: (lock: number, counter: number, n: number) => void,
 *     load: (at: number) => number, store: (at: number, value: number) => void,
 *     or: (at: number, value: number) => number, and: (at: number, value: number) => number,
 *     xchg: (at: number, value: number) => number,
 *     cmpxchg: (at: number, expected: number, value: number) => number }} Guest
 * @param {WebAssembly.Memory} memory @param {Partial<Traps>} traps
 * @returns {Guest}
 */
export function guestOf(memory, traps){
    const refused = (/** @type {string} */ name)=>()=>{
        throw new Error(`guest: the trap ${name} was not given`);
    };
    const h = Object.fromEntries(TRAPS.map(([name])=>[name,
        traps[/** @type {keyof Traps} */ (name)] ?? refused(String(name))]));
    return /** @type {Guest} */ (/** @type {unknown} */ (new WebAssembly.Instance(
        new WebAssembly.Module(guestBytes()), { m: { mem: memory }, h }).exports));
}
