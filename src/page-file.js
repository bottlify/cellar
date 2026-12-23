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

import { FRAME_BYTES } from './frame-table.js';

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
 */

/**
 * @param {import('./keeper.js').DiskFile} file  empty
 * @param {PageFileWays} ways
 */
export function createPageFile(file, { write, read, room, giveWay, failed }){
    /** The slot of each frame out, by its name. @type {Map<string, number>} */
    const slotOf = new Map();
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

    return {
        /**
         * The page of a frame put out (`PageFile.evict`): true where the file holds it. False,
         * and any copy the name had is still its, where the disk would not take it.
         *
         * @param {string} name @param {Uint8Array} view
         */
        evict(name, view){
            if (view.length !== FRAME_BYTES)
            {
                throw new RangeError(`page file: ${name} of ${view.length} bytes, not a frame's`
                    + ` ${FRAME_BYTES}`);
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
                return false;
            }
            length = Math.max(length, slot + 1);
            take(slot);
            const before = slotOf.get(name);
            slotOf.set(name, slot);
            if (before !== undefined)
            {
                free(before);
            }
            counts.out++;
            counts.mostSlots = Math.max(counts.mostSlots, slotOf.size);
            return true;
        },

        /**
         * The page read back into `view` (`PageFile.restore`), its copy kept until dropped.
         *
         * @param {string} name @param {Uint8Array} view
         */
        restore(name, view){
            const slot = slotOf.get(name);
            if (slot === undefined)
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
        },

        /** @param {string} name */
        drop(name){
            const slot = slotOf.get(name);
            if (slot !== undefined)
            {
                slotOf.delete(name);
                free(slot);
            }
            return slot !== undefined;
        },

        /**
         * Every frame out whose name begins with `prefix` dropped, a space's that ended with no
         * thread to drop them: how many.
         *
         * @param {string} prefix
         */
        release(prefix){
            let dropped = 0;
            for (const [name, slot] of slotOf)
            {
                if (name.startsWith(prefix))
                {
                    slotOf.delete(name);
                    free(slot);
                    dropped++;
                }
            }
            return dropped;
        },

        cut,

        /** The bytes its file takes of the disk. */
        bytes: ()=>length * FRAME_BYTES,

        /** Its file emptied and let go of. */
        close(){
            slotOf.clear();
            taken.fill(0);
            top = 0;
            cut();
        },

        figures: ()=>({ bytes: length * FRAME_BYTES, frames: slotOf.size, ...counts }),
    };
}
