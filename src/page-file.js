/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's page file: one file of slots of 64 KiB, a frame put out in each. A slot freed is
 * taken again, the lowest first, so the file is as long as the most frames that were out at once
 * and nothing dead lies in it: a pack, which bodies are appended to, fills with copies of
 * frames long back. Of this run alone: which slot is whose is known to the keeper's thread and
 * written nowhere.
 */

import { byNumber } from './by-number.js';
import { FRAME_BYTES, createFrameViews, frameName } from './frame-table.js';

/** The name of its file on the keeper's disk. */
export const PAGE_FILE = 'pages';

/**
 * @typedef {Object} PageFileWays  what its keeper gives it
 * @property {(file: import('./keeper.js').DiskFile, at: number, view: Uint8Array) => boolean} write
 *     all of `view` written, whatever memory it is of
 * @property {(file: import('./keeper.js').DiskFile, at: number, view: Uint8Array) => number} read
 * @property {(bytes: number) => void} room  the file is to grow by `bytes`: the keeper's own
 *     files kept to what is left of the disk
 * @property {() => boolean} giveWay  the disk refused a write: whether a file of the keeper's
 *     gave its bytes up
 * @property {() => void} failed  a call of the disk threw or did less than asked
 * @property {(end: number) => Uint8Array} bytesTo  the memory whose pages go out, as far as `end`
 *     at least, from its first byte
 * @property {WebAssembly.Memory} memory  that memory
 */

/** The frames of one space out: by frame, the slot its newest copy lies in. */
/** @typedef {{ prefix: string, slots: import('./by-number.js').ByNumber<number> }} SpaceOut */

/** A frame's name (`frameName`): its space's prefix, which ends in no digit, and two numbers. */
const FRAME_NAME = /^((?:.*\D)?)(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,9})$/s;
/** A name's prefix, frame and generation, or null where it is no frame's. @param {string} name */
const numbersOf = name=>{
    const of = FRAME_NAME.exec(name);
    return of !== null && Number(of[3]) <= 0xffff_ffff ? of : null;
};
/** Whether a name of `prefix` tells its frame's digits from its own. @param {string} prefix */
const toldApart = prefix=>{
    const end = prefix.length > 0 ? prefix.charCodeAt(prefix.length - 1) : 0;
    return end < 48 || end > 57;
};

/**
 * @param {import('./keeper.js').DiskFile} file  empty
 * @param {PageFileWays} ways
 */
export function createPageFile(file, { write, read, room, giveWay, failed, bytesTo, memory }){
    /** The slot of what is out under a name that is no frame's. @type {Map<string, number>} */
    const slotOf = new Map();
    /**
     * The frames out, by space and number: a name made a frame, and a map keyed by them, was most
     * of what a page put out and read back made. Copies of one frame, each of its generation, hang
     * one on another by slot: `next` the one before, -1 for none.
     *
     * @type {SpaceOut[]}
     */
    const spaces = [];
    let generations = new Int32Array(64);
    let next = new Int32Array(64);
    /** The slots taken. */
    let out = 0;
    /** The space asked last. @type {SpaceOut | null} */
    let last = null;
    /** @param {string} prefix @param {boolean} made  made where there is none */
    const spaceOf = (prefix, made)=>{
        if (last !== null && last.prefix === prefix)
        {
            return last;
        }
        for (let k = 0; k < spaces.length; k++)
        {
            if (spaces[k].prefix === prefix)
            {
                return (last = spaces[k]);
            }
        }
        if (!made)
        {
            return null;
        }
        // One with nothing out is an ended space's: its place is the next one's.
        const at = spaces.findIndex(one=>one.slots.size === 0);
        last = { prefix, slots: byNumber() };
        spaces[at < 0 ? spaces.length : at] = last;
        return last;
    };
    /**
     * The slot of a frame's copy, -1 for none.
     *
     * @param {string} prefix @param {number} frame @param {number} generation
     */
    const slotOfFrame = (prefix, frame, generation)=>{
        let slot = spaceOf(prefix, false)?.slots.get(frame) ?? -1;
        while (slot >= 0 && generations[slot] !== (generation | 0))
        {
            slot = next[slot];
        }
        return slot;
    };
    /**
     * Slot `slot` a frame's.
     *
     * @param {string} prefix @param {number} frame @param {number} generation
     * @param {number} slot
     */
    const hang = (prefix, frame, generation, slot)=>{
        const { slots } = /** @type {SpaceOut} */ (spaceOf(prefix, true));
        if (slot >= next.length)
        {
            const many = Math.max(slot + 1, next.length * 2);
            const longer = new Int32Array(many);
            longer.set(next);
            next = longer;
            const more = new Int32Array(many);
            more.set(generations);
            generations = more;
        }
        generations[slot] = generation;
        next[slot] = slots.get(frame) ?? -1;
        slots.set(frame, slot);
    };
    /**
     * Slot `slot` a frame's no more.
     *
     * @param {string} prefix @param {number} frame @param {number} slot
     */
    const unhang = (prefix, frame, slot)=>{
        const { slots } = /** @type {SpaceOut} */ (spaceOf(prefix, false));
        const first = /** @type {number} */ (slots.get(frame));
        if (first !== slot)
        {
            let at = first;
            while (next[at] !== slot)
            {
                at = next[at];
            }
            next[at] = next[slot];
        }
        else if (next[slot] >= 0)
        {
            slots.set(frame, next[slot]);
        }
        else
        {
            slots.delete(frame);
        }
    };
    /** A bit a slot, set while it is taken. */
    let taken = new Uint32Array(64);
    /** No slot is free in a word before this one. */
    let lowest = 0;
    /** One past the highest slot taken, and the slots the file is long enough for. */
    let top = 0;
    let length = 0;
    const counts = { out: 0, in: 0, refused: 0, mostSlots: 0 };

    const freeSlot = ()=>{
        while (lowest < taken.length && taken[lowest] === 0xffffffff)
        {
            lowest++;
        }
        if (lowest === taken.length)
        {
            const larger = new Uint32Array(taken.length * 2);
            larger.set(taken);
            taken = larger;
        }
        return lowest * 32 + 31 - Math.clz32(~taken[lowest] & -~taken[lowest]);
    };
    /** @param {number} slot */
    const take = slot=>{
        taken[slot >>> 5] |= 1 << (slot & 31);
        top = Math.max(top, slot + 1);
    };
    /** @param {number} slot */
    const free = slot=>{
        taken[slot >>> 5] &= ~(1 << (slot & 31));
        lowest = Math.min(lowest, slot >>> 5);
        while (top > 0 && (taken[(top - 1) >>> 5] & 1 << (top - 1 & 31)) === 0)
        {
            top--;
        }
    };
    /** @param {number} slot @param {Uint8Array} view */
    const written = (slot, view)=>{
        try
        {
            return write(file, slot * FRAME_BYTES, view);
        }
        catch {
            return false;
        }
    };
    /** The file cut to the last slot taken: whether any of it went. */
    const cut = ()=>{
        if (length === top)
        {
            return false;
        }
        try
        {
            file.truncate(top * FRAME_BYTES);
        }
        catch {
            failed();
            return false;
        }
        length = top;
        return true;
    };

    /**
     * A page written in a slot free, taken: it, or -1, counted, where the disk would not take it.
     *
     * @param {Uint8Array} view
     */
    const put = view=>{
        if (view.length !== FRAME_BYTES)
        {
            throw new RangeError(`page file: ${view.length} bytes, not a frame's ${FRAME_BYTES}`);
        }
        const slot = freeSlot();
        if (slot >= length)
        {
            room((slot + 1 - length) * FRAME_BYTES);
        }
        let whole = written(slot, view);
        while (!whole && giveWay())
        {
            whole = written(slot, view);
        }
        if (!whole)
        {
            failed();
            counts.refused++;
            return -1;
        }
        length = Math.max(length, slot + 1);
        take(slot);
        return slot;
    };
    /** A copy before let go of, -1 for none, and the page just put out counted. @param {number} before */
    const outOver = before=>{
        out++;
        if (before >= 0)
        {
            free(before);
            out--;
        }
        counts.out++;
        counts.mostSlots = Math.max(counts.mostSlots, out);
        return true;
    };
    /** Slot `slot` read into `view`, false for -1. @param {number} slot @param {Uint8Array} view */
    const readSlot = (slot, view)=>{
        if (slot < 0)
        {
            return false;
        }
        try
        {
            if (read(file, slot * FRAME_BYTES, view) === FRAME_BYTES)
            {
                counts.in++;
                return true;
            }
        }
        catch {
            // Counted below, as a short read is.
        }
        failed();
        return false;
    };

    const views = createFrameViews();
    /** @param {number} offset @param {number} bytes */
    const pageAt = (offset, bytes)=>(bytes === FRAME_BYTES && offset % FRAME_BYTES === 0
        ? views(bytesTo(offset + bytes), offset)
        : bytesTo(offset + bytes).subarray(offset, offset + bytes));

    const self = {
        /**
         * The page of a frame put out (`PageFile.evict`): true where the file holds it. False,
         * and any copy the name had is still its, where the disk would not take it.
         *
         * @param {string} name @param {Uint8Array} view @returns {boolean}
         */
        evict(name, view){
            const of = numbersOf(name);
            if (of !== null)
            {
                return self.evictFrame(of[1], Number(of[2]), Number(of[3]), view);
            }
            const slot = put(view);
            if (slot < 0)
            {
                return false;
            }
            const before = slotOf.get(name) ?? -1;
            slotOf.set(name, slot);
            return outOver(before);
        },

        /**
         * The page read back into `view` (`PageFile.restore`), its copy kept until dropped.
         *
         * @param {string} name @param {Uint8Array} view @returns {boolean}
         */
        restore(name, view){
            const of = numbersOf(name);
            return of !== null ? self.restoreFrame(of[1], Number(of[2]), Number(of[3]), view)
                : readSlot(slotOf.get(name) ?? -1, view);
        },

        /** @param {string} name @returns {boolean} */
        drop(name){
            const of = numbersOf(name);
            if (of !== null)
            {
                return self.dropFrame(of[1], Number(of[2]), Number(of[3]));
            }
            const slot = slotOf.get(name);
            if (slot !== undefined)
            {
                slotOf.delete(name);
                free(slot);
                out--;
            }
            return slot !== undefined;
        },

        /**
         * `evict` of a frame by its space's prefix and its numbers, no name made of them.
         *
         * @internal
         * @param {string} prefix @param {number} frame @param {number} generation
         * @param {Uint8Array} view @returns {boolean}
         */
        evictFrame(prefix, frame, generation, view){
            if (!toldApart(prefix))
            {
                return self.evict(frameName(prefix, frame, generation), view);
            }
            const slot = put(view);
            if (slot < 0)
            {
                return false;
            }
            const before = slotOfFrame(prefix, frame, generation);
            before >= 0 && unhang(prefix, frame, before);
            hang(prefix, frame, generation, slot);
            return outOver(before);
        },

        /**
         * @internal
         * @param {string} prefix @param {number} frame @param {number} generation
         * @param {Uint8Array} view @returns {boolean}
         */
        restoreFrame: (prefix, frame, generation, view)=>(toldApart(prefix)
            ? readSlot(slotOfFrame(prefix, frame, generation), view)
            : self.restore(frameName(prefix, frame, generation), view)),

        /**
         * @internal
         * @param {string} prefix @param {number} frame @param {number} generation
         * @returns {boolean}
         */
        dropFrame(prefix, frame, generation){
            if (!toldApart(prefix))
            {
                return self.drop(frameName(prefix, frame, generation));
            }
            const slot = slotOfFrame(prefix, frame, generation);
            if (slot >= 0)
            {
                unhang(prefix, frame, slot);
                free(slot);
                out--;
            }
            return slot >= 0;
        },

        cut,

        /** The bytes its file takes of the disk. */
        bytes: ()=>length * FRAME_BYTES,

        /** Its file emptied and let go of. */
        close(){
            slotOf.clear();
            spaces.length = 0;
            last = null;
            out = 0;
            taken.fill(0);
            top = 0;
            cut();
        },

        figures: ()=>({ bytes: length * FRAME_BYTES, frames: out, ...counts }),
    };
    /**
     * The three by numbers, for frames of the memory its keeper lies in
     * (`import('./frames.js').PageFileByFrame`): neither a name nor a view made a page. Left out
     * of a copy of the page file (`{ ...file, evict }`), which a host wraps a call of its own in:
     * frames told by numbers would go past it.
     */
    const byFrame = {
        memory,
        /**
         * @param {string} prefix @param {number} frame @param {number} generation
         * @param {number} offset @param {number} bytes @returns {boolean}
         */
        evict: (prefix, frame, generation, offset, bytes)=>self.evictFrame(prefix, frame,
            generation, pageAt(offset, bytes)),
        /**
         * @param {string} prefix @param {number} frame @param {number} generation
         * @param {number} offset @param {number} bytes @returns {boolean}
         */
        restore: (prefix, frame, generation, offset, bytes)=>self.restoreFrame(prefix, frame,
            generation, pageAt(offset, bytes)),
        /**
         * @param {string} prefix @param {number} frame @param {number} generation
         * @returns {boolean}
         */
        drop: (prefix, frame, generation)=>self.dropFrame(prefix, frame, generation),
    };
    return /** @type {typeof self & { byFrame: typeof byFrame }} */ (Object.defineProperty(self,
        'byFrame', { value: byFrame, enumerable: false }));
}
