/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Sparse 4 KiB histories for a host synchronizing separate address spaces.
 * One coordinator orders observations. Only indices and ownership live on
 * the host. A borrowed page is valid until the index changes.
 */

import { bufferReaching } from './bytes.js';
import { mergeCounted } from './merge.js';

const PAGE = 4096;
const RANGE = 16 * PAGE;
const ALL = 0xffff;

/** @typedef {Pick<import('./memory.js').MemoryHandle, 'place' | 'give' | 'memory'>
 *     & { pages?: import('./pages.js').Pages }} Run */
/** @typedef {{at: number, free: number, taken?: import('./pages.js').Pages,
 *     capturedAt?: number}} Range */
/** @typedef {ReturnType<typeof import('./frames.js').openFrames>['takeResident']} Take */
/** @typedef {{range: Range, bit: number, refs: number, nonzero: number, bytes: Uint8Array}} Page */

/**
 * A stale merge may overwrite a private version unless its bytes are also
 * the input. Preserve an overlapping borrow until both writes finish.
 * @param {Page | undefined} page @param {Uint8Array} input
 */
function privatePage(page, input){
    if (!page || page.refs !== 1)
    {
        return undefined;
    }
    const bytes = page.bytes;
    return bytes.buffer === input.buffer && bytes.byteOffset < input.byteOffset + input.length
        && input.byteOffset < bytes.byteOffset + PAGE ? undefined : page;
}

/**
 * Page slots are packed in placements of one frame. A section with no
 * changes owns no placement, even if its virtual size spans gigabytes.
 *
 * @param {Run} run
 */
export function createSectionStore(run){
    /** @type {Set<Range>} */
    const available = new Set();
    let storedBytes = 0;
    let reservedBytes = 0;
    const captures = { tried: 0, triedBytes: 0, taken: 0, takenBytes: 0, scanMs: 0,
        returned: 0, heldMs: 0 };
    /** @type {Record<string, number>} */
    const refused = Object.create(null);
    /** @type {number[]} */
    const byFill = new Array(17).fill(0);
    /** The live ranges by how many of their 16 slots are taken, kept as they change. */
    const rangesByFill = new Array(17).fill(0);
    /** @param {number} free @param {number} by */
    const count = (free, by)=>{
        let taken = 16;
        for (let bits = free; bits; bits &= bits - 1)
        {
            taken--;
        }
        rangesByFill[taken] += by;
    };
    /** @param {string} reason */
    const decline = reason=>{
        refused[reason] = (refused[reason] ?? 0) + 1;
        return null;
    };
    let reason = 'other';
    /** @param {string} why */
    const noteRefusal = why=>{ reason = why; };

    /** @param {Page | undefined} source @returns {Page} */
    const copy = source=>{
        let range = available.values().next().value;
        if (!range)
        {
            range = { at: run.place(RANGE), free: ALL };
            reservedBytes += RANGE;
            available.add(range);
            count(ALL, 1);
        }
        const bit = range.free & -range.free;
        const at = range.at + (31 - Math.clz32(bit)) * PAGE;
        const bytes = new Uint8Array(bufferReaching(run.memory, at + PAGE), at, PAGE);
        if (source)
        {
            bytes.set(source.bytes);
        }
        else
        {
            bytes.fill(0);
        }
        count(range.free, -1);
        range.free ^= bit;
        count(range.free, 1);
        if (!range.free)
        {
            available.delete(range);
        }
        storedBytes += PAGE;
        return { range, bit, bytes, refs: 1, nonzero: source?.nonzero ?? 0 };
    };

    /** @param {Page} page */
    const drop = page=>{
        if (--page.refs)
        {
            return;
        }
        storedBytes -= PAGE;
        const { range, bit } = page;
        count(range.free, -1);
        range.free |= bit;
        if (range.free === ALL)
        {
            available.delete(range);
            if (range.taken)
            {
                range.taken.give(range.at / RANGE);
                captures.returned++;
                captures.heldMs += performance.now() - /** @type {number} */ (range.capturedAt);
            }
            else
            {
                run.give(range.at);
            }
            reservedBytes -= RANGE;
        }
        else
        {
            count(range.free, 1);
            available.add(range);
        }
    };

    const owner = { copy, drop };
    return {
        index: ()=>new SectionIndex(owner),
        /**
         * Take a last view's frames in place. Each frame has its own index,
         * keyed by absolute section page. The empty slots join the same pool
         * as placed ranges. A refusal leaves the view mapped in full.
         *
         * @param {Take} take @param {number} from @param {number} length
         * @param {number} offset
         * @returns {SectionIndex[] | null}
         */
        capture(take, from, length, offset){
            captures.tried++;
            if (Number.isSafeInteger(length) && length > 0)
            {
                captures.triedBytes += length;
            }
            const account = run.pages;
            if (!account)
            {
                return decline('account');
            }
            if (!Number.isSafeInteger(offset) || offset < 0 || offset % RANGE
                || !Number.isSafeInteger(length) || length <= 0 || length % RANGE
                || !Number.isSafeInteger(offset + length) || from % RANGE)
            {
                return decline('alignment');
            }
            reason = 'other';
            const frames = take(from, length, account, noteRefusal);
            if (!frames)
            {
                return decline(reason);
            }
            captures.taken++;
            captures.takenBytes += length;
            const capturedAt = performance.now();
            const result = [];
            for (let i = 0; i < frames.length; i++)
            {
                const frame = frames[i];
                const at = frame * RANGE;
                const range = { at, free: ALL, taken: account, capturedAt };
                const words = new Uint32Array(bufferReaching(run.memory, at + RANGE), at,
                    RANGE / 4);
                const entries = new Map();
                for (let start = 0, bit = 1; start < RANGE; start += PAGE, bit *= 2)
                {
                    let nonzero = 0;
                    const end = (start + PAGE) / 4;
                    for (let p = start / 4; p < end; p++)
                    {
                        const word = words[p];
                        if (word)
                        {
                            nonzero += +((word & 0xff) !== 0) + +((word & 0xff00) !== 0)
                                + +((word & 0xff0000) !== 0) + +((word >>> 24) !== 0);
                        }
                    }
                    if (nonzero)
                    {
                        range.free ^= bit;
                        storedBytes += PAGE;
                        entries.set((offset + i * RANGE + start) / PAGE, { range, bit,
                            bytes: new Uint8Array(words.buffer, at + start, PAGE),
                            refs: 1, nonzero });
                    }
                }
                byFill[entries.size]++;
                if (range.free === ALL)
                {
                    account.give(frame);
                    captures.returned++;
                }
                else
                {
                    reservedBytes += RANGE;
                    count(range.free, 1);
                    if (range.free)
                    {
                        available.add(range);
                    }
                }
                result.push(new SectionIndex(owner, entries));
            }
            captures.scanMs += performance.now() - capturedAt;
            return result;
        },
        figures(){
            return { storedBytes, reservedBytes, ...captures, refused: { ...refused },
                byFill: [...byFill], rangesByFill: [...rangesByFill] };
        },
    };
}

class SectionIndex {
    /** @type {Map<number, Page>} */
    #pages;

    /** @param {{copy: (page?: Page) => Page, drop: (page: Page) => void}} owner
     * @param {Map<number, Page>} [pages] */
    constructor(owner, pages = new Map()){
        this.owner = owner;
        this.#pages = pages;
    }

    get size(){
        return this.#pages.size;
    }

    keys(){
        return this.#pages.keys();
    }

    /**
     * Borrow for reading only, until the next index change. A typed array
     * has no immutable view. Mutating it would change other observers too.
     * @param {number} key
     */
    get(key){
        return this.#pages.get(key)?.bytes;
    }

    /** @param {number} key @param {Page | undefined} value */
    #replace(key, value){
        const old = this.#pages.get(key);
        if (old === value)
        {
            return;
        }
        if (value)
        {
            value.refs++;
            this.#pages.set(key, value);
        }
        else
        {
            this.#pages.delete(key);
        }
        if (old)
        {
            this.owner.drop(old);
        }
    }

    /** @param {number} key */
    delete(key){
        this.#replace(key, undefined);
    }

    clear(){
        for (const page of this.#pages.values())
        {
            this.owner.drop(page);
        }
        this.#pages.clear();
    }

    /** @param {number} key @param {SectionIndex} source */
    observe(key, source){
        if (this.owner !== source.owner)
        {
            throw new RangeError('sections: different stores');
        }
        this.#replace(key, source.#pages.get(key));
    }

    /**
     * Publish one changed range. With a stale writer, preserve sibling
     * changes and advance its previous version independently.
     *
     * @param {number} key @param {number} start @param {Uint8Array} current
     * @param {SectionIndex} [seen]
     */
    merge(key, start, current, seen){
        if (!Number.isInteger(start) || start < 0 || start + current.length > PAGE
            || !(current instanceof Uint8Array) || (seen && seen.owner !== this.owner))
        {
            throw new RangeError('sections: invalid range or foreign history');
        }
        const page = this.#pages.get(key);
        const before = seen ? seen.#pages.get(key) : page;
        // The publishing index and its own observer advance together.
        // Any other observer still needs the old version.
        const paired = seen && seen !== this;
        const same = before === page;
        const own = same ? (page?.refs === (paired ? 2 : 1) ? page : undefined)
            : privatePage(before, current);
        const target = same ? undefined : privatePage(page, current);
        const saved = own ?? this.owner.copy(before);
        const end = start + current.length;
        let merged = saved;
        try
        {
            if (page === before)
            {
                // Count just the changed range before set, which may overlap.
                for (let i = 0; i < current.length; i++)
                {
                    saved.nonzero += +(current[i] !== 0) - +(saved.bytes[start + i] !== 0);
                }
                saved.bytes.set(current, start);
            }
            else
            {
                merged = target ?? this.owner.copy(page);
                mergeCounted(merged.bytes.subarray(start, end),
                    saved.bytes.subarray(start, end), current, merged, saved);
            }
            const blank = !merged.nonzero;
            this.#replace(key, blank ? undefined : merged);
            if (seen)
            {
                const cleared = !saved.nonzero;
                seen.#replace(key, cleared ? undefined : saved);
            }
        }
        finally
        {
            if (!own)
            {
                this.owner.drop(saved);
            }
            if (merged !== saved && !target)
            {
                this.owner.drop(merged);
            }
        }
    }
}
