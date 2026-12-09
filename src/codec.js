/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Values as bytes, for what crosses a ring between threads (`link.js`).
 *
 * What one thread asks another is values - numbers, strings, the bytes of
 * something read - and a ring carries bytes. JSON would do for the first two
 * and not for the third, and structured clone is not something a ring can
 * call, so this is the encoding a call across a ring uses: undefined, null,
 * booleans, numbers, strings, byte arrays, and arrays and plain objects of
 * those. Anything else is refused when written rather than arriving as
 * something it was not.
 *
 * Integers that fit 32 bits take five bytes and every other number nine;
 * a string is its UTF-8 bytes after their count - or, holding a surrogate
 * with no partner, which UTF-8 cannot say, its UTF-16 units.
 */

import { readText, readUnits, writeText } from './text.js';

const UNDEFINED = 0;
const NULL = 1;
const FALSE = 2;
const TRUE = 3;
const INT = 4;
const FLOAT = 5;
const STRING = 6;
const BYTES = 7;
const ARRAY = 8;
const OBJECT = 9;
const UNITS = 10;

/**
 * `object[key] = value` as an own property whatever the key: an assignment
 * of `__proto__` would set the object's prototype instead, so a plain record
 * with that key (JSON's) would come back as another. Every other key is the
 * plain assignment.
 *
 * @param {Record<string, unknown>} object @param {string} key @param {unknown} value
 */
export const setOwn = (object, key, value)=>{
    if (key === '__proto__')
    {
        Object.defineProperty(object, key, { value, writable: true, enumerable: true,
            configurable: true });
    }
    else
    {
        object[key] = value;
    }
};

/**
 * Whether `text` has a surrogate with no partner: asked only where its UTF-8
 * ran past a range's end, which a lone surrogate would not decide.
 *
 * @param {string} text
 */
const loneSurrogate = text=>{
    for (let i = 0; i < text.length; i++)
    {
        const code = text.charCodeAt(i);
        if (code >= 0xd800 && code < 0xe000)
        {
            const low = text.charCodeAt(i + 1);
            if (code >= 0xdc00 || !(low >= 0xdc00 && low < 0xe000))
            {
                return true;
            }
            i++;
        }
    }
    return false;
};

/** What a writer into a range of its caller's throws where the value runs past it. */
const FULL = new Error('codec: the value runs past the room it was given');

/**
 * The view of each buffer the codec wrote or read, kept by the buffer: a link
 * encodes into the ring it writes and decodes from the one it reads, by turns,
 * and each turn finds its view here, making none. Held weakly: a buffer no one
 * else holds - a caller's input, however large, shared or not - is collected
 * with its view.
 *
 * @type {WeakMap<ArrayBufferLike, DataView>}
 */
const views = new WeakMap();
/** The view of all of `buffer`, made once. @param {ArrayBufferLike} buffer */
const viewOf = buffer=>{
    let view = views.get(buffer);
    if (view === undefined)
    {
        view = new DataView(buffer);
        views.set(buffer, view);
    }
    return view;
};
/** A view of no buffer: where the decoder's view rests between calls. @type {DataView<ArrayBufferLike>} */
const NO_VIEW = new DataView(new ArrayBuffer(0));

/**
 * What the encoder writes into: a buffer of its own that grows, or a range of
 * its caller's given by `into` (a ring's room), which does not grow - a value
 * past its end is `FULL`.
 */
function createWriter(){
    let own = new Uint8Array(256);
    /** @type {Uint8Array} */
    let bytes = own;
    let ownView = new DataView(own.buffer);
    /** @type {DataView} */
    let view = ownView;
    /** Where `bytes` starts in `view`'s buffer. */
    let base = 0;
    /** Where the next byte goes, an index of `bytes`; and where they may run to. */
    let length = 0;
    let limit = own.length;
    let fixed = false;
    /** @param {number} more */
    const room = more=>{
        if (length + more <= limit)
        {
            return;
        }
        if (fixed)
        {
            throw FULL;
        }
        let size = own.length * 2;
        while (size < length + more)
        {
            size *= 2;
        }
        const grown = new Uint8Array(size);
        grown.set(own.subarray(0, length));
        own = bytes = grown;
        view = ownView = new DataView(own.buffer);
        limit = own.length;
    };
    return {
        /** @param {number} value */
        u8(value){
            room(1);
            bytes[length++] = value;
        },
        /** @param {number} value */
        u32(value){
            room(4);
            view.setUint32(base + length, value >>> 0, true);
            length += 4;
        },
        /** @param {number} value */
        i32(value){
            room(4);
            view.setInt32(base + length, value, true);
            length += 4;
        },
        /** @param {number} value */
        f64(value){
            room(8);
            view.setFloat64(base + length, value, true);
            length += 8;
        },
        /**
         * Tagged `STRING`, its UTF-8 bytes after their count; or, a surrogate
         * with no partner met as they are written, tagged `UNITS`, its UTF-16
         * units after their count: one pass where the text is whole.
         *
         * @param {string} value
         */
        string(value){
            // A buffer of its own grows to the most the text can take; a range
            // given is written as far as it goes, and the text that does not
            // fit is FULL.
            room(fixed ? 5 : 5 + value.length * 3);
            const written = writeText(bytes, length + 5, value, limit, true);
            // Past the room in UTF-8: it is the room's end, unless a lone
            // surrogate further on makes it UTF-16 units, which may fit.
            if (written === -2 && !loneSurrogate(value))
            {
                throw FULL;
            }
            if (written >= 0)
            {
                bytes[length] = STRING;
                view.setUint32(base + length + 1, written, true);
                length += 5 + written;
                return;
            }
            room(5 + value.length * 2);
            bytes[length] = UNITS;
            view.setUint32(base + length + 1, value.length, true);
            length += 5;
            for (let i = 0; i < value.length; i++)
            {
                view.setUint16(base + length, value.charCodeAt(i), true);
                length += 2;
            }
        },
        /** @param {Uint8Array} value */
        raw(value){
            room(value.length);
            bytes.set(value, length);
            length += value.length;
        },
        /** The value's bytes, its own: the one copy an encode makes. */
        done: ()=>own.slice(0, length),
        /** Where it wrote to. */
        end: ()=>length,
        /** Its own buffer again, empty but for `head` bytes left before the value. @param {number} head */
        reset(head){
            bytes = own;
            view = ownView;
            base = 0;
            length = head;
            limit = own.length;
            fixed = false;
            own.fill(0, 0, head);
        },
        /**
         * Writes into `target` from `from`, as far as `to` and no further.
         *
         * @param {Uint8Array} target @param {number} from @param {number} to
         */
        into(target, from, to){
            bytes = target;
            view = viewOf(target.buffer);
            base = target.byteOffset;
            length = from;
            limit = to;
            fixed = true;
        },
        /** The bytes its own buffer holds. */
        capacity: ()=>own.length,
    };
}

/**
 * The writer every encode on this thread writes into, its buffer kept from
 * one to the next up to `SCRATCH_MOST` bytes (a larger one, made for a large
 * value, is let go of with it); null while one is under way (a getter of the
 * value encoding another), which then writes into one of its own.
 *
 * @type {ReturnType<typeof createWriter> | null}
 */
let scratch = null;
const SCRATCH_MOST = 64 * 1024;

/**
 * @param {ReturnType<typeof createWriter>} out
 * @param {unknown} value
 * @param {number} depth
 */
function put(out, value, depth){
    if (depth > 64)
    {
        throw new Error('codec: a value nested deeper than 64');
    }
    if (value === undefined)
    {
        out.u8(UNDEFINED);
    }
    else if (value === null)
    {
        out.u8(NULL);
    }
    else if (value === false || value === true)
    {
        out.u8(value ? TRUE : FALSE);
    }
    else if (typeof value === 'number')
    {
        // -0 is a float: as an integer it would come back as 0.
        if (Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff
            && !Object.is(value, -0))
        {
            out.u8(INT);
            out.i32(value);
        }
        else
        {
            out.u8(FLOAT);
            out.f64(value);
        }
    }
    else if (typeof value === 'string')
    {
        out.string(value);
    }
    else if (value instanceof Uint8Array)
    {
        out.u8(BYTES);
        out.u32(value.length);
        out.raw(value);
    }
    else if (Array.isArray(value))
    {
        out.u8(ARRAY);
        out.u32(value.length);
        for (let i = 0; i < value.length; i++)
        {
            put(out, value[i], depth + 1);
        }
    }
    else if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
    {
        const record = /** @type {Record<string, unknown>} */ (value);
        const keys = Object.keys(record);
        out.u8(OBJECT);
        out.u32(keys.length);
        for (let i = 0; i < keys.length; i++)
        {
            put(out, keys[i], depth + 1);
            put(out, record[keys[i]], depth + 1);
        }
    }
    else
    {
        throw new Error(`codec: a ${Object.prototype.toString.call(value)} cannot cross`);
    }
}

/**
 * `value` in bytes of its own; with `head`, as many bytes left before it, for
 * a caller that puts its own words there (a link's record).
 *
 * @param {unknown} value @param {number} [head]
 * @returns {Uint8Array}
 */
export function encodeValue(value, head = 0){
    const out = scratch ?? createWriter();
    scratch = null;
    try
    {
        out.reset(head);
        put(out, value, 0);
        return out.done();
    }
    finally
    {
        scratch = out.capacity() <= SCRATCH_MOST ? out : null;
    }
}

/**
 * `value` written into `bytes` from `at` as far as `end`, where it lies - a
 * ring's room - with no copy: the bytes written, or -1 where it runs past
 * `end` (what was written before is the caller's to give up). A value the
 * codec does not carry throws, as `encodeValue` does.
 *
 * @param {unknown} value @param {Uint8Array} bytes @param {number} at @param {number} end
 * @returns {number}
 */
export function encodeInto(value, bytes, at, end){
    const out = scratch ?? createWriter();
    scratch = null;
    try
    {
        out.into(bytes, at, end);
        put(out, value, 0);
        return out.end() - at;
    }
    catch (e){
        if (e === FULL)
        {
            return -1;
        }
        throw e;
    }
    finally
    {
        out.reset(0);
        scratch = out;
    }
}

const EMPTY = new Uint8Array(0);
/** The decoder's place: the bytes, a view of their buffer, where they start in it, the next byte and the end. */
/** @type {Uint8Array} */
let bytes = EMPTY;
let view = NO_VIEW;
let base = 0;
let at = 0;
let end = 0;

/**
 * That `count` bytes are left for what tag `tag` says, before they are read
 * or anything is made for them: bytes cut short or corrupt are a codec
 * error, never a slice past their end or an array of a count they cannot hold.
 *
 * @param {number} tag @param {number} count
 */
const left = (tag, count)=>{
    if (count > end - at)
    {
        throw new Error(`codec: tag ${tag} says ${count} bytes at ${at}, and`
            + ` ${end - at} are left`);
    }
};
/** A length after tag `tag`, `unit` bytes each at least, checked against what is left. @param {number} tag @param {number} unit */
const lengthOf = (tag, unit)=>{
    left(tag, 4);
    const length = view.getUint32(base + at, true);
    at += 4;
    left(tag, length * unit);
    return length;
};
/** @returns {any} */
const take = ()=>{
    if (at >= end)
    {
        throw new Error(`codec: the bytes end at ${at}, where a value was due`);
    }
    const tag = bytes[at++];
    switch (tag)
    {
        case UNDEFINED: return undefined;
        case NULL: return null;
        case FALSE: return false;
        case TRUE: return true;
        case INT: {
            left(tag, 4);
            const value = view.getInt32(base + at, true);
            at += 4;
            return value;
        }
        case FLOAT: {
            left(tag, 8);
            const value = view.getFloat64(base + at, true);
            at += 8;
            return value;
        }
        case STRING: {
            const length = lengthOf(tag, 1);
            const text = readText(bytes, at, length);
            at += length;
            return text;
        }
        case UNITS: {
            const length = lengthOf(tag, 2);
            const text = readUnits(bytes, at, length, true);
            at += length * 2;
            return text;
        }
        case BYTES: {
            const length = lengthOf(tag, 1);
            // Its own copy, the contract: not a view of bytes that are the link's.
            const copy = bytes.slice(at, at + length);
            at += length;
            return copy;
        }
        case ARRAY: {
            // Each element a tag byte at least.
            const length = lengthOf(tag, 1);
            const list = new Array(length);
            for (let i = 0; i < length; i++)
            {
                list[i] = take();
            }
            return list;
        }
        case OBJECT: {
            // Each entry a key and a value, a tag byte each at least.
            const length = lengthOf(tag, 2);
            /** @type {Record<string, unknown>} */
            const object = {};
            for (let i = 0; i < length; i++)
            {
                const key = take();
                if (typeof key !== 'string')
                {
                    throw new Error(`codec: an object's key is a ${typeof key}, not a string`);
                }
                setOwn(object, key, take());
            }
            return object;
        }
        default:
            throw new Error(`codec: no value is tagged ${tag}`);
    }
};

/**
 * The value `encodeValue` made these bytes from, those from `from` to `to`
 * (all of them by default), read where they lie: a link reads a record's
 * value in its ring. What it holds is its own: byte arrays are copies, not
 * views of `bytes`.
 *
 * @param {Uint8Array} source @param {number} [from] @param {number} [to]
 * @returns {any}
 */
export function decodeValue(source, from = 0, to = source.length){
    // A plain array of the bytes: a subclass's slice (a Node.js Buffer's) is a
    // view, and a byte array handed back would change with the input.
    bytes = source.constructor === Uint8Array ? source
        : new Uint8Array(source.buffer, source.byteOffset, source.length);
    view = viewOf(source.buffer);
    base = source.byteOffset;
    at = from;
    end = to;
    try
    {
        const value = take();
        if (at !== end)
        {
            throw new Error(`codec: ${end - at} bytes after the value`);
        }
        return value;
    }
    finally
    {
        // Nothing of the bytes kept past the call.
        bytes = EMPTY;
        view = NO_VIEW;
    }
}

