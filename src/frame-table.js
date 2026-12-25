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
 * A virtual space is cut into 64 KiB frames (2^20 at most: 64 GiB), one entry
 * each in a table that lies in the shared memory. An entry is the frame's delta
 * - where its bytes lie, less its virtual address, mod 2^(8 * width) - and,
 * since a delta is a multiple of 64 KiB, bits in its low half. Its width is the
 * one modifier of the contract, chosen by the memory, not the space: 4 bytes
 * (`Int32Array`, `Uint32Array`) where every place of the memory lies below 4
 * GiB, 8 (`BigInt64Array`) where a place may lie past it (a memory64 longer
 * than 4 GiB; `entryBytesFor`). A space of 4-byte entries larger than 4 GiB is
 * read the same way: its delta is mod 2^32 of the address's low 32 bits.
 *
 * - FRAME_CHECK (bit 0): take the slow path.
 * - FRAME_SEAM (bit 1): the next frame does not follow this one physically: an
 *   access that runs past this frame's end takes the slow path.
 * - FRAME_CLOSED (bit 2), FRAME_OUT (bit 3), FRAME_TRIMMED (bit 4): why FRAME_CHECK
 *   is set - a page of the frame closed by its owner, the frame paged out, the
 *   frame trimmed to learn whether it is still used. Each comes with FRAME_CHECK,
 *   always, and they stay in the entry so a slow path tells them apart in place,
 *   with no call.
 *
 * A reader's contract (`readPlace` is it, for one address), the same at either
 * width, a 4-byte entry's arithmetic mod 2^32 and an 8-byte one's mod 2^64:
 *
 * - Fast path: `(entry & 3) === 0` (of the low 32 bits) - then `address + (entry
 *   & ~3)` is where the bytes are, and so for a window read from this frame's
 *   entry into the next (SEAM says where that would not hold). An entry without
 *   FRAME_CHECK carries no bit but FRAME_SEAM, so `& ~3` is its delta.
 * - Slow path, FRAME_CHECK set: an entry with FRAME_CHECK is never added to an
 *   address as it is - its delta is `deltaOf(entry)` (`& ~FRAME_ENTRY_BITS`), never
 *   `& ~3`, which would be 4, 16 or 20 bytes off.
 *   - `entry & (FRAME_OUT | FRAME_TRIMMED)`: call the owner's `fault` and access
 *     again.
 *   - unmapped (`isUnmapped`: FRAME_CHECK at the null frame): a real fault.
 *   - FRAME_CLOSED alone: the caller's own page check; where the page is open,
 *     `address + deltaOf(entry)`; where closed, its fault.
 *
 * An 8-byte entry is read whole, by one aligned 8-byte load: generated code's
 * `i64.load`, which x64 and arm64 make in one access, and JS's `Atomics.load` of
 * the BigInt64Array (a BigInt made on the heap, so JS reads a delta only where it
 * needs one; its bits come from the low half alone, `frameBits`). Never by halves:
 * a reader whose two loads straddle two remaps of a frame takes the high half of
 * one and the low of another even where it reads the low twice (the ordering
 * gate tore 847 such places in 3 s). A writer that changes the high half sets
 * FRAME_CHECK and FRAME_TRIMMED on the low half first, then stores the high, then the
 * low last (`mapFrame`): at every moment the entry is either whole or says to call the
 * owner and access again. The ordering gate (`ordering.cases.fixture.js`, the wide table's case)
 * is what holds this, on the processors CI has.
 *
 * An unmapped frame points at the null frame, one frame of the memory never
 * written, so a slow path that reads anyway reads zeros, never another frame's
 * bytes. A zero entry is a mapping (delta 0): a table is made whole, every frame
 * unmapped (`mapFrame(table, nullFrame, frame, -1)`), before anyone reads it.
 */

/** A frame: 64 KiB of the virtual space, and what an entry's delta is a multiple of. */
export const FRAME_BYTES = 0x10000;
/** Take the slow path: the entry is never added to an address. */
export const FRAME_CHECK = 1;
/** The next frame does not follow this one physically. */
export const FRAME_SEAM = 2;
/** A page of the frame is closed by its owner (FRAME_CHECK set for it). */
export const FRAME_CLOSED = 4;
/** The frame's bytes are in the page file, not in memory (FRAME_CHECK set for it). */
export const FRAME_OUT = 8;
/** The frame was trimmed: the next access says it is still used (FRAME_CHECK set for it). */
export const FRAME_TRIMMED = 16;
/** The bits an entry may carry beside its delta. */
export const FRAME_ENTRY_BITS = 0xffff;
/** The bits that say why FRAME_CHECK is set. */
const REASONS = FRAME_CLOSED | FRAME_OUT | FRAME_TRIMMED;

/**
 * An 8-byte entry whose halves are changing: a reader calls the owner and accesses again, as for
 * a trimmed frame. FRAME_CHECK alone would have it use the place, half of each mapping.
 */
const CHANGING = FRAME_CHECK | FRAME_TRIMMED | FRAME_SEAM;

/** The most frames a space has: 2^20, 64 GiB. A table is flat, its reader one load. */
export const FRAMES_MOST = 2 ** 20;
const LOW = 2 ** 32;

/**
 * @typedef {Int32Array | Uint32Array | BigInt64Array} FrameTable  one entry per frame,
 *     frame 0's first, a view of the shared memory every reader reads: 4 bytes an entry
 *     where every place of the memory lies below 4 GiB, 8 where one may lie past it
 */

/**
 * The width of a table's entries, the one rule for it: 4 bytes where every
 * place the frames' pages lie at is below 4 GiB - a memory32 (`address` 'i32'),
 * or a memory64 whose pages end there (`pagesEnd`, exclusive, in the table's
 * terms) - else 8. What a translator reads to choose the reader it emits, and
 * what `openFrames` holds a table to.
 *
 * @param {{ address: 'i32' | 'i64', pagesEnd: number }} memory
 */
export const entryBytesFor = ({ address, pagesEnd })=>(address === 'i64' && pagesEnd > LOW
    ? 8 : 4);

/**
 * Each 8-byte table's view of its words: an entry is two, its low half first (the
 * memory is little-endian, as wasm's is). Kept so a read makes nothing.
 *
 * @type {WeakMap<BigInt64Array, Int32Array>}
 */
const halvesOf = new WeakMap();

/**
 * The words a table is read and written by, and where frame `frame`'s low half
 * is: the table itself at 4 bytes, its halves at 8.
 *
 * @param {FrameTable} table
 * @returns {Int32Array | Uint32Array}
 */
const wordsOf = table=>{
    // The element's size, not `instanceof`: one load on the narrow reader's path.
    if (table.BYTES_PER_ELEMENT === 4)
    {
        return /** @type {Int32Array | Uint32Array} */ (table);
    }
    const wideTable = /** @type {BigInt64Array} */ (table);
    let words = halvesOf.get(wideTable);
    if (words === undefined)
    {
        words = new Int32Array(wideTable.buffer, wideTable.byteOffset, wideTable.length * 2);
        halvesOf.set(wideTable, words);
    }
    return words;
};

/** Whether `table`'s entries are 8 bytes. @param {FrameTable} table */
const wide = table=>table.BYTES_PER_ELEMENT === 8;

/** An entry's delta: the entry less its bits (a 4-byte entry, or an 8-byte one's low half). @param {number} entry */
export const deltaOf = entry=>(entry & ~FRAME_ENTRY_BITS) >>> 0;

/**
 * The low 32 bits of frame `frame`'s entry: its bits and its delta's low half.
 *
 * @param {FrameTable} table @param {number} frame
 */
export const frameBits = (table, frame)=>Atomics.load(wordsOf(table), wide(table) ? frame * 2
    : frame);

/** The bits of an 8-byte entry. */
const BITS = BigInt(FRAME_ENTRY_BITS);

/**
 * An 8-byte entry's delta, signed: the entry less its bits.
 *
 * @param {bigint} entry
 */
const wideDelta = entry=>Number(entry - (entry & BITS));

/**
 * Frame `frame`'s delta, whole: mod 2^32 at 4 bytes (0 to 2^32), signed at 8, an
 * 8-byte entry read whole (the head comment).
 *
 * @param {FrameTable} table @param {number} frame
 */
export const frameDelta = (table, frame)=>(table.BYTES_PER_ELEMENT === 8
    ? wideDelta(Atomics.load(/** @type {BigInt64Array} */ (table), frame))
    : deltaOf(Atomics.load(/** @type {Int32Array | Uint32Array} */ (table), frame)));

/**
 * Where frame `frame`'s first byte lies by its entry, whatever its bits: in the
 * terms of the table's deltas. Without the writers' lock it is not of the entry another call
 * read the bits of: `placeOf` and `readPlace` weigh both of one read.
 *
 * @param {FrameTable} table @param {number} frame
 */
export const frameAt = (table, frame)=>(wide(table) ? frame * FRAME_BYTES + frameDelta(table, frame)
    : (frame * FRAME_BYTES % LOW + frameDelta(table, frame)) % LOW);

/**
 * Frame `frame`'s entry read once: its low 32 bits and the place of virtual
 * `address` by its delta, at the table's width (mod 2^32 of the address's low 32
 * bits at 4 bytes) - both of one entry, as an 8-byte one is read whole.
 *
 * @param {FrameTable} table @param {number} frame @param {number} address
 */
const readEntry = (table, frame, address)=>{
    if (table instanceof BigInt64Array)
    {
        const entry = Atomics.load(table, frame);
        seen.bits = Number(entry & BITS);
        seen.place = address + wideDelta(entry);
        return seen;
    }
    const entry = Atomics.load(table, frame);
    seen.bits = entry & FRAME_ENTRY_BITS;
    seen.place = (address % LOW + deltaOf(entry)) % LOW;
    return seen;
};
/** What `readEntry` read last: one object, so a read makes none. */
const seen = { bits: 0, place: 0 };

/**
 * Whether frame `frame` is no mapping: FRAME_CHECK at the null frame, and no reason to call
 * its owner. Of one read of the entry, so it holds without the writers' lock too: of two, a
 * frame trimmed at the first and paged out at the second was none.
 *
 * @param {FrameTable} table @param {number} frame
 * @param {number} nullFrame  the null frame's place, as a mapped frame's is
 */
export const isUnmapped = (table, frame, nullFrame)=>{
    const { bits, place } = readEntry(table, frame, frame * FRAME_BYTES);
    return (bits & (FRAME_CHECK | FRAME_OUT | FRAME_TRIMMED)) === FRAME_CHECK
        && place === nullFrame;
};

/**
 * Each frame of `[first, last]` marked FRAME_SEAM where the next frame does not follow
 * it physically: its delta differs, or it has FRAME_CHECK. Whoever writes an entry
 * marks the seams about it.
 *
 * @param {FrameTable} table @param {number} first @param {number} last
 */
export function markSeams(table, first, last){
    const words = wordsOf(table);
    const step = wide(table) ? 2 : 1;
    for (let frame = Math.max(0, first); frame <= Math.min(last, table.length - 1); frame++)
    {
        const entry = Atomics.load(words, frame * step);
        // The space's last frame is followed by nothing.
        const next = frame + 1 < table.length ? Atomics.load(words, (frame + 1) * step)
            : FRAME_CHECK;
        // By halves: the writers are serialized, so the one marking reads no entry
        // another changes meanwhile.
        const apart = (next & FRAME_CHECK) !== 0 || ((next ^ entry) & ~FRAME_ENTRY_BITS) !== 0
            || step === 2
                && Atomics.load(words, frame * 2 + 3) !== Atomics.load(words, frame * 2 + 1);
        const marked = apart ? entry | FRAME_SEAM : entry & ~FRAME_SEAM;
        if (marked !== entry)
        {
            Atomics.store(words, frame * step, marked);
        }
    }
}

/**
 * Maps frame `frame` to the frame of the memory at `physical` (a multiple of 64
 * KiB, in the same terms as `nullFrame`), or to the null frame (`physical` < 0),
 * with `bits` (FRAME_CLOSED, FRAME_OUT, FRAME_TRIMMED: FRAME_CHECK comes with any, and
 * with no mapping).
 * The frame before it and the entry itself carry FRAME_SEAM while it changes and the
 * entry is stored last, so no access runs across a frame's end into a place not
 * yet its; an 8-byte entry says on its low half to call the owner before its high half
 * changes (the head comment). The caller serializes writers of one table.
 *
 * @param {FrameTable} table @param {number} nullFrame @param {number} frame
 * @param {number} physical @param {number} [bits]
 */
export function mapFrame(table, nullFrame, frame, physical, bits = 0){
    if ((bits & ~REASONS) !== 0 || (physical >= 0 && physical % FRAME_BYTES !== 0)
        || !(Number.isInteger(frame) && frame >= 0 && frame < table.length))
    {
        throw new RangeError(`frame-table: frame ${frame} to ${physical} with bits ${bits}`);
    }
    const words = wordsOf(table);
    const step = wide(table) ? 2 : 1;
    if (frame > 0)
    {
        Atomics.or(words, (frame - 1) * step, FRAME_SEAM);
    }
    const delta = (physical < 0 ? nullFrame : physical) - frame * FRAME_BYTES;
    const check = physical < 0 || bits !== 0 ? FRAME_CHECK : 0;
    // The delta's low half mod 2^32 (ToInt32), its bits in the low 16 (a delta has none).
    const low = delta | bits | check | FRAME_SEAM;
    if (step === 2)
    {
        const high = Math.floor(delta / LOW);
        if (Atomics.load(words, frame * 2 + 1) !== high)
        {
            Atomics.or(words, frame * 2, CHANGING);
            Atomics.store(words, frame * 2 + 1, high);
        }
    }
    Atomics.store(words, frame * step, low);
    markSeams(table, frame - 1, frame);
}

/**
 * Raises or drops FRAME_CLOSED (and FRAME_CHECK with it) on a mapped frame as a page of it
 * is closed or none is: an entry without FRAME_CHECK says every page of its frame is
 * readable. An unmapped frame keeps its FRAME_CHECK; FRAME_CHECK stays while another
 * reason holds it (paged out, trimmed). The seams about it follow. Only the low half
 * of an entry changes. A write of the table: the caller serializes it with every other
 * (`mapFrame`), and one of a space of frames makes it inside `space.locked`.
 *
 * @param {FrameTable} table @param {number} nullFrame @param {number} frame
 * @param {boolean} closed
 */
export function markFrameClosed(table, nullFrame, frame, closed){
    const entry = frameBits(table, frame);
    if (isUnmapped(table, frame, nullFrame) || ((entry & FRAME_CLOSED) !== 0) === closed)
    {
        return;
    }
    const reasons = closed ? (entry & REASONS) | FRAME_CLOSED : entry & REASONS & ~FRAME_CLOSED;
    Atomics.store(wordsOf(table), wide(table) ? frame * 2 : frame,
        (entry & ~(REASONS | FRAME_CHECK)) | reasons | (reasons ? FRAME_CHECK : 0));
    markSeams(table, frame - 1, frame);
}

/**
 * The reader's contract for one address (the head comment): where the bytes of
 * virtual `address` lie, in the terms the table's deltas are in; `fault` where
 * the owner must be asked first (`Frames.fault`) and the access made again;
 * `real` where it is no address to read - not mapped, or a page closed by its
 * owner (`isPageOpen` false). `address` is a number, past 2^32 for a space
 * larger than 4 GiB.
 *
 * @param {FrameTable} table @param {number} nullFrame @param {number} address
 * @param {(address: number) => boolean} isPageOpen  the caller's own page check, asked
 *     only for a frame whose FRAME_CHECK is FRAME_CLOSED alone
 * @returns {number | 'fault' | 'real'}
 */
export function readPlace(table, nullFrame, address, isPageOpen){
    const frame = Math.floor(address / FRAME_BYTES);
    const { bits, place } = readEntry(table, frame, address);
    if ((bits & FRAME_CHECK) === 0)
    {
        return place;
    }
    if ((bits & (FRAME_OUT | FRAME_TRIMMED)) !== 0)
    {
        return 'fault';
    }
    // Unmapped: at the null frame, its place less the address's offset in it.
    return place - address % FRAME_BYTES === nullFrame || !isPageOpen(address) ? 'real' : place;
}

/**
 * Where the bytes of virtual `address` lie, in the terms the table's deltas are
 * in: -1 where its entry has FRAME_CHECK (the slow path's to answer).
 *
 * @param {FrameTable} table @param {number} address
 */
export function placeOf(table, address){
    const { bits, place } = readEntry(table, Math.floor(address / FRAME_BYTES), address);
    return (bits & FRAME_CHECK) !== 0 ? -1 : place;
}

/**
 * The page file's name of a frame: what `PageFile.evict` is given for it.
 *
 * @param {string} prefix @param {number} frame @param {number} generation
 */
export const frameName = (prefix, frame, generation)=>`${prefix}${frame}.${generation >>> 0}`;

/** The views of pages kept, by page: those of 128 MiB of RAM, some 200 KB of the thread's own. */
const VIEWS_KEPT = 2048;
/**
 * The view of the frame's page at byte `at` of `all`, made once a page while its place among those
 * kept is its own: a disk is handed a view, and one a page moved was most of what a program short
 * of memory made.
 *
 * @returns {(all: Uint8Array, at: number) => Uint8Array}
 */
export function createFrameViews(){
    /** @type {(Uint8Array | null)[]} */
    let views = [];
    /** @type {ArrayBufferLike | null} */
    let over = null;
    return (all, at)=>{
        // A memory grown has another buffer: none of the one before is kept.
        if (all.buffer !== over)
        {
            views = new Array(VIEWS_KEPT).fill(null);
            over = all.buffer;
        }
        const place = Math.floor(at / FRAME_BYTES) % VIEWS_KEPT;
        const kept = views[place];
        return kept !== null && kept.byteOffset === all.byteOffset + at ? kept
            : (views[place] = all.subarray(at, at + FRAME_BYTES));
    };
}
