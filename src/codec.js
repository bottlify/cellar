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
 * booleans, numbers, strings, typed arrays of every kind, `DataView`s and
 * `ArrayBuffer`s, errors, and arrays, plain objects, `Map`s and `Set`s of
 * those. Anything else is refused when written rather than arriving as
 * something it was not.
 *
 * A value is written as a tree: no cycle is followed - one is refused as
 * nested past 64 - and a value met twice is written twice, coming back as two.
 * A `Map` and a `Set` keep their order. An error keeps its built-in kind
 * (`TypeError`, ..., `AggregateError` with its errors; a class of a program's
 * own is the built-in it extends), its message, its cause and its own
 * enumerable properties - not its stack, which names the other thread's
 * frames, and is made again where it is read.
 *
 * Integers that fit 32 bits take five bytes and every other number nine;
 * a string is its UTF-8 bytes after their count - or, holding a surrogate
 * with no partner, which UTF-8 cannot say, its UTF-16 units.
 *
 * Bytes cross by where they lie (`CodecPlace`, a link's). A view of the
 * shared memory both ends map crosses as its range - its kind, offset and
 * length - and the other end gets a view of the same memory, never a dead
 * copy of live memory; a view of shared memory the place cannot name is
 * refused. Private bytes from the place's `lendFrom` up are lent: written
 * once into its stash, read there in place. Smaller ones, or with no place,
 * are copied into the record. A view the place handed on itself (of its
 * stash) is lent whatever its length: a room of the stash taken to be lent
 * goes with no copy, and any other is copied into one.
 */

import { bufferReaching } from './bytes.js';
import { isShared } from './memory64.js';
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
/** A view of the place's memory: its kind, its byte offset and its bytes, two floats. */
const RANGE = 11;
/** Bytes lent through the place's stash: their kind, their count and the lend, a float. */
const LENT = 12;
/** A `Map`: its count, then each key and value; a `Set`: its count, then each value. */
const MAP = 13;
const SET = 14;
/**
 * An error: its kind (`ERRORS`), its message, whether a cause follows and the
 * cause, an `AggregateError`'s errors, then its own enumerable properties as an
 * object's entries.
 */
const ERROR = 15;
/** The kinds of error, by number: each kept where it is the nearest built-in. */
const ERRORS = [AggregateError, EvalError, RangeError, ReferenceError, SyntaxError, TypeError,
    URIError, Error];
/** An `ArrayBuffer`'s kind among the bytes': no view. */
const BUFFER_KIND = 12;

/**
 * The kinds of view a range or a lend says, by their number: a subclass (a
 * Node.js `Buffer`) is its base's kind.
 *
 * @type {readonly (ViewKind | null)[]}
 */
const KINDS = [Uint8Array, Int8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array,
    Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView,
    // An `ArrayBuffer`'s place (`BUFFER_KIND`), then `Float16Array` where the platform has one.
    ...[null, /** @type {any} */ (globalThis).Float16Array ?? null]];
/** The number of `view`'s kind. @param {ArrayBufferView} view */
const kindOf = view=>{
    for (let kind = 0; kind < KINDS.length; kind++)
    {
        const Kind = KINDS[kind];
        if (Kind !== null && view instanceof Kind)
        {
            return kind;
        }
    }
    throw new Error(`codec: a ${Object.prototype.toString.call(view)} cannot cross`);
};
/**
 * The constructor of view kind `kind`, checked: a kind this platform has none of
 * (a `Float16Array` from a newer one) is a codec error.
 *
 * @param {number} kind @param {number} length  the bytes, whole items of it
 */
const kindNamed = (kind, length)=>{
    const Kind = kind === BUFFER_KIND ? null : KINDS[kind];
    if (Kind === null || Kind === undefined || length % unitOf(kind) !== 0)
    {
        throw new Error(`codec: bytes of kind ${kind}, ${length} of them, read as no view`
            + ' this platform has');
    }
    return Kind;
};
/**
 * Whether shared `view` crosses as its range (`CodecPlace.ranged`); with no
 * place, no shared memory is named, and it is refused.
 *
 * @param {ArrayBufferView} view
 */
const ranged = view=>{
    if (place === null)
    {
        throw new Error('codec: a view of shared memory crosses only where both ends name it'
            + ' (a link\'s own memory), never as a dead copy');
    }
    return place.ranged(view);
};
/** The bytes an item of kind `kind` takes. @param {number} kind */
const unitOf = kind=>/** @type {any} */ (KINDS[kind])?.BYTES_PER_ELEMENT ?? 1;

/**
 * Where bytes cross by where they lie (a link's two ends): the shared memory
 * both map, which a view of it names by range; and from `lendFrom` bytes to
 * `lendTo`, the stash private bytes are lent through. `ranged` says whether a
 * view of shared memory crosses as its range, or (false) as bytes - those the
 * place handed on itself, a view of its stash - and throws for one it cannot
 * name. `lend` lends `bytes` and answers the lend, its float written at `at` of
 * what is written; `take` answers the bytes of a lend, `length` long, as a view
 * of `Kind` (`unit` bytes an item) the end hands on (of its stash, or its own
 * copy). `copied` counts the bytes copied into what is written.
 *
 * @typedef {{ memory: { buffer: ArrayBufferLike }, lendFrom: number, lendTo: number,
 *     copied: number, ranged: (view: ArrayBufferView) => boolean,
 *     lend: (bytes: Uint8Array, at: number) => number,
 *     take: (lend: number, length: number, Kind: ViewKind, unit: number) => ArrayBufferView
 *     }} CodecPlace
 */
/** @typedef {new (buffer: ArrayBufferLike, at: number, length: number) => ArrayBufferView} ViewKind */
/**
 * The place of the encode or decode under way, null for none. Set by each
 * call before it reads or writes, so a nested call (a getter's) sets its own.
 *
 * @type {CodecPlace | null}
 */
let place = null;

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
 * Exact byte count when the upper bound would force a spill. A lone
 * surrogate selects UTF-16 for the whole string (answer -1).
 *
 * @param {string} text
 */
const textSize = text=>{
    let size = text.length;
    for (let i = 0; i < text.length; i++)
    {
        const code = text.charCodeAt(i);
        if (code >= 0xd800 && code < 0xe000)
        {
            const low = text.charCodeAt(i + 1);
            if (code >= 0xdc00 || !(low >= 0xdc00 && low < 0xe000))
            {
                return -1;
            }
            size += 2;
            i++;
        }
        else
        {
            size += code < 0x80 ? 0 : code < 0x800 ? 1 : 2;
        }
    }
    return size;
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
 * Where a value the encoder's own buffer would grow past `from` bytes goes on
 * growing (`encodeValue`'s `spill`): ranges of a memory its caller names (a
 * link's arena, as the other side gathers no record that long). `take` answers
 * a view of `bytes` bytes, `written` of them written so far, or throws its
 * refusal; `give` hands a view `take` answered back once what it held was
 * copied on. With `refused`, the value `take` refused room for is walked on, nothing of it
 * written, for its whole length: `refused(refusal, length, exact)` answers what is thrown,
 * `exact` false where the length is a bound below - the walk took more than `WALK_MOST` steps,
 * or met what cannot cross.
 *
 * @typedef {{ from: number, take: (bytes: number, written: number) => Uint8Array,
 *     give: (range: Uint8Array) => void,
 *     refused?: (refusal: unknown, length: number, exact: boolean) => unknown }} Spill
 */

/**
 * The steps of the walk that counts a refused value: a field each, and 16 characters of a
 * string. It holds the thread that sends: 0.2 to 0.4 ms for all of them.
 */
const WALK_MOST = 1 << 12;

/**
 * What the encoder writes into: a buffer of its own that grows, or a range of
 * its caller's given by `into` (a ring's room), which does not grow - a value
 * past its end is `FULL`; or, past a `Spill`'s `from`, ranges it takes.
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
    /** @type {Spill | null} */
    let spill = null;
    /** The room for the value was refused: only counted from there on, `counted` before `length`. */
    let counting = false;
    /** @type {unknown} */
    let refusal = null;
    let counted = 0;
    let steps = 0;
    /**
     * Goes on counting, each field written over the last: with no limit left, every field
     * comes back here.
     *
     * @param {number} taken  the steps it is
     */
    const count = taken=>{
        counted += length;
        length = 0;
        steps += taken;
        if (steps > WALK_MOST)
        {
            throw refusal;
        }
    };
    /** @param {number} more */
    const room = more=>{
        if (length + more <= limit)
        {
            return;
        }
        if (counting)
        {
            count(1);
            return;
        }
        if (fixed)
        {
            throw FULL;
        }
        // Grown in the spill's ranges past its `from`: one buffer written, the last
        // one the value's, as long as it needs and at least twice the last.
        if (spill !== null && length + more > spill.from)
        {
            let range;
            try
            {
                range = spill.take(Math.max(limit * 2, length + more), length);
            }
            catch (e){
                if (spill.refused === undefined)
                {
                    throw e;
                }
                refusal = e;
                giveBack();
                counting = true;
                limit = 0;
                count(0);
                return;
            }
            range.set(bytes.subarray(0, length));
            if (bytes !== own)
            {
                spill.give(bytes);
            }
            bytes = range;
            view = viewOf(range.buffer);
            base = range.byteOffset;
            limit = range.length;
            return;
        }
        let size = limit * 2;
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
    /** A spill's range it holds, given back. */
    const giveBack = ()=>{
        if (spill !== null && bytes !== own)
        {
            spill.give(bytes);
        }
        bytes = own;
        view = ownView;
        base = 0;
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
            let most = fixed ? 5 : 5 + value.length * 3;
            let units = false;
            if (!fixed && spill !== null && bytes === own && length + most > spill.from
                && length + 5 + value.length <= spill.from)
            {
                const exact = textSize(value);
                units = exact < 0;
                most = 5 + (units ? value.length * 2 : exact);
            }
            room(most);
            if (counting)
            {
                count(value.length >>> 4);
                const exact = textSize(value);
                length = 5 + (exact < 0 ? value.length * 2 : exact);
                return;
            }
            const written = units ? -1 : writeText(bytes, length + 5, value, limit, true);
            // A fixed range can still fit the UTF-16 form if a lone
            // surrogate follows the last complete UTF-8 character.
            if (written === -2 && textSize(value) >= 0)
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
            if (!counting)
            {
                bytes.set(value, length);
            }
            length += value.length;
        },
        /** The value's bytes, its own (the one copy an encode makes), or where they lie in a spill's range. */
        done(){
            if (counting)
            {
                throw refusal;
            }
            if (bytes !== own)
            {
                return bytes.subarray(0, length);
            }
            // A previous encode may have grown scratch past this spill's threshold.
            // Copy straight to the final range, without an intermediate slice.
            if (spill !== null && length > spill.from)
            {
                try
                {
                    bytes = spill.take(length, length);
                }
                catch (e){
                    // Whole already: its length is known.
                    throw spill.refused === undefined ? e : spill.refused(e, length, true);
                }
                bytes.set(own.subarray(0, length));
                return bytes.subarray(0, length);
            }
            return own.slice(0, length);
        },
        /** Where it wrote to. */
        end: ()=>length,
        /** Whether it only counts, the value's room refused. */
        counts: ()=>counting,
        /**
         * What a failed encode throws, its range given back: `e`, or the refusal of the
         * value's room with the length counted, `whole` where the value was walked to its end.
         *
         * @param {unknown} e @param {boolean} whole
         */
        failure(e, whole){
            giveBack();
            return counting && spill?.refused !== undefined
                ? spill.refused(refusal, counted + length, whole) : e;
        },
        /**
         * Its own buffer again, empty but for `head` bytes left before the value,
         * growing into `spilling` past its `from`.
         *
         * @param {number} head @param {Spill | null} [spilling]
         */
        reset(head, spilling = null){
            spill = spilling;
            bytes = own;
            view = ownView;
            base = 0;
            length = head;
            limit = own.length;
            fixed = false;
            counting = false;
            refusal = null;
            counted = steps = 0;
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
            spill = null;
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
    else if (ArrayBuffer.isView(value) && isShared(value.buffer) && ranged(value))
    {
        // Live memory: named, never copied - the other end reads it where it lies.
        out.u8(RANGE);
        out.u8(kindOf(value));
        out.f64(value.byteOffset);
        out.f64(value.byteLength);
    }
    else if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
    {
        // An ArrayBuffer comes back one of its own, which no view of the stash is:
        // always copied.
        const kind = ArrayBuffer.isView(value) ? kindOf(value) : BUFFER_KIND;
        const raw = value instanceof Uint8Array ? value : kind === BUFFER_KIND
            ? new Uint8Array(/** @type {ArrayBuffer} */ (value))
            : new Uint8Array(/** @type {ArrayBufferView} */ (value).buffer,
                /** @type {ArrayBufferView} */ (value).byteOffset, value.byteLength);
        // A view of shared memory here is one the place handed on (`ranged`): lent
        // whatever its length, as a room taken to be lent is lent with no copy.
        if (place !== null && kind !== BUFFER_KIND && raw.length <= place.lendTo
            && (raw.length >= place.lendFrom || isShared(raw.buffer)))
        {
            out.u8(LENT);
            out.u8(kind);
            out.u32(raw.length);
            // Counted alone, nothing goes: nothing is lent.
            out.f64(out.counts() ? 0 : place.lend(raw, out.end()));
        }
        else
        {
            if (place !== null && !out.counts())
            {
                place.copied += raw.length;
            }
            out.u8(BYTES);
            out.u8(kind);
            out.u32(raw.length);
            out.raw(raw);
        }
    }
    else if (value instanceof Map || value instanceof Set)
    {
        out.u8(value instanceof Map ? MAP : SET);
        out.u32(value.size);
        for (const entry of value)
        {
            if (value instanceof Map)
            {
                put(out, entry[0], depth + 1);
                put(out, entry[1], depth + 1);
            }
            else
            {
                put(out, entry, depth + 1);
            }
        }
    }
    else if (value instanceof Error)
    {
        putError(out, value, depth);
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
        throw new Error(`codec: a ${Object.prototype.toString.call(value)} cannot cross`
            + (isShared(value) ? ': a view of it does, where the link names it' : ''));
    }
}

/**
 * An error, apart from `put`, whose every call its closures would make a scope for.
 *
 * @param {ReturnType<typeof createWriter>} out @param {Error} value @param {number} depth
 */
function putError(out, value, depth){
    const kind = ERRORS.findIndex(Kind=>value instanceof Kind);
    out.u8(ERROR);
    out.u8(kind);
    put(out, value.message, depth + 1);
    const caused = Object.hasOwn(value, 'cause');
    out.u8(caused ? 1 : 0);
    if (caused)
    {
        put(out, value.cause, depth + 1);
    }
    if (value instanceof AggregateError)
    {
        put(out, value.errors, depth + 1);
    }
    const record = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (value));
    const keys = Object.keys(value).filter(key=>key !== 'cause');
    out.u32(keys.length);
    for (let i = 0; i < keys.length; i++)
    {
        put(out, keys[i], depth + 1);
        put(out, record[keys[i]], depth + 1);
    }
}

/**
 * `value` in bytes of its own; with `head`, as many bytes left before it, for
 * a caller that puts its own words there (a link's record); with `where`, its
 * bytes crossing by where they lie (`CodecPlace`). With `spill`, a value
 * longer than its `from` is written into the spill's range instead, and
 * answered where it lies there: the range the spill last took is the caller's
 * once this returns, and given back where the encode throws.
 *
 * @param {unknown} value @param {number} [head] @param {CodecPlace | null} [where]
 * @param {Spill | null} [spill]
 * @returns {Uint8Array}
 */
export function encodeValue(value, head = 0, where = null, spill = null){
    const out = scratch ?? createWriter();
    scratch = null;
    const outer = place;
    place = where;
    let whole = false;
    try
    {
        out.reset(head, spill);
        put(out, value, 0);
        whole = true;
        return out.done();
    }
    catch (e){
        throw out.failure(e, whole);
    }
    finally
    {
        place = outer;
        out.reset(0);
        scratch = out.capacity() <= SCRATCH_MOST ? out : null;
    }
}

/**
 * `bytes`, written with bytes lent, with those bytes copied in instead, as bytes
 * not lent are: `lent` lists each as the place's `lend` was handed it - where
 * its lend lies, then the bytes - in the order written. For bytes that cannot be
 * lent after all.
 *
 * @param {Uint8Array} bytes @param {any[]} lent
 * @returns {Uint8Array}
 */
export function unlend(bytes, lent){
    let length = bytes.length;
    for (let k = 1; k < lent.length; k += 2)
    {
        length += lent[k].length - 8;
    }
    const out = new Uint8Array(length);
    let from = 0;
    let to = 0;
    for (let k = 0; k < lent.length; k += 2)
    {
        // A lend's float follows its tag, kind and count: the tag says bytes, the count
        // stays, and the bytes take the float's place.
        const at = lent[k];
        out.set(bytes.subarray(from, at), to);
        to += at - from;
        out[to - 6] = BYTES;
        out.set(lent[k + 1], to);
        to += lent[k + 1].length;
        from = at + 8;
    }
    out.set(bytes.subarray(from), to);
    return out;
}

/**
 * `value` written into `bytes` from `at` as far as `end`, where it lies - a
 * ring's room - with no copy: the bytes written, or -1 where it runs past
 * `end` (what was written before is the caller's to give up). A value the
 * codec does not carry throws, as `encodeValue` does. `where` as `encodeValue`'s.
 *
 * @param {unknown} value @param {Uint8Array} bytes @param {number} at @param {number} end
 * @param {CodecPlace | null} [where]
 * @returns {number}
 */
export function encodeInto(value, bytes, at, end, where = null){
    const out = scratch ?? createWriter();
    scratch = null;
    const outer = place;
    place = where;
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
        place = outer;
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
/**
 * The list that lies next, `listOf` its length filled: the outermost alone, as each list inside
 * another read by a function of its own took a tenth longer.
 *
 * @param {(length: number) => any[]} listOf
 */
const takeList = listOf=>{
    at++;
    // Each element a tag byte at least.
    const length = lengthOf(ARRAY, 1);
    const list = listOf(length);
    for (let i = 0; i < length; i++)
    {
        list[i] = take();
    }
    return list;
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
            left(tag, 1);
            const kind = bytes[at++];
            const length = lengthOf(tag, 1);
            // Its own copy, the contract: not a view of bytes that are the link's.
            const copy = bytes.slice(at, at + length);
            at += length;
            return kind === 0 ? copy : kind === BUFFER_KIND ? copy.buffer
                : new (kindNamed(kind, length))(copy.buffer, 0, length / unitOf(kind));
        }
        case MAP:
        case SET: {
            // Each entry a tag byte at least, a map's two.
            const length = lengthOf(tag, tag === MAP ? 2 : 1);
            const made = tag === MAP ? new Map() : new Set();
            for (let i = 0; i < length; i++)
            {
                if (made instanceof Map)
                {
                    made.set(take(), take());
                }
                else
                {
                    made.add(take());
                }
            }
            return made;
        }
        case ERROR: {
            left(tag, 1);
            const kind = bytes[at++];
            const Kind = ERRORS[kind];
            const message = take();
            left(tag, 1);
            const options = bytes[at++] === 1 ? { cause: take() } : undefined;
            if (Kind === undefined || typeof message !== 'string')
            {
                throw new Error(`codec: an error of kind ${kind}, read as none`);
            }
            const error = Kind === AggregateError ? new AggregateError(take(), message, options)
                : new /** @type {ErrorConstructor} */ (Kind)(message, options);
            const length = lengthOf(tag, 2);
            for (let i = 0; i < length; i++)
            {
                const key = take();
                if (typeof key !== 'string')
                {
                    throw new Error(`codec: an error's key is a ${typeof key}, not a string`);
                }
                setOwn(/** @type {any} */ (error), key, take());
            }
            return error;
        }
        case RANGE: {
            left(tag, 17);
            const kind = bytes[at];
            const offset = view.getFloat64(base + at + 1, true);
            const length = view.getFloat64(base + at + 9, true);
            at += 17;
            if (place === null)
            {
                throw new Error(`codec: a range of kind ${kind}, ${length} bytes, read with no`
                    + ' memory to view');
            }
            return new (kindNamed(kind, length))(bufferReaching(place.memory, offset + length),
                offset, length / unitOf(kind));
        }
        case LENT: {
            left(tag, 13);
            const kind = bytes[at];
            const length = view.getUint32(base + at + 1, true);
            const lend = view.getFloat64(base + at + 5, true);
            at += 13;
            if (place === null)
            {
                throw new Error(`codec: bytes lent of kind ${kind}, read with no stash`);
            }
            return place.take(lend, length, kindNamed(kind, length), unitOf(kind));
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
 * views of `bytes` - but a range, a view of the place's memory, and bytes
 * lent, as the place takes them (`CodecPlace`).
 *
 * @param {Uint8Array} source @param {number} [from] @param {number} [to]
 * @param {CodecPlace | null} [where]
 * @param {((length: number) => any[]) | null} [listOf]  where the value is a list, what makes it:
 *     a caller that reads one and lets go of it has it used again
 * @returns {any}
 */
export function decodeValue(source, from = 0, to = source.length, where = null, listOf = null){
    // A plain array of the bytes: a subclass's slice (a Node.js Buffer's) is a
    // view, and a byte array handed back would change with the input.
    bytes = source.constructor === Uint8Array ? source
        : new Uint8Array(source.buffer, source.byteOffset, source.length);
    view = viewOf(source.buffer);
    base = source.byteOffset;
    at = from;
    end = to;
    const outer = place;
    place = where;
    try
    {
        const value = listOf !== null && to > from && bytes[from] === ARRAY ? takeList(listOf)
            : take();
        if (at !== end)
        {
            throw new Error(`codec: ${end - at} bytes after the value`);
        }
        return value;
    }
    finally
    {
        // Nothing of the bytes kept past the call.
        place = outer;
        bytes = EMPTY;
        view = NO_VIEW;
    }
}

