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
 * `i32.atomic.rmw.*`, a record's body plain `i32.store`s. The host's halves
 * are its imports, the traps a guest calls: `contended` (a take that found
 * the lock held), `wakeOne` (a release that found it 2), `room` (a
 * reservation that found no room), `wakeReader` (a publish that found the
 * reader asleep). The gates run it in workers racing JS host code
 * (`words.itest.js`, the ordering gate), so the contract is tested as code
 * that is not JS.
 */

import { openWritersRing } from './words.js';

/** The guest publishes a record's length after its body: a mutant puts it before. */
const PUBLISH_FIRST = false;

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
const MUL = [0x6c];
const AND = [0x71];
const XOR = [0x73];
const EQZ = [0x45];
const EQ = [0x46];
const NE = [0x47];
const LT_U = [0x49];
const GT_U = [0x4b];
const GE_U = [0x4f];
const SELECT = [0x1b];
const DROP = [0x1a];
const IF = [0x04, 0x40];
const BLOCK = [0x02, 0x40];
const LOOP = [0x03, 0x40];
const END = [0x0b];
const RETURN = [0x0f];
const UNREACHABLE = [0x00];
const br = (/** @type {number} */ depth)=>[0x0c, ...leb(depth)];
const brIf = (/** @type {number} */ depth)=>[0x0d, ...leb(depth)];
/** A plain load and store of a word, `offset` past the address: a record's body. */
const load = (offset = 0)=>[0x28, 2, ...leb(offset)];
const store = (offset = 0)=>[0x36, 2, ...leb(offset)];
/** The atomics, alignment 4: a guest `mov` load and store of a shared word, and the locked instructions. */
const ATOMIC_LOAD = [0xfe, 0x10, 2, 0];
const ATOMIC_STORE = [0xfe, 0x17, 2, 0];
const RMW_ADD = [0xfe, 0x1e, 2, 0];
const RMW_AND = [0xfe, 0x2c, 2, 0];
const RMW_OR = [0xfe, 0x33, 2, 0];
const RMW_XCHG = [0xfe, 0x41, 2, 0];
const RMW_CMPXCHG = [0xfe, 0x48, 2, 0];

/**
 * The traps, imported in this order, each its name and type: a call's index is
 * its place here, and a function of the module's own comes after them all.
 */
const TRAPS = [['contended', 0], ['wakeOne', 0], ['room', 2], ['wakeReader', 0]];
/** The module's own functions, exported by these names in this order. */
const OWN = ['load', 'store', 'or', 'and', 'xchg', 'cmpxchg', 'take', 'release', 'section',
    'write', 'add'];
/** The index a call names: a trap's, or one of the module's own. @param {string} name */
const callOf = name=>call(OWN.includes(name) ? TRAPS.length + OWN.indexOf(name)
    : TRAPS.findIndex(([trap])=>trap === name));

/**
 * A body's words keep below bit 30, as a length does: a word of an old record
 * read where a length word should be (`ordering.cases.fixture.js`, the ring's
 * stale bytes) is never the ring's WRAP nor flagged abandoned, which the
 * reader would pass over unseen, so it is handed to `take` and found wrong.
 */
const BODY_BITS = 0x3fffffff;
/** A body of the words' mix: word `k` of the record tagged `tag`. @param {number} tag @param {number} k */
export const mixOf = (tag, k)=>Math.imul(tag ^ k, 0x9e3779b1 | 0) & BODY_BITS;

/**
 * The bytes of the guest module.
 *
 * @param {{ publishFirst?: boolean }} [options]
 */
export function guestBytes({ publishFirst = PUBLISH_FIRST } = {}){
    const types = [
        [0x60, 0, 0], // 0: () -> ()
        [0x60, 1, I32, 0], // 1: (i32) -> ()
        [0x60, 1, I32, 1, I32], // 2: (i32) -> i32
        [0x60, 3, I32, I32, I32, 0], // 3: (i32 i32 i32) -> ()
        [0x60, 8, I32, I32, I32, I32, I32, I32, I32, I32, 1, I32], // 4: (i32 x8) -> i32
        [0x60, 2, I32, I32, 0], // 5: (i32 i32) -> ()
        [0x60, 2, I32, I32, 1, I32], // 6: (i32 i32) -> i32
        [0x60, 3, I32, I32, I32, 1, I32], // 7: (i32 i32 i32) -> i32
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
    // write(read, reserved, closed, sleeps, data, capacity, length, tag) -> 0, -1 closed, -2 no
    // room in time. Locals: 8 r, 9 w, 10 need, 11 skip, 12 at, 13 k, 14 tail.
    const [R, W, NEED, SKIP, AT, K, TAIL] = [8, 9, 10, 11, 12, 13, 14];
    const publish = [...get(AT), ...get(6), ...RMW_XCHG, ...DROP];
    const body = [
        // word 0: the count at the record's head; word 1: its tag; the rest the mix.
        ...get(AT), ...get(W), ...get(SKIP), ...ADD, ...store(4),
        ...get(AT), ...get(7), ...store(8),
        ...c(2), ...set(K),
        ...BLOCK, ...LOOP,
        ...get(K), ...c(4), ...MUL, ...get(6), ...GE_U, ...brIf(1),
        ...get(AT), ...get(K), ...c(4), ...MUL, ...ADD,
        ...get(7), ...get(K), ...XOR, ...c(0x9e3779b1 | 0), ...MUL, ...c(BODY_BITS), ...AND,
        ...store(4),
        ...get(K), ...c(1), ...ADD, ...set(K),
        ...br(0), ...END, ...END,
    ];
    const write = [
        // need = head + length rounded up to 4
        ...c(4), ...get(6), ...c(3), ...ADD, ...c(-4), ...AND, ...ADD, ...set(NEED),
        ...LOOP,
        // mov eax, [closed] / test / jnz: closed
        ...get(2), ...ATOMIC_LOAD, ...IF, ...c(-1), ...RETURN, ...END,
        // mov r, [read] first, then mov w, [reserved]
        ...get(0), ...ATOMIC_LOAD, ...set(R),
        ...get(1), ...ATOMIC_LOAD, ...set(W),
        // tail = capacity - (w & mask); skip = tail < need ? tail : 0
        ...get(5), ...get(W), ...get(5), ...c(1), ...SUB, ...AND, ...SUB, ...set(TAIL),
        ...get(TAIL), ...c(0), ...get(TAIL), ...get(NEED), ...LT_U, ...SELECT, ...set(SKIP),
        // no room: the host's room trap, then again
        ...get(W), ...get(R), ...SUB, ...get(SKIP), ...ADD, ...get(NEED), ...ADD, ...get(5),
        ...GT_U, ...IF,
        ...get(6), ...callOf('room'), ...EQZ, ...IF, ...c(-2), ...RETURN, ...END,
        ...br(1), ...END,
        // lock cmpxchg [reserved], w + skip + need (eax = w); jnz: again
        ...get(1), ...get(W), ...get(W), ...get(SKIP), ...ADD, ...get(NEED), ...ADD,
        ...RMW_CMPXCHG, ...get(W), ...NE, ...brIf(0),
        // the tail skipped: mov dword [data + (w & mask)], WRAP
        ...get(SKIP), ...IF, ...get(4), ...get(W), ...get(5), ...c(1), ...SUB, ...AND, ...ADD,
        ...c(-1), ...ATOMIC_STORE, ...END,
        // at = data + ((w + skip) & mask)
        ...get(4), ...get(W), ...get(SKIP), ...ADD, ...get(5), ...c(1), ...SUB, ...AND, ...ADD,
        ...set(AT),
        // the body, then xchg [at], length; or, in the mutant, the length first
        ...(publishFirst ? [...publish, ...body] : [...body, ...publish]),
        // mov eax, [sleeps] / test / jnz: wake the reader
        ...get(3), ...ATOMIC_LOAD, ...IF, ...callOf('wakeReader'), ...END,
        ...c(0), ...RETURN,
        ...END,
        ...UNREACHABLE,
    ];
    /** @type {Record<string, [number, number[], number[]]>} by name: type, locals, code */
    const functions = {
        load: [2, [], [...get(0), ...ATOMIC_LOAD]],
        store: [5, [], [...get(0), ...get(1), ...ATOMIC_STORE]],
        or: [6, [], [...get(0), ...get(1), ...RMW_OR]],
        and: [6, [], [...get(0), ...get(1), ...RMW_AND]],
        xchg: [6, [], [...get(0), ...get(1), ...RMW_XCHG]],
        cmpxchg: [7, [], [...get(0), ...get(1), ...get(2), ...RMW_CMPXCHG]],
        take: [1, [], take],
        release: [1, [], release],
        section: [3, [], sectionLoop],
        write: [4, [1, 7, I32], write],
        // lock xadd [w], eax: the word before in eax
        add: [6, [], [...get(0), ...get(1), ...RMW_ADD]],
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
 * @typedef {{ contended: () => void, wakeOne: () => void, room: (length: number) => number,
 *     wakeReader: () => void }} Traps
 * @typedef {{ take: (lock: number) => void, release: (lock: number) => void,
 *     section: (lock: number, counter: number, n: number) => void,
 *     write: (read: number, reserved: number, closed: number, sleeps: number, data: number,
 *         capacity: number, length: number, tag: number) => number,
 *     load: (at: number) => number, store: (at: number, value: number) => void,
 *     or: (at: number, value: number) => number, and: (at: number, value: number) => number,
 *     xchg: (at: number, value: number) => number, add: (at: number, delta: number) => number,
 *     cmpxchg: (at: number, expected: number, value: number) => number }} Guest
 * @param {WebAssembly.Memory} memory @param {Partial<Traps>} traps
 * @param {{ publishFirst?: boolean }} [options]
 * @returns {Guest}
 */
export function guestOf(memory, traps, options){
    const refused = (/** @type {string} */ name)=>()=>{
        throw new Error(`guest: the trap ${name} was not given`);
    };
    const h = Object.fromEntries(TRAPS.map(([name])=>[name,
        traps[/** @type {keyof Traps} */ (name)] ?? refused(String(name))]));
    return /** @type {Guest} */ (/** @type {unknown} */ (new WebAssembly.Instance(
        new WebAssembly.Module(guestBytes(options)), { m: { mem: memory }, h }).exports));
}

/**
 * The record a writer writes, by its writer and sequence: its tag, and its
 * length in bytes (8 to 256, a multiple of 4: the count word, the tag, the mix).
 *
 * @param {number} writer @param {number} sequence
 */
export const recordOf = (writer, sequence)=>({ tag: (writer << 24) | (sequence & 0xffffff),
    length: 8 + 4 * (sequence % 63) });

/**
 * What a reader finds wrong in a record at the count `count`: its writer and
 * sequence where it is whole, else null.
 *
 * @param {Uint8Array} bytes @param {number} at @param {number} length @param {number} count
 */
export function checkRecord(bytes, at, length, count){
    if (length < 8 || length % 4 !== 0 || at + length > bytes.length)
    {
        return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset + at, length);
    const tag = view.getInt32(4, true);
    const writer = tag >>> 24;
    const sequence = tag & 0xffffff;
    if (view.getInt32(0, true) !== (count | 0) || recordOf(writer, sequence).length !== length)
    {
        return null;
    }
    // From the last word, which its writer writes last: a reader that met a record
    // its writer had not finished finds it at once, not after racing it word by word.
    for (let k = length / 4 - 1; k >= 2; k--)
    {
        if (view.getInt32(4 * k, true) !== mixOf(tag, k))
        {
            return null;
        }
    }
    return { writer, sequence };
}

/**
 * One writer of a ring of many writers until `stopped()` or `most` records:
 * the guest's `write` in wasm (`guest`), or the JS writer's `reserve` and
 * `commit`, each record `recordOf(id, sequence)`; every `pauseEvery` records
 * it sleeps 1 ms, so the reader goes to sleep and must be woken. A guest
 * whose room trap found no room in 20 ms tries again, looking at `stopped`.
 *
 * @param {{ memory: WebAssembly.Memory, ring: import('./ring.js').RingMemory, id: number,
 *     guest: boolean, publishFirst?: boolean, pauseEvery?: number }} options
 * @param {() => boolean} stopped @param {number} [most]
 * @param {() => void} [begin]  called once it is set up, before its first record
 */
export function writing({ memory, ring: place, id, guest, publishFirst, pauseEvery = 0 }, stopped,
    most = Infinity, begin = ()=>{})
{
    const ring = openWritersRing(place);
    const { read, reserved, closed, bellSleeps, data, capacity } = ring.layout;
    const traps = { room: 0, wakeReader: 0 };
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const write = guest ? guestOf(memory, {
        room: length=>{
            traps.room++;
            return ring.waitRoom(length, 20) ? 1 : 0;
        },
        wakeReader: ()=>{
            traps.wakeReader++;
            ring.wakeReader();
        },
    }, { publishFirst }).write : null;
    let written = 0;
    begin();
    while (written < most && !stopped())
    {
        const { tag, length } = recordOf(id, written);
        if (write !== null)
        {
            const end = write(read, reserved, closed, bellSleeps, data, capacity, length, tag);
            if (end === -1)
            {
                break;
            }
            written += end === 0 ? 1 : 0;
        }
        else
        {
            const at = ring.reserve(length);
            if (at < 0)
            {
                traps.room++;
                ring.waitRoom(length, 20);
                continue;
            }
            const view = new DataView(ring.bytes.buffer, ring.bytes.byteOffset + at, length);
            view.setInt32(0, ring.reservedCount(), true);
            view.setInt32(4, tag, true);
            for (let k = 2; k < length / 4; k++)
            {
                view.setInt32(4 * k, mixOf(tag, k), true);
            }
            ring.commit();
            written++;
        }
        if (pauseEvery > 0 && written % pauseEvery === 0)
        {
            Atomics.wait(pause, 0, 0, 1);
        }
    }
    return { written, traps };
}

/**
 * The laps a reader counts a meeting with the writers' front only past: by
 * then a place a record's head can take that no lap wrote is one in the end's
 * last record or so that every lap skipped, so a meeting there, reading 0 with
 * the bytes uncleared as well, is rare, and the next is met elsewhere.
 */
export const FRONT_LAPS = 4;

/**
 * The one reader of a ring of many writers until `stopped()` or `most`
 * records: each checked whole (`checkRecord`) and next of its writer's
 * sequence, which with its count word says it was read in reservation order
 * and exactly once. Where none is ready it waits up to `timeoutMs`; a wait
 * that ended only by its deadline with a record ready is a wake lost. It ends
 * at the first record wrong or wake lost. With a
 * `timeoutMs` of 0 it never waits, and looks again at once: it meets a record
 * the moment its length is published, as a race for a tear wants.
 *
 * It counts the places it met the writers' front at past its `FRONT_LAPS`th
 * lap (`fronts`): a drain stopped at a length word 0, a record reserved and
 * not published or none reserved. Each such meeting reads a length word in
 * bytes an earlier lap wrote, so a reader that left them uncleared hands on
 * one of them as a record there, found wrong: at the first meeting, not by luck.
 *
 * @param {import('./ring.js').RingMemory} place
 * @param {{ writers: number, timeoutMs: number, most?: number }} options
 * @param {() => boolean} stopped @param {() => void} [begin]  as `writing`'s
 */
export function reading(place, { writers, timeoutMs, most = Infinity }, stopped,
    begin = ()=>{})
{
    const ring = openWritersRing(place);
    const next = new Array(writers).fill(0);
    let read = 0;
    let torn = 0;
    let disordered = 0;
    let waits = 0;
    let lostWakes = 0;
    let fronts = 0;
    // Bytes read, counted here: the ring's own count wraps at 2^32.
    let bytesRead = 0;
    let readCount = ring.readCount();
    // A front is met once at each place, however long the reader spins there;
    // a count is a multiple of 4, never -1.
    let frontAt = -1;
    /** @param {Uint8Array} bytes @param {number} at @param {number} length */
    const take = (bytes, at, length)=>{
        read++;
        const found = checkRecord(bytes, at, length, ring.readCount());
        if (found === null || found.writer >= writers)
        {
            torn++;
            return;
        }
        if (found.sequence !== (next[found.writer] & 0xffffff))
        {
            disordered++;
        }
        next[found.writer] = found.sequence + 1;
    };
    begin();
    // `read` and the counts of what went wrong move inside `take`: the first wrong
    // ends the read, as what follows a record misread, or a wake lost, says nothing.
    while (!stopped())
    {
        if (read >= most || torn + disordered + lostWakes > 0)
        {
            break;
        }
        const handed = ring.drainAt(take, 256);
        // A drain that handed a record wrong freed by its wrong length: no lap.
        if (torn + disordered === 0)
        {
            const now = ring.readCount();
            bytesRead += (now - readCount) >>> 0;
            readCount = now;
            if (handed < 256 && now !== frontAt && bytesRead >= FRONT_LAPS * ring.layout.capacity)
            {
                fronts++;
                frontAt = now;
            }
        }
        if (handed === 0 && timeoutMs > 0)
        {
            const began = performance.now();
            waits++;
            if (ring.wait(timeoutMs) && performance.now() - began >= timeoutMs)
            {
                lostWakes++;
            }
        }
    }
    return { read, torn, disordered, waits, lostWakes, perWriter: next, fronts,
        laps: Math.floor(bytesRead / ring.layout.capacity) };
}
