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
/** Beside it, once a body was brought back from the disk: the next time is not its first. */
const BROUGHT = 4;
const PLACE = 3;
/** This run wrote the copy the disk has of it; and that copy was read since. */
const WRITTEN = 8;
const READ = 16;
/** Its name is under no prefix counted: `all` alone moves for it, the way every put runs. */
const PLAIN = 32;

/** The ages brought-back bodies are counted by: the first within a second, the last past two minutes. */
export const AGES_MS = Object.freeze([1000, 3000, 10_000, 30_000, 120_000]);

/**
 * `placedBytes`: the room in memory of those `hot`, their rounding with them.
 *
 * @typedef {{ hot: number, hotBytes: number, placedBytes: number, cold: number,
 *     coldBytes: number }} BodyCount
 */

/**
 * The bodies brought back from the disk to memory: how many times and their bytes, of them the
 * first time since the body was made (`first`), those an earlier run left and this one had not
 * read (`unread`), and the rest by how long before each was last read (`byAge`, by `AGES_MS`).
 *
 * @typedef {{ times: number, bytes: number, first: number, firstBytes: number, unread: number,
 *     byAge: number[] }} BroughtBack
 */

/**
 * The copies written to the disk by this run, how many and their bytes, and of them those that
 * left it - dropped, written anew, given up or gone by age - with no read of them there.
 *
 * `unreadBy`: the bytes of those by how they left: dropped by who made them, written anew under
 * the same name, given up as the disk was at its bound, gone by age, or otherwise.
 *
 * @typedef {{ times: number, bytes: number, unread: number, unreadBytes: number,
 *     unreadBy: { dropped: number, anew: number, evicted: number, old: number, other: number }
 * }} DiskWrites
 */

/** @returns {DiskWrites} */
const noneWritten = ()=>({ times: 0, bytes: 0, unread: 0, unreadBytes: 0,
    unreadBy: { dropped: 0, anew: 0, evicted: 0, old: 0, other: 0 } });
/** @returns {BodyCount} */
const nothing = ()=>({ hot: 0, hotBytes: 0, placedBytes: 0, cold: 0, coldBytes: 0 });
/** @returns {BroughtBack} */
const noneBack = ()=>({ times: 0, bytes: 0, first: 0, firstBytes: 0, unread: 0,
    byAge: new Array(AGES_MS.length + 1).fill(0) });
/** @param {BroughtBack} back */
const copyOf = back=>({ ...back, byAge: [...back.byAge] });

/** The prefixes counted at once: a bit each of a record's word, the lowest that it was asked. */
export const COUNTED_MOST = 30;
const ASKED = 1;

/**
 * @param {(id: number, prefix: string) => boolean} isUnder  whether a record's name begins so
 * @param {() => { hotBytes: number, placedBytes: number }} inMemory  the bytes of all bodies in
 *     memory and the room they take, which the segments know: not counted at each put
 */
export function openBodyCounts(isUnder, inMemory){
    // By record: where it is counted, and as what, so that it leaves as it came; and the
    // prefixes its name is under, asked once a name, not at each body put under it.
    let where = new Uint8Array(64);
    /** A record's length and its room in memory, side by side as both are read together. */
    let sizes = new Uint32Array(128);
    let under = new Int32Array(64);
    /** Of all: the bodies, and the bytes of those on the disk alone (`inMemory` has the rest). */
    const all = nothing();
    const allBack = noneBack();
    const allWrites = noneWritten();
    /**
     * By bit, from 1: the prefixes counted, null for a bit free.
     *
     * @type {({ prefix: string, count: BodyCount, back: BroughtBack, writes: DiskWrites,
     *     users: number } | null)[]}
     */
    const counted = [null];
    /** @param {BodyCount} count @param {number} id @param {1 | -1} by */
    const add = (count, id, by)=>{
        if ((where[id] & PLACE) === ON_DISK)
        {
            count.cold += by;
            count.coldBytes += by * sizes[id * 2];
            return;
        }
        count.hot += by;
        count.hotBytes += by * sizes[id * 2];
        count.placedBytes += by * sizes[id * 2 + 1];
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
            where[id] |= bits === ASKED ? PLAIN : 0;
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
        const [w, z, u] = [where, sizes, under];
        where = new Uint8Array(size);
        sizes = new Uint32Array(size * 2);
        under = new Int32Array(size);
        where.set(w);
        sizes.set(z);
        under.set(u);
    };
    /** @param {string} prefix */
    const bitOf = prefix=>counted.findIndex(one=>one !== null && one.prefix === prefix);
    /**
     * A copy of record `id`'s body written, or gone unread by way of `gone`.
     *
     * @param {number} id @param {keyof DiskWrites['unreadBy']} [gone]
     */
    const noteWrite = (id, gone)=>{
        for (let bits = underOf(id); bits !== 0; bits &= bits - 1)
        {
            const bit = 31 - Math.clz32(bits & -bits);
            const writes = bit === 0 ? allWrites : counted[bit]?.writes;
            if (writes !== undefined)
            {
                writes[gone ? 'unread' : 'times']++;
                writes[gone ? 'unreadBytes' : 'bytes'] += sizes[id * 2];
                writes.unreadBy[gone ?? 'other'] += gone ? sizes[id * 2] : 0;
            }
        }
    };
    const self = {
        /** Record `id` names something else from now on: no body of it is counted. @param {number} id */
        named(id){
            if (id < under.length)
            {
                under[id] = 0;
                where[id] = NOWHERE;
            }
        },
        /** Record `id`'s body counted no more, where it was. @param {number} id */
        leave(id){
            if (id >= where.length)
            {
                return;
            }
            const was = where[id];
            if ((was & (PLACE | PLAIN)) === (IN_MEMORY | PLAIN))
            {
                all.hot--;
                where[id] = was & ~PLACE;
            }
            else if ((was & PLACE) !== NOWHERE)
            {
                addToEach(id, -1);
                where[id] &= ~PLACE;
            }
        },
        /**
         * Record `id`'s body of `length` in memory now, in `room` bytes of it: a new body, or the
         * one it had (`same`), moved or brought back.
         *
         * @param {number} id @param {number} length @param {number} room @param {boolean} same
         */
        placed(id, length, room, same){
            id >= where.length && reach(id + 1);
            const was = where[id] & (PLACE | PLAIN);
            if (was === (IN_MEMORY | PLAIN))
            {
                // Over one in memory: as many bodies as there were.
                where[id] = same ? where[id] : was;
                sizes[id * 2] = length;
                sizes[id * 2 + 1] = room;
                return;
            }
            if ((was & PLACE) !== NOWHERE)
            {
                self.leave(id);
            }
            const is = (where[id] & (same ? -1 : PLAIN)) | IN_MEMORY;
            where[id] = is;
            sizes[id * 2] = length;
            sizes[id * 2 + 1] = room;
            if ((is & PLAIN) !== 0)
            {
                all.hot++;
                return;
            }
            addToEach(id, 1);
        },
        /** What is put in record `id` next is a new body, never brought back. @param {number} id */
        anew(id){
            self.leave(id);
            if (id < where.length)
            {
                where[id] &= PLAIN;
            }
        },
        /** Record `id`'s body on the disk alone, if it is there, counted no more. @param {number} id */
        leaveDisk(id){
            if (id < where.length && (where[id] & PLACE) === ON_DISK)
            {
                self.leave(id);
            }
        },
        /** And on the disk alone. @param {number} id @param {number} length */
        cold(id, length){
            self.leave(id);
            id >= where.length && reach(id + 1);
            where[id] |= ON_DISK;
            sizes[id * 2] = length;
            addToEach(id, 1);
        },
        /**
         * Record `id`'s body, placed, came back from the disk, last read `ageMs` before, -1 for
         * one not read in this run.
         *
         * @param {number} id @param {number} ageMs
         */
        broughtBack(id, ageMs){
            const first = (where[id] & BROUGHT) === 0;
            where[id] |= BROUGHT | READ;
            let at = 0;
            while (at < AGES_MS.length && ageMs >= AGES_MS[at])
            {
                at++;
            }
            const length = sizes[id * 2];
            for (let bits = underOf(id); bits !== 0; bits &= bits - 1)
            {
                const bit = 31 - Math.clz32(bits & -bits);
                const back = bit === 0 ? allBack : counted[bit]?.back;
                if (back === undefined)
                {
                    continue;
                }
                back.times++;
                back.bytes += length;
                back.first += first ? 1 : 0;
                back.firstBytes += first ? length : 0;
                if (ageMs < 0)
                {
                    back.unread++;
                }
                else
                {
                    back.byAge[at]++;
                }
            }
        },
        /** Record `id`'s body, counted here, was written to the disk by this run. @param {number} id */
        written(id){
            where[id] = (where[id] & ~READ) | WRITTEN;
            noteWrite(id);
        },
        /** The disk's copy of record `id`'s body was read into its caller's place. @param {number} id */
        readThere(id){
            where[id] |= READ;
        },
        /**
         * The disk's copy of record `id`'s body is its no more, gone by way of `door`.
         *
         * @param {number} id @param {keyof DiskWrites['unreadBy']} [door]
         */
        copyGone(id, door = 'other'){
            if ((where[id] & (WRITTEN | READ)) === WRITTEN)
            {
                noteWrite(id, door);
            }
            where[id] &= ~(WRITTEN | READ);
        },
        /**
         * What was written under `prefix` since it is counted, all with none given; null for one
         * not counted. A copy written before that may be among the unread.
         *
         * @param {string | null} prefix @returns {DiskWrites | null}
         */
        writesOf(prefix){
            const writes = prefix === null ? allWrites : counted[bitOf(prefix)]?.writes;
            return writes === undefined ? null
                : { ...writes, unreadBy: { ...writes.unreadBy } };
        },
        /**
         * What came back under `prefix` since it is counted, all with none given; null for one
         * not counted.
         *
         * @param {string | null} prefix
         */
        backOf(prefix){
            const back = prefix === null ? allBack : counted[bitOf(prefix)]?.back;
            return back === undefined ? null : copyOf(back);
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
                counted[bit] = { prefix, count: nothing(), back: noneBack(),
                    writes: noneWritten(), users: 0 };
                // Every name asked again: one of no body now is when it has one.
                under.fill(0);
                for (let id = 0; id < where.length; id++)
                {
                    where[id] &= ~PLAIN;
                }
                for (let id = 0; id < where.length; id++)
                {
                    (where[id] & PLACE) !== NOWHERE && (underOf(id) & 1 << bit) !== 0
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
            const now = { ...known, ...prefix === null ? inMemory() : {} };
            for (const id of less)
            {
                if ((where[id] & PLACE) === IN_MEMORY
                    && (prefix === null || (underOf(id) & 1 << bit) !== 0))
                {
                    add(now, id, -1);
                }
            }
            return now;
        },
        /** The bytes of the lists. */
        bytes: ()=>where.byteLength + sizes.byteLength + under.byteLength,
    };
    return self;
}
