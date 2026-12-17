/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { decodeValue, encodeInto, encodeValue, unlend } from './codec.js';

/** @param {number} seed */
const random = seed=>()=>{
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/**
 * A value of every kind the codec carries, nested.
 *
 * @param {() => number} next @param {number} depth
 * @returns {any}
 */
const anyValue = (next, depth)=>{
    const pick = Math.floor(next() * (depth > 3 ? 8 : 10));
    switch (pick)
    {
        case 0: return undefined;
        case 1: return null;
        case 2: return next() < 0.5;
        case 3: return (next() * 2 ** 32 | 0);
        case 4: return [next() * 1e300, -0, NaN, Infinity, 2 ** 40, 0xffffffff][
            Math.floor(next() * 6)];
        case 5: return Array.from({ length: Math.floor(next() * 12) },
            ()=>String.fromCodePoint(Math.floor(next() * 0x2ffff))).join('')
            // A lone surrogate, as a wide string from a program may hold.
            + (next() < 0.3 ? String.fromCharCode(0xd800 + Math.floor(next() * 0x800)) : '');
        case 6: return Uint8Array.from({ length: Math.floor(next() * 40) },
            ()=>Math.floor(next() * 256));
        case 7: return '';
        case 8: return Array.from({ length: Math.floor(next() * 5) },
            ()=>anyValue(next, depth + 1));
        default: return Object.fromEntries(Array.from({ length: Math.floor(next() * 5) },
            (_, i)=>[`k${i}${Math.floor(next() * 9)}`, anyValue(next, depth + 1)]));
    }
};

test('a warmed writer returns a value longer than from in the spill range', ()=>{
    const value = new Uint8Array(9000).fill(42);
    const expected = encodeValue(value);
    encodeValue(new Uint8Array(16000));
    const arena = new Uint8Array(expected.length);
    let takes = 0;
    const encoded = encodeValue(value, 0, null, {
        from: 8192,
        take(bytes){
            assert.equal(bytes, arena.length);
            takes++;
            return arena;
        },
        give: ()=>assert.fail('the caller still owns the range'),
    });
    assert.equal(takes, 1);
    assert.equal(encoded.buffer, arena.buffer);
    assert.deepEqual(encoded, expected);
});

test('every value the codec carries comes back as it went', ()=>{
    const next = random(7);
    for (let round = 0; round < 2000; round++)
    {
        const value = anyValue(next, 0);
        assert.deepStrictEqual(decodeValue(encodeValue(value)), value);
    }
});

test('a byte array comes back a copy, whatever it was a view of', ()=>{
    const backing = Uint8Array.of(9, 1, 2, 3, 9);
    const encoded = encodeValue({ bytes: backing.subarray(1, 4) });
    const decoded = decodeValue(encoded);
    assert.deepEqual(decoded.bytes, Uint8Array.of(1, 2, 3));
    encoded.fill(0);
    assert.deepEqual(decoded.bytes, Uint8Array.of(1, 2, 3), 'not a view of the encoded bytes');
});

test('what cannot cross is refused when written, not mangled', ()=>{
    for (const value of [new WeakMap(), new Date(0), ()=>0, Symbol('s'), 1n, /x/,
        Object.create(null), new SharedArrayBuffer(8)])
    {
        assert.throws(()=>encodeValue({ value }), /cannot cross/);
    }
    assert.throws(()=>decodeValue(Uint8Array.of(4, 1, 0, 0, 0, 0)), /after the value/);
});

test('a value is read out of shared memory as a browser reads it, which decodes no shared view',
    async()=>{
        // A browser's TextDecoder refuses a view of a SharedArrayBuffer, and a
        // link's rings are one; Node's does not, so the browser's rule is
        // put in its place for this read.
        const Original = globalThis.TextDecoder;
        class BrowserDecoder extends Original {
            /** @param {any} [input] @param {any} [options] */
            decode(input, options){
                if (input?.buffer instanceof SharedArrayBuffer)
                {
                    throw new TypeError('The provided ArrayBufferView value must not be shared.');
                }
                return super.decode(input, options);
            }
        }
        globalThis.TextDecoder = BrowserDecoder;
        try
        {
            const { encodeValue: encode, decodeValue: decode } =
                await import(`./codec.js?browser=${Date.now()}`);
            const value = { name: 'C:\\App\\lithtech.exe', list: ['a', 'é', '\ud800'] };
            const plain = encode(value);
            const shared = new Uint8Array(new SharedArrayBuffer(plain.length + 8), 8);
            shared.set(plain);
            assert.deepEqual(decode(shared), value);
        }
        finally
        {
            globalThis.TextDecoder = Original;
        }
    });

test('a key named __proto__ comes back an own property, the prototype untouched, nested too',
    ()=>{
        const value = JSON.parse('{"__proto__": 1, "a": 2, "inner": {"__proto__": {"b": 3}}}');
        const back = decodeValue(encodeValue(value));
        assert.equal(Object.getPrototypeOf(back), Object.prototype);
        assert.deepEqual(Object.getOwnPropertyNames(back), ['__proto__', 'a', 'inner']);
        assert.equal(Object.getOwnPropertyDescriptor(back, '__proto__')?.value, 1);
        assert.equal(Object.getPrototypeOf(back.inner), Object.prototype);
        assert.deepEqual(Object.getOwnPropertyDescriptor(back.inner, '__proto__')?.value,
            { b: 3 });
        assert.equal(back.inner.b, undefined, 'the inner record is not its prototype');
        assert.deepEqual(encodeValue(back), encodeValue(value), 'the same bytes again');
    });

test('a length past the bytes left is a codec error, never a slice or an array it cannot hold',
    ()=>{
        /** @param {number} tag @param {number} length @param {number} [room] */
        const bytesOf = (tag, length, room = 3)=>{
            const bytes = new Uint8Array(5 + room);
            bytes[0] = tag;
            new DataView(bytes.buffer).setUint32(1, length, true);
            return bytes;
        };
        // STRING, UNITS, ARRAY, OBJECT, MAP, SET: one past what is left, and the largest.
        for (const [tag, unit] of [[6, 1], [10, 2], [8, 1], [9, 2], [13, 2], [14, 1]])
        {
            for (const length of [Math.floor(3 / unit) + 1, 0xffffffff])
            {
                assert.throws(()=>decodeValue(bytesOf(tag, length)),
                    (/** @type {Error} */ e)=>e.constructor === Error
                        && new RegExp(`^codec: tag ${tag} says \\d+ bytes at 5, and 3 are`
                            + ' left$').test(e.message), `tag ${tag}, length ${length}`);
            }
        }
        assert.throws(()=>decodeValue(new Uint8Array([4, 1, 2])), /tag 4 says 4 bytes at 1/);
        assert.throws(()=>decodeValue(new Uint8Array([5, 1])), /tag 5 says 8 bytes at 1/);
        assert.throws(()=>decodeValue(new Uint8Array([6, 1, 0])), /tag 6 says 4 bytes at 1/);
        assert.throws(()=>decodeValue(new Uint8Array([8, 1, 0, 0, 0])),
            /tag 8 says 1 bytes at 5, and 0 are left/);
        assert.throws(()=>decodeValue(new Uint8Array(0)), /the bytes end at 0/);
        // BYTES: its kind, then its length.
        assert.throws(()=>decodeValue(new Uint8Array([7, 0, 9, 0, 0, 0, 1])),
            /tag 7 says 9 bytes at 6, and 1 are left/);
    });

test('encodeInto writes the bytes encodeValue makes where it is given room, and says -1 for any'
    + ' room short of them; a value is read from a range where it lies', ()=>{
    const next = random(11);
    const shared = new Uint8Array(new SharedArrayBuffer(8192), 16, 4096);
    for (let round = 0; round < 300; round++)
    {
        const value = anyValue(next, 0);
        const bytes = encodeValue(value);
        for (let room = 0; room <= bytes.length + 1; room += room < bytes.length - 3 ? 7 : 1)
        {
            const written = encodeInto(value, shared, 5, 5 + room);
            assert.equal(written, room >= bytes.length ? bytes.length : -1,
                `${bytes.length} bytes into ${room}`);
            if (written >= 0)
            {
                assert.deepEqual(shared.subarray(5, 5 + written), bytes);
                assert.deepStrictEqual(decodeValue(shared, 5, 5 + written), value);
            }
        }
    }
    // Room left before a value, for a caller's own words.
    const headed = encodeValue([1, 'two'], 9);
    assert.deepEqual([...headed.subarray(0, 9)], [0, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert.deepStrictEqual(decodeValue(headed, 9), [1, 'two']);
    assert.throws(()=>encodeInto(new WeakMap(), shared, 0, 100), /cannot cross/);
    assert.throws(()=>decodeValue(headed, 9, headed.length - 1), /codec:/);
});

test('a byte-order mark is text like any other: a key or a string that starts with one comes'
    + ' back with it, never merged with the one without', ()=>{
    const value = { x: 1, '﻿x': 2, text: '﻿aé' };
    assert.deepEqual(decodeValue(encodeValue(value)), value);
});

test('a byte array decoded from a Node.js Buffer is its own copy: the input changed after does'
    + ' not change it', ()=>{
    const input = Buffer.from(encodeValue(Uint8Array.of(42, 43)));
    const got = decodeValue(input);
    input.fill(0);
    assert.deepEqual(got, Uint8Array.of(42, 43));
    assert.equal(Object.getPrototypeOf(got), Uint8Array.prototype);
});

test('a decode keeps nothing of its input: a large buffer read once, shared or not, is collected'
    + ' after', async()=>{
    const { Session } = await import('node:inspector/promises');
    const session = new Session();
    session.connect();
    try
    {
        for (const Buffer of [ArrayBuffer, SharedArrayBuffer])
        {
            const held = (()=>{
                const input = new Uint8Array(new Buffer(32 << 20));
                input.set(encodeValue(7));
                assert.equal(decodeValue(input, 0, encodeValue(7).length), 7);
                return new WeakRef(input.buffer);
            })();
            for (let k = 0; k < 3 && held.deref() !== undefined; k++)
            {
                await session.post('HeapProfiler.collectGarbage');
                await new Promise(resolve=>setImmediate(resolve));
            }
            assert.equal(held.deref(), undefined, `${Buffer.name}: the input still reachable`);
        }
    }
    finally
    {
        session.disconnect();
    }
});

test('a host with no shared memory encodes and decodes: nothing asks for SharedArrayBuffer by'
    + ' name', ()=>{
    const shared = Object.getOwnPropertyDescriptor(globalThis, 'SharedArrayBuffer');
    delete (/** @type {any} */ (globalThis)).SharedArrayBuffer;
    try
    {
        assert.equal(decodeValue(encodeValue('ok')), 'ok');
        assert.deepEqual(decodeValue(encodeValue({ text: 'd\u00e9j\u00e0', n: 1.5 })),
            { text: 'd\u00e9j\u00e0', n: 1.5 });
    }
    finally
    {
        Object.defineProperty(globalThis, 'SharedArrayBuffer', /** @type {PropertyDescriptor} */ (shared));
    }
});

/** A typed array of `Kind` and `count` items, of values of its own kind. @param {any} Kind @param {number} count */
const filled = (Kind, count)=>{
    const view = new Kind(count);
    for (let i = 0; i < count; i++)
    {
        view[i] = Kind === BigInt64Array ? BigInt(i) * -3n : Kind === BigUint64Array
            ? BigInt(i) * 2n ** 40n : Kind === Float32Array || Kind === Float64Array
                || Kind.name === 'Float16Array' ? i / 4 : i * 37;
    }
    return view;
};

test('every kind of typed array, a DataView and an ArrayBuffer come back as they went, of their'
    + ' own kind and memory, offsets and all', ()=>{
    const half = /** @type {any} */ (globalThis).Float16Array;
    const kinds = [Uint8Array, Int8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array,
        Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array,
        ...half === undefined ? [] : [half]];
    for (const Kind of kinds)
    {
        const whole = filled(Kind, 9);
        // A view a few items into a larger buffer: what crosses is the view.
        const view = new Kind(whole.buffer, Kind.BYTES_PER_ELEMENT * 2, 5);
        const back = decodeValue(encodeValue({ view }));
        assert.equal(back.view.constructor, Kind, Kind.name);
        assert.deepEqual(back.view, view, Kind.name);
        assert.notEqual(back.view.buffer, whole.buffer, `${Kind.name}: its own copy`);
    }
    const data = new DataView(Uint8Array.of(9, 1, 2, 3, 9).buffer, 1, 3);
    const backData = decodeValue(encodeValue(data));
    assert.ok(backData instanceof DataView);
    assert.deepEqual([backData.getUint8(0), backData.getUint8(2), backData.byteLength], [1, 3, 3]);
    const buffer = Uint8Array.of(4, 5, 6).buffer;
    const backBuffer = decodeValue(encodeValue([buffer]))[0];
    assert.ok(backBuffer instanceof ArrayBuffer && backBuffer !== buffer);
    assert.deepEqual(new Uint8Array(backBuffer), Uint8Array.of(4, 5, 6));
    assert.throws(()=>decodeValue(Uint8Array.of(7, 14, 2, 0, 0, 0, 1, 2)),
        /kind 14, 2 of them, read as no view this platform has/);
    assert.throws(()=>decodeValue(Uint8Array.of(7, 5, 3, 0, 0, 0, 1, 2, 3)), /kind 5, 3 of them/);
});

test('a Map and a Set keep their order and nest, in each other and in arrays and objects', ()=>{
    const inner = new Set([3, 'three', [3]]);
    const map = new Map(/** @type {[any, any][]} */ ([['b', 1], [2, inner],
        [null, new Map([['x', { deep: new Set() }]])], [Uint8Array.of(1), 'bytes']]));
    const back = decodeValue(encodeValue({ map, list: [new Set(['z', 'a'])] }));
    assert.deepStrictEqual(back.map, map);
    assert.deepEqual([...back.map.keys()].slice(0, 3), ['b', 2, null], 'in order');
    assert.deepEqual([...back.list[0]], ['z', 'a'], 'in order');
    assert.ok(back.map.get(2) instanceof Set);
});

/** An error made in a function of a name no other frame has. */
const thrownInHere = ()=>new RangeError('out', { cause: { code: 7 } });

test('an error keeps its built-in kind, message, cause and own properties; not its stack', ()=>{
    for (const Kind of [Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError,
        URIError])
    {
        const back = decodeValue(encodeValue(Object.assign(new Kind('said'), { code: 'E1' })));
        assert.equal(back.constructor, Kind);
        assert.deepEqual([back.message, back.code, Object.hasOwn(back, 'cause')],
            ['said', 'E1', false]);
    }
    const caused = decodeValue(encodeValue(thrownInHere()));
    assert.deepEqual([caused.constructor, caused.message, caused.cause],
        [RangeError, 'out', { code: 7 }]);
    assert.ok(!String(caused.stack).includes('thrownInHere'), 'the stack is made here, again');
    const aggregate = decodeValue(encodeValue(new AggregateError([new TypeError('a'), 'b'],
        'both', { cause: new Error('under') })));
    assert.equal(aggregate.constructor, AggregateError);
    assert.deepEqual([aggregate.errors[0].constructor, aggregate.errors[0].message,
        aggregate.errors[1], aggregate.cause.message], [TypeError, 'a', 'b', 'under']);
    class Own extends TypeError
    {
        constructor(){
            super('own');
            this.name = 'Own';
        }
    }
    const own = decodeValue(encodeValue(new Own()));
    assert.deepEqual([own.constructor, own.name, own.message], [TypeError, 'Own', 'own'],
        'a class of its own crosses as the built-in it extends, its own name a property');
    assert.throws(()=>encodeValue(Object.assign(new Error('x'), { fn: ()=>0 })), /cannot cross/);
});

test('a value met twice is written twice and comes back as two; a cycle is refused as too deep',
    ()=>{
        const shared = { n: 1 };
        const back = decodeValue(encodeValue([shared, shared]));
        assert.deepEqual(back, [{ n: 1 }, { n: 1 }]);
        assert.notEqual(back[0], back[1]);
        /** @type {any[]} */
        const cycle = [];
        cycle.push(cycle);
        assert.throws(()=>encodeValue(cycle), /nested deeper than 64/);
        const map = new Map();
        map.set('self', map);
        assert.throws(()=>encodeValue(map), /nested deeper than 64/);
    });

test('a tag of a newer peer is a codec error naming it', ()=>{
    assert.throws(()=>decodeValue(Uint8Array.of(99)), /^Error: codec: no value is tagged 99$/);
    assert.throws(()=>decodeValue(Uint8Array.of(15, 40, 6, 0, 0, 0, 0, 0)),
        /an error of kind 40/);
});

test('bytes written lent and then unlent read back as bytes written copied: of each kind, in place'
    + ' of each lend, the rest unchanged', ()=>{
    /** @type {any[]} */
    const lent = [];
    const place = { memory: { buffer: new SharedArrayBuffer(8) }, lendFrom: 4, lendTo: 64,
        copied: 0, ranged: ()=>false,
        lend: (/** @type {Uint8Array} */ bytes, /** @type {number} */ at)=>{
            lent.push(at, bytes.slice());
            return 7;
        },
        take: ()=>{
            throw new Error('nothing is lent');
        } };
    const value = { a: Uint8Array.of(1, 2, 3, 4, 5), b: 'text', c: [Float64Array.of(1.5, -2),
        Uint8Array.of(9)], d: new Int16Array([3, -4, 5]) };
    const record = encodeValue(value, 3, place);
    assert.equal(lent.length, 6, 'three lent, the short one copied');
    const bytes = unlend(record, lent);
    assert.deepEqual(bytes.subarray(0, 3), record.subarray(0, 3), 'the head untouched');
    assert.deepEqual(decodeValue(bytes.subarray(3)), value);
    assert.deepEqual(bytes, encodeValue(value, 3), 'as an encode with no stash writes it');
});
