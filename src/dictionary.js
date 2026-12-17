/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * dictionary - strings that only grow, each named by a word any thread reads:
 * the names a journal's records carry as numbers, interned once.
 *
 * An entry is a string's UTF-16 units, one byte each where every unit is below
 * 256 and two where one is not (`writeUnits`' widths), so a string comes back
 * unit for unit, a lone surrogate included. Its word is its place, from 1: a
 * record's word 0 is no string. The entries are published by a count: a
 * writer writes an entry's units and its end, then stores the count one more,
 * and a reader loads the count before it reads an entry below it - a store and
 * a load that synchronize, so the units an entry is read with are the ones
 * written. Nothing published is ever written again, so a reader needs no
 * check after its copy and holds nothing a writer waits for.
 *
 * Many writers, any thread each, intern under one lock (`lockOwned`): a writer
 * is opened with its thread's identity, and a writer said gone mid-intern
 * leaves nothing to repair - its entry is not counted, so the next writer
 * writes over it, and its lock is broken on the way. The words of the table a
 * string is found by (`wordOf`, open addressing by the string's hash) hold a
 * word, written before the count that publishes it: a word past the count is
 * an entry a writer did not finish, and reads as a slot free. An opening with
 * no identity reads only.
 *
 *     word 0  layout       word 3  slots of the table (a power of two)
 *     word 1  entries      word 4  the count published
 *     word 2  bytes        word 5  the writers' lock: its holder's id
 *     word 6  refused: interns a full dictionary refused
 *     byte 64 the ends: an entry's end in the bytes, its width in the top bit
 *     then    the table's slots: 0 free, else a word
 *     then    the bytes
 */

import { WrongLayout, alignUp, placeIn } from './bytes.js';
import { lockOwned, unlockOwned } from './identity.js';
import { sharedOnly, whole } from './bell.js';
import { narrowText, readUnits, writeUnits } from './text.js';

const LAYOUT = 0;
const ENTRIES = 1;
const BYTES = 2;
const SLOTS = 3;
const COUNT = 4;
const LOCK = 5;
const REFUSED = 6;
const HEAD_BYTES = 64;
const DICTIONARY_LAYOUT = 0x44494301;
/** An end's top bit: the entry is two bytes a unit. */
const WIDE = 0x80000000;
/** The most entries and bytes: an end and a word stay below the width bit. */
const MOST = 2 ** 30;

/**
 * Where a dictionary lies: byte `at` of a shared buffer. A plain value: posted
 * to another thread as it is, which opens it there.
 *
 * @typedef {{ buffer: SharedArrayBuffer, at: number }} DictionaryMemory
 */

/** The table's slots for `entries`: a power of two, at least twice as many. @param {number} entries */
const slotsOf = entries=>2 ** Math.ceil(Math.log2(entries * 2));

/**
 * The bytes a dictionary of `entries` strings and `bytes` bytes of their units
 * takes where it is placed (`createDictionaryMemory`'s `memory` and `at`).
 *
 * @param {{ entries: number, bytes: number }} options
 */
export const dictionaryBytes = ({ entries, bytes })=>alignUp(HEAD_BYTES
    + 4 * whole('dictionary', 'a count of entries', entries, 1, MOST)
    + 4 * slotsOf(entries) + whole('dictionary', 'a count of bytes', bytes, 1, MOST), 64);

/**
 * The memory of a new dictionary, empty: at byte `at` of `memory` (a range of one
 * shared memory, `dictionaryBytes` long, as every primitive is placed), or in a
 * buffer of its own.
 *
 * @param {{ entries: number, bytes: number, memory?: WebAssembly.Memory | SharedArrayBuffer,
 *     at?: number }} options
 * @returns {DictionaryMemory}
 */
export function createDictionaryMemory({ entries, bytes, memory, at }){
    const place = placeIn('dictionary', { memory, at }, dictionaryBytes({ entries, bytes }));
    const head = new Int32Array(place.buffer, place.at, HEAD_BYTES / 4);
    head[ENTRIES] = entries;
    head[BYTES] = bytes;
    head[SLOTS] = slotsOf(entries);
    Atomics.store(head, LAYOUT, DICTIONARY_LAYOUT);
    return { buffer: /** @type {SharedArrayBuffer} */ (place.buffer), at: place.at };
}

/** FNV-1a over a string's UTF-16 units. @param {string} text */
const hashOf = text=>{
    let hash = 0x811c9dc5;
    for (let n = 0; n < text.length; n++)
    {
        hash = Math.imul(hash ^ text.charCodeAt(n), 0x01000193);
    }
    return hash >>> 0;
};

/**
 * Opens a dictionary on any thread from its memory as it was made or posted. With
 * `identity` (its thread's, `identities.join()`) it interns; with none it reads.
 * Memory that holds no dictionary of this layout is `WrongLayout`.
 *
 * @param {DictionaryMemory} memory
 * @param {{ identity?: import('./identity.js').Identity }} [options]
 */
export function openDictionary({ buffer, at = 0 }, { identity } = {}){
    sharedOnly(buffer, 'dictionary');
    if (!Number.isInteger(at) || at < 0 || at % 64 !== 0 || at + HEAD_BYTES > buffer.byteLength)
    {
        throw new RangeError(`dictionary: a place of ${at}`);
    }
    const head = new Int32Array(buffer, at, HEAD_BYTES / 4);
    const entries = Atomics.load(head, ENTRIES);
    const room = Atomics.load(head, BYTES);
    const slots = Atomics.load(head, SLOTS);
    if (Atomics.load(head, LAYOUT) !== DICTIONARY_LAYOUT || !(entries >= 1 && entries <= MOST
        && room >= 1 && room <= MOST && slots === slotsOf(entries))
        || at + dictionaryBytes({ entries, bytes: room }) > buffer.byteLength)
    {
        throw new WrongLayout('dictionary', { at });
    }
    const ends = new Uint32Array(buffer, at + HEAD_BYTES, entries);
    const table = new Int32Array(buffer, at + HEAD_BYTES + 4 * entries, slots);
    const bytes = new Uint8Array(buffer, at + HEAD_BYTES + 4 * entries + 4 * slots, room);

    /** Where entry `word`'s units start in the bytes. @param {number} word */
    const startOf = word=>(word === 1 ? 0 : ends[word - 2] & ~WIDE) >>> 0;
    /**
     * Whether published entry `word` is `text`, unit for unit, with no string made.
     *
     * @param {number} word @param {string} text
     */
    const holds = (word, text)=>{
        const end = ends[word - 1];
        const wide = (end & WIDE) !== 0;
        const from = startOf(word);
        if (((end & ~WIDE) >>> 0) - from !== text.length * (wide ? 2 : 1))
        {
            return false;
        }
        for (let n = 0; n < text.length; n++)
        {
            const unit = wide ? bytes[from + 2 * n] | bytes[from + 2 * n + 1] << 8
                : bytes[from + n];
            if (unit !== text.charCodeAt(n))
            {
                return false;
            }
        }
        return true;
    };
    /** The slot the last `probe` stopped at: where its string lies, or may be added. */
    let probed = 0;
    /**
     * `text`'s word, 0 where it has none; the slot it lies in, or the first free one
     * its probe met (a word past `count`, a writer's unfinished, is free), left in
     * `probed` - not an object answered, which every lookup would make.
     *
     * @param {string} text @param {number} count
     */
    const probe = (text, count)=>{
        for (let slot = hashOf(text) & (slots - 1); ; slot = (slot + 1) & (slots - 1))
        {
            const word = Atomics.load(table, slot);
            if (word === 0 || word > count)
            {
                probed = slot;
                return 0;
            }
            if (holds(word, text))
            {
                probed = slot;
                return word;
            }
        }
    };
    /**
     * `intern`'s and `internIfRoom`'s one body: `text`'s word, added where it has
     * none; where the dictionary has no room for it, the refusal counted, then thrown,
     * or 0 answered where `ifRoom`.
     *
     * @param {string} text @param {boolean} ifRoom
     */
    const add = (text, ifRoom)=>{
        if (identity === undefined)
        {
            throw new Error('dictionary: opened with no identity, it reads only');
        }
        if (typeof text !== 'string')
        {
            throw new TypeError(`dictionary: ${typeof text} interned, not a string`);
        }
        const seen = probe(text, Atomics.load(head, COUNT));
        if (seen !== 0)
        {
            return seen;
        }
        identity.check();
        lockOwned(head, LOCK, identity, null, 'dictionary');
        try
        {
            // Under the lock the count is this writer's to move: looked up again,
            // as another may have added it since.
            const count = Atomics.load(head, COUNT);
            const word = probe(text, count);
            if (word !== 0)
            {
                return word;
            }
            const slot = probed;
            const wide = !narrowText(text);
            const from = startOf(count + 1);
            const written = count < entries ? writeUnits(bytes, from, text, room, wide) : -1;
            if (written < 0)
            {
                Atomics.add(head, REFUSED, 1);
                if (ifRoom)
                {
                    return 0;
                }
                throw new RangeError(`dictionary: full - ${count} of ${entries} entries,`
                    + ` ${from} of ${room} bytes used, and ${text.length} units asked`);
            }
            ends[count] = (from + written) | (wide ? WIDE : 0);
            Atomics.store(table, slot, count + 1);
            // Last: the count publishes the entry, its units and its end before it.
            Atomics.store(head, COUNT, count + 1);
            return count + 1;
        }
        finally
        {
            unlockOwned(head, LOCK, identity);
        }
    };

    return {
        /** The memory, to post to another thread. */
        memory: { buffer, at },
        /** The entries published now: the last word. */
        count: ()=>Atomics.load(head, COUNT),
        /**
         * The string of word `word`, once its count is published; undefined for a word
         * not published (yet), or no entry's.
         *
         * @param {number} word
         */
        text(word){
            const count = Atomics.load(head, COUNT);
            if (!(Number.isInteger(word) && word >= 1 && word <= count))
            {
                return undefined;
            }
            const end = ends[word - 1];
            const wide = (end & WIDE) !== 0;
            const from = startOf(word);
            return readUnits(bytes, from, (((end & ~WIDE) >>> 0) - from) / (wide ? 2 : 1), wide);
        },
        /**
         * The word of `text` published, 0 where it has none: a reader's lookup,
         * no lock.
         *
         * @param {string} text
         */
        wordOf: (/** @type {string} */ text)=>probe(String(text), Atomics.load(head, COUNT)),
        /**
         * The word of `text`, added where it has none: the same word every time, on
         * every thread. Throws a `RangeError` where the dictionary has no room for it -
         * its entries or its bytes used - and counts the refusal; for an opening with
         * no identity, which reads only.
         *
         * @param {string} text
         */
        intern: (/** @type {string} */ text)=>add(text, false),
        /**
         * `intern` that answers 0 where the dictionary has no room for `text`, rather
         * than throw - for a writer with somewhere else to put a string, as `placeIfRoom`
         * is `place`'s (spans); counted in `figures().refused` all the same.
         *
         * @param {string} text
         */
        internIfRoom: (/** @type {string} */ text)=>add(text, true),
        /** Its figures: entries and bytes used, and the interns refused for want of room. */
        figures(){
            const count = Atomics.load(head, COUNT);
            return { entries: count, entriesMost: entries,
                usedBytes: count === 0 ? 0 : (ends[count - 1] & ~WIDE) >>> 0, roomBytes: room,
                refused: Atomics.load(head, REFUSED) };
        },
    };
}

/** @typedef {ReturnType<typeof openDictionary>} Dictionary */
