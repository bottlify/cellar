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
 * What is known of a buffer seen: its run's mark (0 for none) and a view of all of it,
 * made once for it.
 *
 * @typedef {{ mark: number, bytes: Uint8Array }} Seen
 */

/** @type {WeakMap<ArrayBufferLike, Seen>} */
const seen = new WeakMap();
const NOT_A_RUN = /** @type {Seen} */ ({ mark: 0, bytes: new Uint8Array(0) });

/** @param {ArrayBufferLike} buffer @returns {Seen} */
const seenOf = buffer=>{
    let one = seen.get(buffer);
    if (one === undefined)
    {
        one = NOT_A_RUN;
        if (isShared(buffer) && buffer.byteLength >= HEAD_WORDS * 4)
        {
            const head = new Int32Array(buffer, 0, HEAD_WORDS);
            const mark = (head[MARK_WORD + 1] >>> 0) * 2 ** 32 + (head[MARK_WORD] >>> 0);
            if (Atomics.load(head, 0) === RUN_MAGIC && mark !== 0)
            {
                one = { mark, bytes: new Uint8Array(buffer) };
            }
        }
        seen.set(buffer, one);
    }
    return one;
};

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
    const mark = seenOf(a).mark;
    return mark !== 0 && mark === seenOf(b).mark;
}

/**
 * `length` bytes of `source` from `from` copied into `into` at `at`, within the run's
 * memory both lie in, where they do: one `copyWithin` over the longer of their buffers,
 * no view made after the first sight of a buffer. False, nothing copied, where they are
 * not of one run's memory or the range passes either view; the caller copies then.
 *
 * @param {Uint8Array} into @param {number} at @param {Uint8Array} source
 * @param {number} from @param {number} length
 * @returns {boolean}
 */
export function copyWithinRun(into, at, source, from, length){
    if (!(at >= 0 && from >= 0 && length >= 0 && at + length <= into.length
        && from + length <= source.length))
    {
        return false;
    }
    if (into.buffer !== last.into || source.buffer !== last.source)
    {
        // A copier copies between the same two buffers call after call: they are
        // looked up only when one changes, two identity compares otherwise.
        const to = seenOf(into.buffer);
        const of = into.buffer === source.buffer ? to : seenOf(source.buffer);
        last.into = into.buffer;
        last.source = source.buffer;
        last.bytes = to.mark === 0 || to.mark !== of.mark ? null
            : (to.bytes.length >= of.bytes.length ? to : of).bytes;
    }
    if (last.bytes === null)
    {
        return false;
    }
    const start = source.byteOffset + from;
    last.bytes.copyWithin(into.byteOffset + at, start, start + length);
    return true;
}

/**
 * The two buffers `copyWithinRun` copied between last, and the view it copied within
 * (null where they are not of one run's memory): kept until a copy between others, so
 * at most two buffers outlive their last use by one copy.
 */
const last = { into: /** @type {ArrayBufferLike | null} */ (null),
    source: /** @type {ArrayBufferLike | null} */ (null),
    bytes: /** @type {Uint8Array | null} */ (null) };
