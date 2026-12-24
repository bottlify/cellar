/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The room bodies left, watched for a write by whoever had it (`openKeeper({ watchLeft })`): a
 * view taken before a body was let go of and written after lands in the next one's bytes, or in
 * the keeper's own lists, and what fails is far from who did it. Room given back is filled with
 * a pattern, and looked at before it is given again, before its pages go back to the memory and
 * at each sweep: where the pattern is broken, who had the room is told. For a test and a hunt:
 * it writes and reads each body's room once more.
 */

const PATTERN = 0xdb;
const WORD = 0xdbdbdbdb | 0;
/** How many bytes of a write are shown. */
const SHOWN = 16;

/**
 * A write into room after it was given back: `name` whose it was, `at` its first byte from that
 * body's start and `length` to its last, `bytes` the first of them, `ms` since it was given back
 * at the most, `seen` what the keeper was about when it looked.
 *
 * @typedef {{ name: string, at: number, length: number, bytes: number[], ms: number,
 *     seen: 'grant' | 'give' | 'sweep', place: number }} LateWrite
 */

/**
 * @param {{ bytesTo: (end: number) => Uint8Array, now: () => number,
 *     told: (write: LateWrite) => void }} options  `bytesTo`: the memory, as far as `end`
 */
export function openLeftRooms({ bytesTo, now, told }){
    /** By where each begins; none runs into another. @type {{ from: number, end: number, start: number, name: string, since: number }[]} */
    const rooms = [];
    const counts = { given: 0, looked: 0, found: 0 };
    /** The first room that ends past `at`. @param {number} at */
    const firstPast = at=>{
        let low = 0;
        let high = rooms.length;
        while (low < high)
        {
            const middle = (low + high) >>> 1;
            if (rooms[middle].end > at)
            {
                high = middle;
            }
            else
            {
                low = middle + 1;
            }
        }
        return low;
    };
    /**
     * `[from, end)` of `room` held against the pattern, a write told and the pattern laid again,
     * so that it is told once.
     *
     * @param {typeof rooms[0]} room @param {number} from @param {number} end
     * @param {LateWrite['seen']} seen
     */
    const look = (room, from, end, seen)=>{
        counts.looked++;
        const bytes = bytesTo(end);
        const words = new Int32Array(bytes.buffer, from, (end - from) >>> 2);
        let k = 0;
        while (k < words.length && words[k] === WORD)
        {
            k++;
        }
        let first = from + 4 * k;
        while (first < end && bytes[first] === PATTERN)
        {
            first++;
        }
        if (first === end)
        {
            return;
        }
        let last = end - 1;
        while (bytes[last] === PATTERN)
        {
            last--;
        }
        const write = { name: room.name, at: first - room.start, length: last + 1 - first,
            bytes: Array.from(bytes.subarray(first, Math.min(last + 1, first + SHOWN))),
            ms: now() - room.since, seen, place: first };
        bytes.fill(PATTERN, from, end);
        counts.found++;
        told(write);
    };
    /**
     * `[from, end)` watched no more, looked at first.
     *
     * @param {number} from @param {number} end @param {LateWrite['seen']} seen
     */
    const drop = (from, end, seen)=>{
        const at = firstPast(from);
        const kept = [];
        let past = at;
        for (; past < rooms.length && rooms[past].from < end; past++)
        {
            const room = rooms[past];
            look(room, Math.max(from, room.from), Math.min(end, room.end), seen);
            room.from < from && kept.push({ ...room, end: from });
            room.end > end && kept.push({ ...room, from: end });
        }
        rooms.splice(at, past - at, ...kept);
    };
    return {
        /**
         * The room `[from, end)` given back by the body `name`, which began at `start`.
         *
         * @param {number} from @param {number} end @param {string} name
         */
        left(from, end, name){
            counts.given++;
            drop(from, end, 'grant');
            bytesTo(end).fill(PATTERN, from, end);
            rooms.splice(firstPast(from), 0, { from, end, start: from, name, since: now() });
        },
        /** `[from, end)` is a body's again. @param {number} from @param {number} end */
        granted: (from, end)=>drop(from, end, 'grant'),
        /** Its pages go back to the memory, another's to write. @param {number} from @param {number} end */
        gone: (from, end)=>drop(from, end, 'give'),
        /** All that is watched looked at. */
        look(){
            for (const room of rooms)
            {
                look(room, room.from, room.end, 'sweep');
            }
        },
        /** Rooms given back, looks at one and writes found. */
        counts: ()=>({ ...counts }),
        /** The rooms watched. */
        count: ()=>rooms.length,
    };
}
