/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The sum a body's entry in the saved index carries, looked at as the body is brought back in
 * a later run: a pack is not flushed while a run goes on, so after a power cut the index may
 * name bytes the disk never got. 32 bits: it tells what was lost or torn, not what was forged.
 *
 * Four lanes of 32-bit words side by side, as many as a processor takes at once, then the lanes
 * and the length folded together. A body may be summed in parts, each but the last of whole
 * steps (`SUM_STEP`), the lanes kept between.
 */

/** Bytes of one step of the lanes: a part of a body summed is so many times this, but the last. */
export const SUM_STEP = 16;
const LANES = 4;
const PRIME = 0x9e3779b1;
const PRIME_TWO = 0x85ebca77;

/** The lanes as a sum begins. @returns {Int32Array} */
export const newSum = ()=>beginSum(new Int32Array(LANES));
/** `lanes` begun anew. @param {Int32Array} lanes */
export const beginSum = lanes=>{
    lanes[0] = 0x243f6a88;
    lanes[1] = 0x85a308d3 | 0;
    lanes[2] = 0x13198a2e;
    lanes[3] = 0x03707344;
    return lanes;
};

/**
 * Each buffer by whole words, made once while sums go on over it: held by the buffer alone, so
 * the memory of a run that ended goes.
 *
 * @type {WeakMap<ArrayBufferLike, Int32Array>}
 */
const views = new WeakMap();
/**
 * `buffer`'s words, `end` of them at least: made anew where the buffer grew in place since.
 *
 * @param {ArrayBufferLike} buffer @param {number} end
 */
const wordsOf = (buffer, end)=>{
    let words = views.get(buffer);
    if (words === undefined || words.length < end)
    {
        words = new Int32Array(buffer, 0, Math.floor(buffer.byteLength / 4));
        views.set(buffer, words);
    }
    return words;
};

/** The four bytes from `from`, nought past the end. @param {Uint8Array} bytes @param {number} from */
const wordAt = (bytes, from)=>bytes[from] | bytes[from + 1] << 8 | bytes[from + 2] << 16
    | bytes[from + 3] << 24;
/**
 * `bytes` added to `lanes`: whole steps of them, but for a body's last part, whose odd bytes
 * at the end make a step filled with zeros.
 *
 * @param {Int32Array} lanes @param {Uint8Array} bytes
 */
export function addToSum(lanes, bytes){
    // One by one: taken apart as a list, an engine makes the list's iterator.
    let a = lanes[0];
    let b = lanes[1];
    let c = lanes[2];
    let d = lanes[3];
    const steps = Math.floor(bytes.length / SUM_STEP);
    let at = 0;
    if ((bytes.byteOffset & 3) === 0)
    {
        const from = bytes.byteOffset / 4;
        const end = from + steps * LANES;
        const words = wordsOf(bytes.buffer, end);
        for (let k = from; k < end; k += LANES)
        {
            a = Math.imul(a ^ words[k], PRIME);
            b = Math.imul(b ^ words[k + 1], PRIME);
            c = Math.imul(c ^ words[k + 2], PRIME);
            d = Math.imul(d ^ words[k + 3], PRIME);
            a = a << 13 | a >>> 19;
            b = b << 13 | b >>> 19;
            c = c << 13 | c >>> 19;
            d = d << 13 | d >>> 19;
        }
        at = steps * SUM_STEP;
    }
    for (; at < bytes.length; at += SUM_STEP)
    {
        a = Math.imul(a ^ wordAt(bytes, at), PRIME);
        b = Math.imul(b ^ wordAt(bytes, at + 4), PRIME);
        c = Math.imul(c ^ wordAt(bytes, at + 8), PRIME);
        d = Math.imul(d ^ wordAt(bytes, at + 12), PRIME);
        a = a << 13 | a >>> 19;
        b = b << 13 | b >>> 19;
        c = c << 13 | c >>> 19;
        d = d << 13 | d >>> 19;
    }
    lanes[0] = a;
    lanes[1] = b;
    lanes[2] = c;
    lanes[3] = d;
}
/** The sum of a body whole. @param {Uint8Array} bytes */
export function bodySum(bytes){
    addToSum(beginSum(whole), bytes);
    return endSum(whole, bytes.length);
}

/**
 * The sum of a body of `length` bytes, all of them added to `lanes`.
 *
 * @param {Int32Array} lanes @param {number} length
 */
export const endSum = (lanes, length)=>{
    let hash = length | 0;
    for (let k = 0; k < LANES; k++)
    {
        hash = Math.imul(hash ^ lanes[k], PRIME_TWO);
        hash ^= hash >>> 15;
    }
    hash = Math.imul(hash ^ hash >>> 13, PRIME);
    return (hash ^ hash >>> 16) >>> 0;
};
/** `bodySum`'s lanes. */
const whole = newSum();
