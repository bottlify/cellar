/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { checkName } from './shared.js';

/**
 * The bytes in memory of the bodies under each bounded prefix (`openKeeper({ hotMost })`),
 * and those bodies by how long ago each was read.
 */

/** More records than an index has: an age and a record make one number to sort by. */
const RECORDS = 2 ** 21;

/**
 * One prefix's bound. `ids`: the records whose bodies are counted, the first `count` of them.
 * `keys` and `ticks`: those listed by age and the stamps they had, from `next` to `listed`.
 * `writing`: a body a put wrote a part of, gone on with first; -1 for none.
 *
 * @typedef {{ prefix: string, most: number, hot: number, peak: number, ids: Int32Array,
 *     count: number, keys: Float64Array, ticks: Int32Array, listed: number, next: number,
 *     writing: number, cooled: number, cooledBytes: number, dropped: number }} HotBound
 */

/**
 * @param {Record<string, number> | undefined} asked  bytes by prefix
 * @param {number} mostRecords  the records an index has at most
 * @returns {HotBound[]}
 */
export function hotBoundsOf(asked, mostRecords){
    if (mostRecords > RECORDS)
    {
        throw new Error(`cache: ${mostRecords} records do not fit the order of a bound`);
    }
    const prefixes = Object.keys(asked ?? {});
    return prefixes.map(prefix=>{
        checkName(prefix);
        const most = /** @type {Record<string, number>} */ (asked)[prefix];
        if (prefix === '' || !(Number.isFinite(most) && most >= 0))
        {
            throw new RangeError(`cache: hotMost of '${prefix}': ${most} bytes`);
        }
        const inside = prefixes.find(other=>other !== prefix && other.startsWith(prefix));
        if (inside !== undefined)
        {
            throw new RangeError(`cache: hotMost names '${inside}' within '${prefix}'`);
        }
        return { prefix, most, hot: 0, peak: 0, ids: new Int32Array(64), count: 0,
            keys: new Float64Array(0), ticks: new Int32Array(0), listed: 0, next: 0, writing: -1,
            cooled: 0, cooledBytes: 0, dropped: 0 };
    });
}

/** @param {Int32Array} words @param {number} length */
const longer = (words, length)=>{
    const grown = new Int32Array(Math.max(length, words.length * 2));
    grown.set(words);
    return grown;
};

/**
 * Which bound each record's body is counted in, and where.
 *
 * @param {HotBound[]} bounds
 */
export function openHotCount(bounds){
    /** By record: the bound it is counted in, from 1, and its place in that one's `ids`. */
    let inBound = new Int32Array(0);
    let placeOf = new Int32Array(0);
    const self = {
        /** Record `id`'s bound, or null where its body is counted in none. @param {number} id */
        boundOf: id=>id < inBound.length && inBound[id] !== 0 ? bounds[inBound[id] - 1] : null,

        /** @param {number} id @param {HotBound} bound @param {number} bytes */
        count(id, bound, bytes){
            if (id >= inBound.length)
            {
                inBound = longer(inBound, id + 1);
                placeOf = longer(placeOf, id + 1);
            }
            if (bound.count === bound.ids.length)
            {
                bound.ids = longer(bound.ids, bound.count + 1);
            }
            inBound[id] = bounds.indexOf(bound) + 1;
            placeOf[id] = bound.count;
            bound.ids[bound.count++] = id;
            bound.hot += bytes;
            bound.peak = Math.max(bound.peak, bound.hot);
        },

        /** Record `id`'s body of `bytes` leaves memory. @param {number} id @param {number} bytes */
        leave(id, bytes){
            const bound = self.boundOf(id);
            if (bound === null)
            {
                return;
            }
            const last = bound.ids[--bound.count];
            bound.ids[placeOf[id]] = last;
            placeOf[last] = placeOf[id];
            inBound[id] = 0;
            bound.hot -= bytes;
        },

        /**
         * `bound`'s bodies listed, the longest unread first.
         *
         * @param {HotBound} bound @param {(id: number) => number} tickOf
         * @param {(tick: number) => number} ageOf
         */
        list(bound, tickOf, ageOf){
            if (bound.keys.length < bound.count)
            {
                bound.keys = new Float64Array(bound.ids.length);
                bound.ticks = new Int32Array(bound.ids.length);
            }
            for (let i = 0; i < bound.count; i++)
            {
                const id = bound.ids[i];
                bound.keys[i] = (2 ** 31 - ageOf(tickOf(id))) * RECORDS + id;
            }
            bound.keys.subarray(0, bound.count).sort();
            for (let i = 0; i < bound.count; i++)
            {
                bound.ticks[i] = tickOf(bound.keys[i] % RECORDS);
            }
            bound.listed = bound.count;
            bound.next = 0;
        },

        /**
         * The next body listed that was not read since and is counted still, -1 for none.
         *
         * @param {HotBound} bound @param {(id: number) => number} tickOf
         */
        next(bound, tickOf){
            while (bound.next < bound.listed)
            {
                const i = bound.next++;
                const id = bound.keys[i] % RECORDS;
                if (self.boundOf(id) === bound && tickOf(id) === bound.ticks[i])
                {
                    return id;
                }
            }
            return -1;
        },

        /** The bytes of the lists. */
        bytes: ()=>bounds.reduce((sum, { ids, keys, ticks })=>sum + ids.byteLength
            + keys.byteLength + ticks.byteLength, inBound.byteLength + placeOf.byteLength),
    };
    return self;
}
