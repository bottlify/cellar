/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A copy between two views of one run's memory, whichever of its buffers each was made
 * over. A shared WebAssembly.Memory answers a new SharedArrayBuffer after each grow,
 * and every one of them starts at the memory's byte zero: a view's offset is its place
 * whatever buffer it is of, and the longest of two buffers holds both views' bytes.
 * Which buffers are one memory's is read from the run's head: a random mark written
 * there when the run is made (`markRun`), which no other memory carries.
 */

import { foursOf, moverOf } from './bytes.js';
import { isShared } from './memory64.js';

/** The head's magic, its first word: a memory Cellar made. */
export const RUN_MAGIC = 0x4d4c4543;
/** The head's two words of the run's mark: low 32 bits, then 21 high, never both zero. */
const MARK_WORD = 14;
/** The head's words read for the mark. */
const HEAD_WORDS = 16;

/**
 * Writes the run's mark into its head, before its magic is stored: 53 random bits.
 *
 * @param {Int32Array} head  the run's head from its first word
 */
export function markRun(head){
    // Never both zero: a head of zeros is a run without a mark.
    head[MARK_WORD] = (Math.random() * 2 ** 32) | 0;
    head[MARK_WORD + 1] = 1 + Math.floor(Math.random() * (2 ** 21 - 1));
}

/**
 * What is known of a buffer seen: its run's mark, its two words (zeros for none), and views
 * of all of it by the byte and by four, made once for it. By words: a number of
 * 53 bits is made on the heap at each read of it.
 *
 * @typedef {{ mark: Int32Array, bytes: Uint8Array, fours: Int32Array }} Seen
 */

/** @type {WeakMap<ArrayBufferLike, Seen>} */
const seen = new WeakMap();
const NOT_A_RUN = /** @type {Seen} */ ({ mark: new Int32Array(2), bytes: new Uint8Array(0),
    fours: new Int32Array(0) });

/** @param {ArrayBufferLike} buffer @returns {Seen} */
const seenOf = buffer=>{
    let one = seen.get(buffer);
    if (one === undefined)
    {
        one = NOT_A_RUN;
        if (isShared(buffer) && buffer.byteLength >= HEAD_WORDS * 4)
        {
            const head = new Int32Array(buffer, 0, HEAD_WORDS);
            const mark = head.slice(MARK_WORD, MARK_WORD + 2);
            if (Atomics.load(head, 0) === RUN_MAGIC && (mark[0] | mark[1]) !== 0)
            {
                one = { mark, bytes: new Uint8Array(buffer),
                    fours: new Int32Array(buffer, 0, Math.floor(buffer.byteLength / 4)) };
            }
        }
        seen.set(buffer, one);
    }
    return one;
};

/** Whether two buffers seen are one run's. @param {Seen} a @param {Seen} b */
const oneRun = (a, b)=>a !== NOT_A_RUN
    && (a === b || (a.mark[0] === b.mark[0] && a.mark[1] === b.mark[1]));

/**
 * Whether two buffers are one run's memory: the same object, or two of the buffers the
 * memory answered (a grow's, or a structured clone's - JavaScriptCore gives a memory
 * and its buffer posted in one message as objects of their own), both carrying its mark.
 *
 * @param {ArrayBufferLike} a @param {ArrayBufferLike} b
 * @returns {boolean}
 */
export function sameRun(a, b){
    if (a === b)
    {
        return true;
    }
    return oneRun(seenOf(a), seenOf(b));
}

/**
 * The few bytes at an end of a copy, from the last one where `up`.
 *
 * @param {Uint8Array} into @param {Uint8Array} source @param {number} at @param {number} from
 * @param {number} count @param {boolean} up
 */
const copyBytes = (into, source, at, from, count, up)=>{
    for (let k = 0; k < count; k++)
    {
        const one = up ? count - 1 - k : k;
        into[at + one] = source[from + one];
    }
};

/**
 * `length` bytes of `source` from `from` copied into `into` at `at`, within the run's memory both
 * lie in, where they do: by the crate where this thread has it open there, else one `copyWithin`
 * over the longer of their buffers, no view made after the first sight of a buffer. False, nothing
 * copied, where they are not of one run's memory or the range passes either view; the caller copies
 * then.
 *
 * @param {Uint8Array} into @param {number} at @param {Uint8Array} source
 * @param {number} from @param {number} length
 * @returns {boolean}
 */
export function copyWithinRun(into, at, source, from, length){
    // Not by `length`, which V8 13.6's Maglev has below zero from 2 GiB on.
    if (!(at >= 0 && from >= 0 && length >= 0 && at + length <= into.byteLength
        && from + length <= source.byteLength))
    {
        return false;
    }
    const { buffer } = into;
    const mover = moverOf(buffer, source.buffer);
    if (mover !== null)
    {
        const to = into.byteOffset;
        const start = source.byteOffset;
        const toPast = (to & 3) + (at & 3);
        const past = (start & 3) + (from & 3);
        mover.memory_copy(foursOf(to) + foursOf(at) + (toPast >>> 2),
            foursOf(start) + foursOf(from) + (past >>> 2), foursOf(length),
            toPast & 3 | (past & 3) << 2 | (length & 3) << 4);
        return true;
    }
    const one = seenOf(buffer);
    const other = buffer === source.buffer ? one : seenOf(source.buffer);
    if (!oneRun(one, other))
    {
        return false;
    }
    // By their fours: the bytes of a memory past 2 GiB are a number made on the heap.
    const all = one === other || one.fours.length >= other.fours.length ? one : other;
    const to = into.byteOffset;
    const start = source.byteOffset;
    // By fours, whose places are small integers: a place past 2^30 given to `copyWithin` is
    // a number made on the heap for each call. Whole fours at once, as most copies are.
    if (((to | at | start | from | length) & 3) === 0)
    {
        const four = foursOf(start) + foursOf(from);
        all.fours.copyWithin(foursOf(to) + foursOf(at), four, four + foursOf(length));
        return true;
    }
    const past = (to & 3) + (at & 3);
    if ((past - (start & 3) - (from & 3) & 3) !== 0)
    {
        const first = start + from;
        all.bytes.copyWithin(to + at, first, first + length);
        return true;
    }
    // Both as far past a four: the fours between, and the few bytes at each end apart.
    const head = Math.min(length, -past & 3);
    const tail = length - head & 3;
    const count = foursOf(length - head);
    const four = foursOf(to) + foursOf(at) + (past + 3 >>> 2);
    const ofFour = foursOf(start) + foursOf(from) + ((start & 3) + (from & 3) + 3 >>> 2);
    // The end first where it is copied up: a part written is never one still to be read.
    const up = four > ofFour;
    copyBytes(into, source, up ? at + length - tail : at, up ? from + length - tail : from,
        up ? tail : head, up);
    if (count > 0)
    {
        all.fours.copyWithin(four, ofFour, ofFour + count);
    }
    copyBytes(into, source, up ? at : at + length - tail, up ? from : from + length - tail,
        up ? head : tail, up);
    return true;
}
