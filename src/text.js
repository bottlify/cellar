/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Text in bytes, for everything in Cellar that writes a string into memory
 * or reads one back: UTF-8 written where it goes and read where it lies,
 * shared memory included, and the UTF-16 units a name is kept in. Text of
 * ASCII, as names and most messages are, makes nothing on the heap to write
 * and only its string to read.
 *
 * A browser's `TextEncoder.encodeInto` and `TextDecoder.decode` both refuse
 * a view of shared memory, where node's take one: so text is encoded here,
 * in place, and decoded from a copy when it lies in shared memory.
 */

import { isShared } from './memory64.js';

/**
 * The decoder, made at the first text that is not ASCII: a module of Cellar
 * takes nothing from its host as it loads, so it loads where there is no
 * decoder at all (an AudioWorkletGlobalScope), and only such text needs one.
 *
 * @type {TextDecoder | undefined}
 */
let decoder;

/**
 * Writes `text` as UTF-8 into `bytes` from `at`, as much as fits before
 * `end` (whole characters): the bytes written. A lone surrogate, which UTF-8
 * cannot carry, is written as U+FFFD, as `TextEncoder` writes it; or, with
 * `whole`, answers -1 the moment one is met, so a caller that must carry it
 * finds out in the one pass that writes - and -2 where the text runs past
 * `end`, which it then does not cut. A view of shared memory is written
 * in place.
 *
 * @param {Uint8Array} bytes @param {number} at @param {string} text
 * @param {number} [end] @param {boolean} [whole]
 */
export const writeText = (bytes, at, text, end = bytes.length, whole = false)=>{
    let to = at;
    for (let n = 0; n < text.length; n++)
    {
        let code = text.charCodeAt(n);
        if (code >= 0xd800 && code < 0xe000)
        {
            const low = text.charCodeAt(n + 1);
            if (code < 0xdc00 && low >= 0xdc00 && low < 0xe000)
            {
                code = 0x10000 + ((code - 0xd800) << 10) + low - 0xdc00;
            }
            else if (whole)
            {
                return -1;
            }
            else
            {
                code = 0xfffd;
            }
        }
        const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
        if (to + size > end)
        {
            if (whole)
            {
                return -2;
            }
            break;
        }
        if (size === 1)
        {
            bytes[to++] = code;
            continue;
        }
        bytes[to++] = size === 2 ? 0xc0 | code >>> 6 : size === 3 ? 0xe0 | code >>> 12
            : 0xf0 | code >>> 18;
        for (let shift = (size - 2) * 6; shift >= 0; shift -= 6)
        {
            bytes[to++] = 0x80 | code >>> shift & 0x3f;
        }
        n += size === 4 ? 1 : 0;
    }
    return to - at;
};

/** The most a string is made from at once: a call takes no more arguments than that. */
const PIECE = 8192;
/** The longest text whose units are read into a list kept for its length, as a name's are. */
const NAME_UNITS = 128;
/** Those lists, by length: one each at most, made as a length is first read. @type {number[][]} */
const keptUnits = [];

/**
 * The UTF-8 text of `length` bytes of `bytes` from `at`, wherever they lie:
 * anything but ASCII in shared memory is copied out first, since a browser
 * decodes no view of it.
 *
 * @param {Uint8Array} bytes @param {number} at @param {number} length
 */
export const readText = (bytes, at, length)=>{
    const end = at + length;
    for (let n = at; n < end; n++)
    {
        if (bytes[n] >= 0x80)
        {
            const part = bytes.subarray(at, end);
            // A byte-order mark is text like any other: stripped, "\uFEFFx" would
            // come back "x", and two keys one.
            decoder ??= new TextDecoder('utf-8', { ignoreBOM: true });
            return decoder.decode(isShared(bytes.buffer)
                ? part.slice() : part);
        }
    }
    return readUnits(bytes, at, length, false);
};

/**
 * UTF-8 bytes as text, wherever they lie.
 *
 * @param {Uint8Array} bytes
 */
export const textOf = bytes=>readText(bytes, 0, bytes.length);

/**
 * Writes `text`'s UTF-16 units into `bytes` from `at`: two bytes each,
 * little-endian (`wide`, the default), a lone surrogate as it is, or one each,
 * every unit below 256 - `readUnits`' two widths. The bytes written, -1 where
 * they would pass `end` (nothing cut). What a name is on a wire that must give
 * it back unit for unit.
 *
 * @param {Uint8Array} bytes @param {number} at @param {string} text @param {number} [end]
 * @param {boolean} [wide]
 */
export const writeUnits = (bytes, at, text, end = bytes.length, wide = true)=>{
    const size = wide ? 2 : 1;
    if (at + text.length * size > end)
    {
        return -1;
    }
    for (let n = 0; n < text.length; n++)
    {
        const unit = text.charCodeAt(n);
        bytes[at + size * n] = unit;
        if (wide)
        {
            bytes[at + 2 * n + 1] = unit >>> 8;
        }
    }
    return text.length * size;
};

/**
 * Whether every UTF-16 unit of `text` is below 256: it is written one byte a
 * unit (`writeUnits`' narrow width).
 *
 * @param {string} text
 */
export const narrowText = text=>{
    for (let n = 0; n < text.length; n++)
    {
        if (text.charCodeAt(n) > 0xff)
        {
            return false;
        }
    }
    return true;
};

/**
 * The text of `count` UTF-16 units of `bytes` from `at`: two bytes each,
 * little-endian (`wide`), or one each, every unit below 256.
 *
 * @param {Uint8Array} bytes @param {number} at @param {number} count @param {boolean} wide
 */
export const readUnits = (bytes, at, count, wide)=>{
    if (count <= NAME_UNITS)
    {
        // A name, read for every request: its units in a list kept for its length.
        const units = keptUnits[count] ??= new Array(count).fill(0);
        for (let n = 0; n < count; n++)
        {
            units[n] = wide ? bytes[at + n * 2] | bytes[at + n * 2 + 1] << 8 : bytes[at + n];
        }
        return String.fromCharCode.apply(null, units);
    }
    if (!wide && count <= PIECE)
    {
        return String.fromCharCode.apply(null, /** @type {any} */ (bytes.subarray(at, at + count)));
    }
    let text = '';
    const codes = new Array(Math.min(count, PIECE));
    for (let from = 0; from < count; from += PIECE)
    {
        const piece = Math.min(PIECE, count - from);
        codes.length = piece;
        for (let n = 0; n < piece; n++)
        {
            const unit = at + (from + n) * (wide ? 2 : 1);
            codes[n] = wide ? bytes[unit] | bytes[unit + 1] << 8 : bytes[unit];
        }
        text += String.fromCharCode(...codes);
    }
    return text;
};
