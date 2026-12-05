/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * frame-table - the one contract between whoever maps virtual memory over a
 * shared memory and whoever reads through the map: generated code, an
 * interpreter, a host in any thread.
 *
 * A virtual space is cut into 64 KiB frames, one 32-bit entry each in a table
 * that lies in the shared memory. An entry is the frame's delta - where its
 * bytes lie, less its virtual address, mod 2^32 - and, since a delta is a
 * multiple of 64 KiB, bits in its low half:
 *
 * - CHECK (bit 0): take the slow path. Never add an entry with CHECK to an
 *   address, on any path.
 * - SEAM (bit 1): the next frame does not follow this one physically: an
 *   access that runs past this frame's end takes the slow path.
 * - CLOSED (bit 2), OUT (bit 3), TRIMMED (bit 4): why CHECK is set - a page of
 *   the frame closed by its owner, the frame paged out, the frame trimmed to
 *   learn whether it is still used. Each comes with CHECK, always.
 *
 * So a reader tests `entry & 3` and goes straight to `address + entry` where it
 * is 0; one that reads a window of bytes from one frame's entry finds a
 * window crossing into a frame that is not next to it, or not readable, by the
 * same test (SEAM). An unmapped frame is CHECK pointing at the null frame, one
 * frame of the memory never written, so a slow path that reads anyway reads
 * zeros, never another frame's bytes.
 */

/** A frame: 64 KiB of the virtual space, and what an entry's delta is a multiple of. */
export const FRAME_BYTES = 0x10000;
/** Take the slow path: the entry is never added to an address. */
export const CHECK = 1;
/** The next frame does not follow this one physically. */
export const SEAM = 2;
/** A page of the frame is closed by its owner (CHECK set for it). */
export const CLOSED = 4;
/** The frame's bytes are in the page file, not in memory (CHECK set for it). */
export const OUT = 8;
/** The frame was trimmed: the next access says it is still used (CHECK set for it). */
export const TRIMMED = 16;
/** The bits an entry may carry beside its delta. */
export const ENTRY_BITS = 0xffff;
/** The bits that say why CHECK is set. */
const REASONS = CLOSED | OUT | TRIMMED;

/**
 * @typedef {Int32Array | Uint32Array} FrameTable  one entry per frame, frame 0's
 *     first, a view of the shared memory every reader reads
 */

/** An entry's delta: the entry less its bits. @param {number} entry */
export const deltaOf = entry=>(entry & ~ENTRY_BITS) >>> 0;

/**
 * Whether `entry`, frame `frame`'s, is no mapping: CHECK at the null frame and
 * not paged out.
 *
 * @param {number} entry @param {number} frame
 * @param {number} nullFrame  the null frame's place, as a mapped frame's is
 */
export const isUnmapped = (entry, frame, nullFrame)=>(entry & (CHECK | OUT)) === CHECK
    && deltaOf(entry) === ((nullFrame - frame * FRAME_BYTES) & ~ENTRY_BITS) >>> 0;

/**
 * Each frame of `[first, last]` marked SEAM where the next frame does not follow
 * it physically: its delta differs, or it has CHECK. Whoever writes an entry
 * marks the seams about it.
 *
 * @param {FrameTable} table @param {number} first @param {number} last
 */
export function markSeams(table, first, last){
    for (let frame = Math.max(0, first); frame <= Math.min(last, table.length - 1); frame++)
    {
        const entry = Atomics.load(table, frame);
        // The space's last frame is followed by nothing.
        const next = frame + 1 < table.length ? Atomics.load(table, frame + 1) : CHECK;
        const apart = (next & CHECK) !== 0 || deltaOf(next) !== deltaOf(entry);
        const marked = apart ? entry | SEAM : entry & ~SEAM;
        if (marked !== entry)
        {
            Atomics.store(table, frame, marked);
        }
    }
}

/**
 * Maps frame `frame` to the frame of the memory at `physical` (a multiple of 64
 * KiB, in the same terms as `nullFrame`), or to the null frame (`physical` < 0),
 * with `bits` (CLOSED, OUT, TRIMMED: CHECK comes with any, and with no mapping).
 * The frame before it and the entry itself carry SEAM while it changes and the
 * entry is stored last, so no access runs across a frame's end into a place not
 * yet its. The caller serializes writers of one table.
 *
 * @param {FrameTable} table @param {number} nullFrame @param {number} frame
 * @param {number} physical @param {number} [bits]
 */
export function mapFrame(table, nullFrame, frame, physical, bits = 0){
    if ((bits & ~REASONS) !== 0 || (physical >= 0 && physical % FRAME_BYTES !== 0)
        || !(frame >= 0 && frame < table.length))
    {
        throw new RangeError(`frame-table: frame ${frame} to ${physical} with bits ${bits}`);
    }
    const address = frame * FRAME_BYTES;
    if (frame > 0)
    {
        Atomics.or(table, frame - 1, SEAM);
    }
    const delta = ((physical < 0 ? nullFrame : physical) - address) & ~ENTRY_BITS;
    const check = physical < 0 || bits !== 0 ? CHECK : 0;
    Atomics.store(table, frame, delta | bits | check | SEAM);
    markSeams(table, frame - 1, frame);
}

/**
 * Raises or drops CLOSED (and CHECK with it) on a mapped frame as a page of it
 * is closed or none is: an entry without CHECK says every page of its frame is
 * readable. An unmapped frame keeps its CHECK; CHECK stays while another
 * reason holds it (paged out, trimmed). The seams about it follow.
 *
 * @param {FrameTable} table @param {number} nullFrame @param {number} frame
 * @param {boolean} closed
 */
export function markFrameClosed(table, nullFrame, frame, closed){
    const entry = Atomics.load(table, frame);
    if (isUnmapped(entry, frame, nullFrame) || ((entry & CLOSED) !== 0) === closed)
    {
        return;
    }
    const reasons = closed ? (entry & REASONS) | CLOSED : entry & REASONS & ~CLOSED;
    Atomics.store(table, frame, (entry & ~(REASONS | CHECK)) | reasons | (reasons ? CHECK : 0));
    markSeams(table, frame - 1, frame);
}

/**
 * Where the bytes of virtual `address` lie, in the terms the table's deltas are
 * in: -1 where its entry has CHECK (the slow path's to answer).
 *
 * @param {FrameTable} table @param {number} address
 */
export function placeOf(table, address){
    const entry = Atomics.load(table, address >>> 16);
    return (entry & CHECK) !== 0 ? -1 : (address + deltaOf(entry)) % 2 ** 32;
}
