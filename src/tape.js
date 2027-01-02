/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * tape - records a program's own code writes one after another, read where they lie (the crate's
 * `Tape`, `rust/src/tape.rs`): who writes takes room by a compare-and-swap of the head and stores a
 * record's length last, over zeros. One thread reads; where it is lies in words of its own, so any
 * thread asks whether it is past a place, and another reads on from there where it ended.
 */

import { whole } from './bell.js';
import { kernelOver } from './kernel.js';

/** The bytes of the reader's words: zeros before the first opening. */
export const TAPE_MARKS_BYTES = 16;
const READ = 0;
const BASE = 1;
const STARTING = 1;

/**
 * @typedef {Object} TapeOptions
 * @property {WebAssembly.Memory} memory  shared
 * @property {number} at  the first record's first byte; this, `head` and `marks` multiples of 4
 * @property {number} bytes
 * @property {number} head  the word of how many of them the writers took
 * @property {number} marks  `TAPE_MARKS_BYTES` of the reader's
 * @property {number} slack  more than the longest record: a writer that found no room is always
 *     followed by a start over
 */

/**
 * @typedef {Object} Tape
 * @property {() => number} read  the byte the reader goes on from, as it last said
 * @property {(from: number) => number} whole  where the whole records from byte `from` on end, and
 *     1 more where what follows is no record: a head that went back, a length none may have
 * @property {(to: number) => number} done  all before byte `to` is done with, made zeros: where the
 *     reader goes on from, `to` or the start. Said again with none to read before it sleeps
 * @property {() => number} now  the place past all there is room taken for, a word
 * @property {(place: number) => boolean} passed  whether the reader is done with all before it
 */

/**
 * Null where the crate does not reach (`kernelOver`).
 *
 * @param {TapeOptions} options @returns {Tape | null}
 */
export function openTape({ memory, at, bytes, head, marks, slack }){
    const words = [at, bytes, head, marks].map(one=>whole('tape', 'words,', one / 4));
    const [data, , headAt, marksAt] = words;
    whole('tape', 'a slack', slack, 8, bytes);
    const kernel = kernelOver(memory);
    if (kernel === null)
    {
        return null;
    }
    const mine = new Int32Array(memory.buffer, marks, TAPE_MARKS_BYTES / 4);
    return {
        read: ()=>Atomics.load(mine, READ) - (Atomics.load(mine, BASE) & ~STARTING) | 0,
        whole: from=>kernel.tape_whole(data, bytes, headAt, from),
        done: to=>kernel.tape_done(data, bytes, headAt, marksAt, slack, to),
        now: ()=>kernel.tape_now(headAt, marksAt),
        passed: place=>kernel.tape_passed(bytes, marksAt, place) === 1,
    };
}
