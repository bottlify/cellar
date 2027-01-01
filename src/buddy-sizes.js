/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The sizes of a buddy's blocks and of its lists: what `buddy.js` and its two sides share. */

/** A page: a segment's size is whole pages. */
export const UNIT = 4096;
/**
 * The smallest block, where a body's length is rounded to. The lists cost 9
 * bytes a grain of every segment (`createBuddy`): a smaller grain saves less
 * rounding than its lists take on the sizes a run asks for.
 */
export const GRAIN = 512;

/** @param {number} n */
export const log2 = n=>31 - Math.clz32(n);
/** @param {number} grains */
export const orderOf = grains=>(grains <= 1 ? 0 : log2(grains - 1) + 1);

/**
 * The bytes of the free block a body of `length` bytes is placed in: what
 * must be free, or made free, for it.
 *
 * @param {number} length
 */
export const blockOf = length=>GRAIN << orderOf(Math.ceil(length / GRAIN));

/** The bytes a body of `length` takes once placed. @param {number} length */
export const grainsOf = length=>Math.ceil(length / GRAIN) * GRAIN;

/**
 * Throws where `bytes` is no segment's size: a power of two from `UNIT` to
 * 1 GiB, so that a block's size and offset stay within the 32-bit words a
 * block is counted in.
 *
 * @param {number} bytes
 */
export const checkSegmentBytes = bytes=>{
    if (!Number.isInteger(bytes) || bytes < UNIT || bytes > 1 << 30 || (bytes & (bytes - 1)) !== 0)
    {
        throw new RangeError(
            `cache: a segment of ${bytes} bytes is not a power of two from ${UNIT} to 1 GiB`);
    }
};

/** The words of a buddy's lists (`store`) before its marks, of a segment of `bytes`. @param {number} bytes */
export const wordsOf = bytes=>2 * (log2(bytes / GRAIN) + 1) + 2 * (bytes / GRAIN) + 4;

/**
 * The bytes a buddy's lists take where they are kept in a memory (`store`):
 * its words, then a byte a grain.
 *
 * @param {number} bytes  the segment's size
 */
export const buddyBytes = bytes=>{
    checkSegmentBytes(bytes);
    return wordsOf(bytes) * 4 + bytes / GRAIN;
};

/**
 * What is thrown where the lists read at grain `at` are not whole, with what lies there.
 *
 * @param {{ ints: Int32Array, signed: Int8Array }} views  of the memory they lie in
 * @param {number} word  the lists' first @param {number} bytes  the segment's size
 * @param {number} at
 */
export const brokenLists = (views, word, bytes, at)=>{
    const grains = bytes / GRAIN;
    const owners = word + 2 * (log2(grains) + 1);
    const [lengths, given] = [owners + grains, owners + 2 * grains];
    const markOf = (/** @type {number} */ grain)=>views.signed[(word + wordsOf(bytes)) * 4 + grain];
    const about = Array.from({ length: 9 }, (_, k)=>at - 4 + k)
        .filter(grain=>grain >= 0 && grain < grains);
    const near = (/** @type {number} */ list)=>
        about.map(grain=>views.ints[list + grain]).join(' ');
    const inside = at >= 0 && at < grains;
    return new Error(`cache: a segment's room lists are not whole at ${at * GRAIN} of ${bytes}`
        + ` bytes: ${inside ? `mark ${markOf(at)}, length ${views.ints[lengths + at]}, owner ${
            views.ints[owners + at]}` : 'past their end'}; about it marks ${
            about.map(markOf).join(' ')}, lengths ${near(lengths)}, owners ${near(owners)}; ${
            views.ints[given]} bodies of ${views.ints[given + 1]} bytes counted`);
};
