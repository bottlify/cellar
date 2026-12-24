/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many bodies a keeper has and their bytes, in memory and on the disk alone, all of them and
 * those under each prefix asked for: kept as each body comes and goes, so that a report reads a
 * few numbers and not every record. Counted on the keeper's thread, the only one that places a
 * body or takes one out.
 */

/** Where a record's body is counted. */
const NOWHERE = 0;
const IN_MEMORY = 1;
const ON_DISK = 2;

/**
 * `placedBytes`: the room in memory of those `hot`, their rounding with them.
 *
 * @typedef {{ hot: number, hotBytes: number, placedBytes: number, cold: number,
 *     coldBytes: number }} BodyCount
 */

/** @returns {BodyCount} */
const nothing = ()=>({ hot: 0, hotBytes: 0, placedBytes: 0, cold: 0, coldBytes: 0 });

/** The prefixes counted at once: a bit each of a record's word, the lowest that it was asked. */
export const COUNTED_MOST = 30;
const ASKED = 1;

/**
 * @param {(id: number, prefix: string) => boolean} isUnder  whether a record's name begins so
 */
export function openBodyCounts(isUnder){
    // By record: where it is counted, and as what, so that it leaves as it came; and the
    // prefixes its name is under, asked once a name, not at each body put under it.
    let where = new Uint8Array(64);
    let lengths = new Uint32Array(64);
    let rooms = new Uint32Array(64);
    let under = new Int32Array(64);
    const all = nothing();
    /**
     * By bit, from 1: the prefixes counted, null for a bit free.
     *
     * @type {({ prefix: string, count: BodyCount, users: number } | null)[]}
     */
    const counted = [null];
    /** @param {BodyCount} count @param {number} id @param {1 | -1} by */
    const add = (count, id, by)=>{
        if (where[id] === ON_DISK)
        {
            count.cold += by;
            count.coldBytes += by * lengths[id];
            return;
        }
        count.hot += by;
        count.hotBytes += by * lengths[id];
        count.placedBytes += by * rooms[id];
    };
    /** The bits of the prefixes record `id`'s name is under. @param {number} id */
    const underOf = id=>{
        if (under[id] === 0)
        {
            let bits = ASKED;
            for (let bit = 1; bit < counted.length; bit++)
            {
                const one = counted[bit];
                bits |= one !== null && isUnder(id, one.prefix) ? 1 << bit : 0;
            }
            under[id] = bits;
        }
        return under[id];
    };
    /** @param {number} id @param {1 | -1} by */
    const addToEach = (id, by)=>{
        add(all, id, by);
        for (let bits = underOf(id) & ~ASKED; bits !== 0; bits &= bits - 1)
        {
            const one = counted[31 - Math.clz32(bits & -bits)];
            one !== null && add(one.count, id, by);
        }
    };
    /** @param {number} records */
    const reach = records=>{
        const size = Math.max(records, where.length * 2);
        const [w, l, r, u] = [where, lengths, rooms, under];
        where = new Uint8Array(size);
        lengths = new Uint32Array(size);
        rooms = new Uint32Array(size);
        under = new Int32Array(size);
        where.set(w);
        lengths.set(l);
        rooms.set(r);
        under.set(u);
    };
    /** @param {string} prefix */
    const bitOf = prefix=>counted.findIndex(one=>one !== null && one.prefix === prefix);
    const self = {
        /** Record `id` names something else from now on: no body of it is counted. @param {number} id */
        named(id){
            if (id < under.length)
            {
                under[id] = 0;
            }
        },
        /** Record `id`'s body counted no more, where it was. @param {number} id */
        leave(id){
            if (id < where.length && where[id] !== NOWHERE)
            {
                addToEach(id, -1);
                where[id] = NOWHERE;
            }
        },
        /**
         * Record `id`'s body of `length` in memory now, in `room` bytes of it.
         *
         * @param {number} id @param {number} length @param {number} room
         */
        placed(id, length, room){
            self.leave(id);
            id >= where.length && reach(id + 1);
            where[id] = IN_MEMORY;
            lengths[id] = length;
            rooms[id] = room;
            addToEach(id, 1);
        },
        /** And on the disk alone. @param {number} id @param {number} length */
        cold(id, length){
            self.leave(id);
            id >= where.length && reach(id + 1);
            where[id] = ON_DISK;
            lengths[id] = length;
            addToEach(id, 1);
        },
        /**
         * The bodies under `prefix` counted from now on, those there now with them: what ends it,
         * once each that asked said so.
         *
         * @param {string} prefix
         */
        count(prefix){
            let bit = bitOf(prefix);
            if (bit < 0)
            {
                bit = counted.indexOf(null, 1);
                bit = bit < 0 ? counted.length : bit;
                if (bit > COUNTED_MOST)
                {
                    throw new RangeError(`cache: ${COUNTED_MOST} prefixes are counted already`);
                }
                counted[bit] = { prefix, count: nothing(), users: 0 };
                // Every name asked again: one of no body now is when it has one.
                under.fill(0);
                for (let id = 0; id < where.length; id++)
                {
                    where[id] !== NOWHERE && (underOf(id) & 1 << bit) !== 0
                        && add(/** @type {any} */ (counted[bit]).count, id, 1);
                }
            }
            const known = /** @type {NonNullable<typeof counted[0]>} */ (counted[bit]);
            known.users++;
            let done = false;
            return ()=>{
                if (!done && --known.users === 0)
                {
                    // Its bit may be another prefix's next: that one asks every name again.
                    counted[bit] = null;
                }
                done = true;
            };
        },
        /**
         * What is counted under `prefix`, all with none given; null for one not counted. Less
         * the records of `less`, whose bodies were given up and not taken back yet.
         *
         * @param {string | null} prefix @param {number[]} less @returns {BodyCount | null}
         */
        of(prefix, less){
            const bit = prefix === null ? 0 : bitOf(prefix);
            const known = prefix === null ? all : counted[bit]?.count;
            if (known === undefined)
            {
                return null;
            }
            const now = { ...known };
            for (const id of less)
            {
                if (where[id] === IN_MEMORY && (prefix === null || (underOf(id) & 1 << bit) !== 0))
                {
                    add(now, id, -1);
                }
            }
            return now;
        },
        /** The bytes of the lists. */
        bytes: ()=>where.byteLength + lengths.byteLength + rooms.byteLength + under.byteLength,
    };
    return self;
}
