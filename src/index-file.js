/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The cache's index as the disk keeps it, for the next run: which body of
 * which name lies where in which pack. The keeper saves it every few seconds
 * while bodies come and go, so a save writes what changed, not the whole.
 *
 * A file is chunks one after another. The first is a base, the whole index
 * then; each after it a delta, the entries of the names whose place changed
 * since the chunk before (a name with no body any more is an entry of pack
 * -1), or a base again, which takes the place of all before it. A chunk
 * carries its generation, a checksum of its bytes and the checksum of the
 * chunk before it: a reader takes the chunks in order and stops at the first
 * that is not whole or does not follow, so a save torn mid-write leaves the
 * index of the save before it, and what a lost run left behind is never taken
 * for this one's. The keeper keeps two such files and begins one anew only
 * while the disk is sure to hold the other (`keeper.js`).
 *
 * Names are written as their UTF-16 units straight from the shared names, one
 * byte a unit where every unit of the name fits one: a save makes no string.
 *
 * Chunk, little-endian:
 *   u32 MAGIC, u32 its bytes, u32 kind (BASE, DELTA), f64 generation,
 *   u32 next pack number, u32 packs whose file may be on the disk,
 *   u32 the checksum of the chunk before, 0 for a file's first,
 *   each pack's { u32 number, u32 bytes of it the disk is sure to hold },
 *   u32 entries, each { i32 pack, u32 offset, u32 length, u8 flags, u32 the body's sum,
 *   u32 name units (the top bit: a byte a unit), the units },
 *   u32 the sum of every byte before it (`body-sum.js`; by bytes, a megabyte took over a ms).
 *
 * A pack is not flushed while a run goes on, so after a power cut an index may name bytes the
 * disk never got. A body past what the disk was sure to hold of its pack, or entered as in doubt
 * (`DOUBT`: brought over from a run before and not looked at since), is there only where its
 * bytes' sum is the entry's (`body-sum.js`).
 *
 * A chunk of before the sums (`MAGIC_BARE`) has no sum, no checksum of the chunk before and no
 * bytes of a pack, and FNV-1a at its end: its packs were flushed before it was written, so all it
 * names is sure.
 *
 * An index saved by Cellar 0.9.0 and before (JSON, version 1) is read as a
 * base, so the bodies it names are not lost to the change of layout.
 */

import { bodySum } from './body-sum.js';
import { readUnits, textOf } from './text.js';

const MAGIC = 0x34584943;
const MAGIC_BARE = 0x32584943;
export const BASE = 1;
export const DELTA = 2;
/** An entry's flag: its body's bytes are looked at (`body-sum.js`) before they are used. */
export const DOUBT = 64;
/** An entry's bytes before its name, and in a chunk of before the sums. */
const ENTRY_BYTES = 21;
const ENTRY_BYTES_BARE = 17;
/** A pack holds under 2 GiB (the keeper's `packBytes`): no body ends past it. */
const PACK_END = 2 ** 31;
/** Bytes of a chunk before its packs, and its checksum. */
const HEAD_BYTES = 32;
const HEAD_BYTES_BARE = 28;
/** The packs a chunk's head has room kept for before its entries: more move them up once. */
const RESERVED_PACKS = 64;
/** The top bit of an entry's unit count: its name is one byte a unit. */
const NARROW = 0x80000000;

/**
 * FNV-1a: the checksum of a chunk of before the sums.
 *
 * @param {Uint8Array} bytes @param {number} from @param {number} to
 */
const checksumBare = (bytes, from, to)=>{
    let hash = 0x811c9dc5;
    for (let at = from; at < to; at++)
    {
        hash = Math.imul(hash ^ bytes[at], 0x01000193);
    }
    return hash >>> 0;
};

/** The most a writer keeps between chunks: one that grew past it is let go of. */
const KEPT_BYTES = 256 * 1024;

/**
 * Builds one chunk: its entries added one at a time, then the chunk made. `again` begins the next
 * over the same bytes, the chunk before it written by then.
 *
 * @param {number} [expected]  the bytes it is likely to take, so that it is not moved as it grows
 */
export function chunkWriter(expected = 0){
    let bytes = new Uint8Array(Math.max(64 * 1024, expected));
    let view = new DataView(bytes.buffer);
    // The entries go after room for the head, its count and so many packs; the head
    // is written into it at the end, so the chunk is handed as it lies, not copied.
    let start = HEAD_BYTES + RESERVED_PACKS * 8 + 4;
    let top = start;
    let count = 0;
    /** @param {number} more */
    const room = more=>{
        if (top + more > bytes.length)
        {
            const larger = new Uint8Array(Math.max(top + more, bytes.length * 2));
            larger.set(bytes.subarray(0, top));
            bytes = larger;
            view = new DataView(bytes.buffer);
        }
    };
    const self = {
        /** The next chunk begun, the last one's bytes let go of. */
        again(){
            if (bytes.length > KEPT_BYTES)
            {
                bytes = new Uint8Array(64 * 1024);
                view = new DataView(bytes.buffer);
            }
            start = top = HEAD_BYTES + RESERVED_PACKS * 8 + 4;
            count = 0;
            return self;
        },
        /** Entries added. */
        count: ()=>count,
        /**
         * An entry: the body of the name `units[from, from + length)` lies at
         * `offset` of pack `pack`, `bodyLength` bytes; pack -1 for none.
         *
         * @param {number} pack @param {number} offset @param {number} bodyLength
         * @param {number} flags @param {number} sum @param {ArrayLike<number>} units
         * @param {number} from @param {number} length
         */
        entry(pack, offset, bodyLength, flags, sum, units, from, length){
            let narrow = true;
            for (let i = from; i < from + length; i++)
            {
                if (units[i] > 0xff)
                {
                    narrow = false;
                    break;
                }
            }
            room(ENTRY_BYTES + length * (narrow ? 1 : 2));
            view.setInt32(top, pack, true);
            view.setUint32(top + 4, offset, true);
            view.setUint32(top + 8, bodyLength, true);
            bytes[top + 12] = flags;
            view.setUint32(top + 13, sum, true);
            view.setUint32(top + 17, narrow ? (length | NARROW) >>> 0 : length, true);
            top += ENTRY_BYTES;
            if (narrow)
            {
                for (let i = from; i < from + length; i++)
                {
                    bytes[top++] = units[i];
                }
            }
            else
            {
                for (let i = from; i < from + length; i++, top += 2)
                {
                    view.setUint16(top, units[i], true);
                }
            }
            count++;
        },
        /**
         * The chunk, its entries those added. `held`: the bytes of each of `packs` the disk is
         * sure to hold, none where it is left out; `after`: the checksum of the chunk before.
         *
         * @param {{ kind: number, generation: number, nextPack: number, packs: number[],
         *     held?: number[], after?: number }} head
         * @returns {Uint8Array}
         */
        finish({ kind, generation, nextPack, packs, held = [], after = 0 }){
            const headLength = HEAD_BYTES + packs.length * 8 + 4;
            if (headLength > start)
            {
                // More packs than the room kept: the entries moved up once.
                room(headLength - start + 4);
                bytes.copyWithin(headLength, start, top);
                top += headLength - start;
                start = headLength;
            }
            room(4);
            const from = start - headLength;
            const length = headLength + top - start + 4;
            const out = bytes.subarray(from, from + length);
            const words = new DataView(bytes.buffer, from, length);
            words.setUint32(0, MAGIC, true);
            words.setUint32(4, length, true);
            words.setUint32(8, kind, true);
            words.setFloat64(12, generation, true);
            words.setUint32(20, nextPack, true);
            words.setUint32(24, packs.length, true);
            words.setUint32(28, after, true);
            let at = HEAD_BYTES;
            for (let i = 0; i < packs.length; i++)
            {
                words.setUint32(at, packs[i], true);
                words.setUint32(at + 4, held[i] ?? 0, true);
                at += 8;
            }
            words.setUint32(at, count, true);
            words.setUint32(length - 4, bodySum(out.subarray(0, length - 4)), true);
            return out;
        },
    };
    return self;
}

/**
 * @typedef {{ pack: number, offset: number, length: number, flags: number, sum: number }} Entry
 *     where a name's body lies, and its sum, 0 in an index of before the sums; pack -1 for a
 *     name with none
 */

/**
 * @typedef {Object} Chunk
 * @property {number} kind @property {number} generation @property {number} nextPack
 * @property {number[]} packs  the numbers of the packs whose file may be on the disk when it was
 *     written: a pack let go of is listed until its file is gone
 * @property {Map<number, number>} held  the bytes of each the disk was sure to hold
 * @property {[string, Entry][]} entries
 * @property {number} after  the checksum of the chunk before it, -1 where it says none
 * @property {number} sum  its own checksum
 * @property {number} end  where it ends in its file
 */

/**
 * The chunk at `at`, or null where it is not whole: cut short, its checksum
 * wrong, a field past what a run counts to.
 *
 * @param {Uint8Array} bytes @param {number} at @param {number} maxPacks
 * @returns {Chunk | null}
 */
export function readChunk(bytes, at, maxPacks){
    if (at + HEAD_BYTES_BARE + 8 > bytes.length)
    {
        return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const length = view.getUint32(at + 4, true);
    const end = at + length;
    const magic = view.getUint32(at, true);
    const bare = magic === MAGIC_BARE;
    const headBytes = bare ? HEAD_BYTES_BARE : HEAD_BYTES;
    if ((magic !== MAGIC && !bare) || length < headBytes + 8 || end > bytes.length
        || view.getUint32(end - 4, true) !== (bare ? checksumBare(bytes, at, end - 4)
            : bodySum(bytes.subarray(at, end - 4))))
    {
        return null;
    }
    const kind = view.getUint32(at + 8, true);
    const generation = view.getFloat64(at + 12, true);
    const nextPack = view.getUint32(at + 20, true);
    const packCount = view.getUint32(at + 24, true);
    const packWords = bare ? 4 : 8;
    // A generation the next save can count on from; packs a run opens.
    if ((kind !== BASE && kind !== DELTA) || !Number.isSafeInteger(generation) || generation < 0
        || generation >= Number.MAX_SAFE_INTEGER || nextPack > maxPacks
        || headBytes + packCount * packWords + 8 > length)
    {
        return null;
    }
    let top = at + headBytes;
    /** @type {number[]} */
    const packs = [];
    /** @type {Map<number, number>} */
    const held = new Map();
    for (let i = 0; i < packCount; i++, top += packWords)
    {
        const pack = view.getUint32(top, true);
        // A pack listed twice would be opened twice: no keeper writes it.
        if (pack >= nextPack || held.has(pack))
        {
            return null;
        }
        held.set(pack, bare ? PACK_END : view.getUint32(top + 4, true));
        packs.push(pack);
    }
    const count = view.getUint32(top, true);
    top += 4;
    const entryBytes = bare ? ENTRY_BYTES_BARE : ENTRY_BYTES;
    /** @type {[string, Entry][]} */
    const entries = [];
    for (let i = 0; i < count; i++)
    {
        if (top + entryBytes > end - 4)
        {
            return null;
        }
        const pack = view.getInt32(top, true);
        const offset = view.getUint32(top + 4, true);
        const bodyLength = view.getUint32(top + 8, true);
        const flags = bytes[top + 12];
        const sum = bare ? 0 : view.getUint32(top + 13, true);
        const word = view.getUint32(top + entryBytes - 4, true);
        const narrow = (word & NARROW) !== 0;
        const units = (word & ~NARROW) >>> 0;
        top += entryBytes;
        const span = units * (narrow ? 1 : 2);
        if (top + span > end - 4)
        {
            return null;
        }
        const name = readUnits(bytes, top, units, !narrow);
        top += span;
        entries.push([name, { pack, offset, length: bodyLength, flags, sum }]);
    }
    return top === end - 4 ? { kind, generation, nextPack, packs, held, entries, end,
        after: bare ? -1 : view.getUint32(at + 28, true), sum: view.getUint32(end - 4, true) }
        : null;
}

/**
 * @typedef {Object} IndexFileState
 * @property {number} generation  the last whole chunk's
 * @property {number} nextPack @property {number[]} packs  as the last whole chunk says
 * @property {Map<number, number>} held  the bytes of each the disk was sure to hold
 * @property {Map<string, Entry>} entries  every name with a body, the chain applied: each in a
 *     pack the file lists, of a length, within what a pack holds
 * @property {Set<number>} onlyCopies  packs an entry of only copy named at any point of the
 *     chain: what the file could lead a run to, so long as it is the index read
 * @property {number} end  where the last whole chunk ends
 * @property {number} sum  the last whole chunk's checksum
 * @property {number} skipped  entries that did not say a body
 */

/**
 * Takes out of `state` the entries that do not say a body: in a pack the
 * file does not list, of no bytes, or past what a pack holds. Counted, the
 * rest of the index still the disk's. One past what the disk was sure to hold
 * of its pack is in doubt.
 *
 * @param {IndexFileState} state
 * @returns {IndexFileState}
 */
function bodiesOnly(state){
    const listed = new Set(state.packs);
    for (const [name, entry] of state.entries)
    {
        const { pack, offset, length } = entry;
        if (!listed.has(pack) || !(offset >= 0) || !(length > 0) || !(offset + length <= PACK_END))
        {
            state.entries.delete(name);
            state.skipped++;
        }
        else if (offset + length > (state.held.get(pack) ?? 0))
        {
            entry.flags |= DOUBT;
        }
    }
    return state;
}

/**
 * What one index file says: its base and every chunk after it that is whole and follows the one
 * before, applied in order; null where its base is not whole. A delta follows of the next
 * generation; a base of any later one, as a delta that failed before it spent its own.
 *
 * @param {Uint8Array} bytes @param {number} maxPacks  packs a run opens at most
 * @param {number} onlyCopy  the flag of an only copy
 * @returns {IndexFileState | null}
 */
export function readIndexFile(bytes, maxPacks, onlyCopy){
    if (bytes.length > 0 && bytes[0] === 0x7b)
    {
        return readVersion1(bytes, maxPacks, onlyCopy);
    }
    const base = readChunk(bytes, 0, maxPacks);
    if (base === null || base.kind !== BASE)
    {
        return null;
    }
    /** @type {IndexFileState} */
    const state = { generation: base.generation, nextPack: base.nextPack, packs: base.packs,
        held: base.held, entries: new Map(), onlyCopies: new Set(), end: base.end, sum: base.sum,
        skipped: 0 };
    for (let chunk = /** @type {Chunk | null} */ (base); chunk !== null;
        chunk = readChunk(bytes, state.end, maxPacks))
    {
        if (chunk !== base && ((chunk.after >= 0 && chunk.after !== state.sum)
            || (chunk.kind === DELTA ? chunk.generation !== state.generation + 1
                : chunk.generation <= state.generation)))
        {
            break;
        }
        if (chunk.kind === BASE)
        {
            state.entries.clear();
        }
        for (const [name, entry] of chunk.entries)
        {
            if (entry.pack < 0)
            {
                state.entries.delete(name);
                continue;
            }
            state.entries.set(name, entry);
            if (entry.flags & onlyCopy)
            {
                state.onlyCopies.add(entry.pack);
            }
        }
        state.generation = chunk.generation;
        state.nextPack = chunk.nextPack;
        state.packs = chunk.packs;
        state.held = chunk.held;
        state.end = chunk.end;
        state.sum = chunk.sum;
    }
    return bodiesOnly(state);
}

/**
 * An index of Cellar 0.9.0 and before: JSON, packs `pack-0` up to its count.
 *
 * @param {Uint8Array} bytes @param {number} maxPacks @param {number} onlyCopy
 * @returns {IndexFileState | null}
 */
function readVersion1(bytes, maxPacks, onlyCopy){
    let saved;
    try
    {
        saved = JSON.parse(textOf(bytes));
    }
    catch {
        // Torn mid-write: the other file is the index.
        return null;
    }
    if (saved?.version !== 1 || !Number.isSafeInteger(saved.generation) || saved.generation < 0
        || saved.generation >= Number.MAX_SAFE_INTEGER || !Number.isInteger(saved.packs)
        || saved.packs < 0 || saved.packs > maxPacks || !Array.isArray(saved.records))
    {
        return null;
    }
    /** @type {IndexFileState} */
    const state = { generation: saved.generation, nextPack: saved.packs,
        packs: Array.from({ length: saved.packs }, (_, at)=>at), held: new Map(),
        entries: new Map(), onlyCopies: new Set(), end: bytes.length, sum: 0, skipped: 0 };
    state.packs.forEach(number=>state.held.set(number, PACK_END));
    for (const entry of saved.records)
    {
        // An entry that does not say a body is skipped, not trusted: the
        // rest of the index is still the disk's.
        if (!Array.isArray(entry) || entry.length !== 5 || typeof entry[0] !== 'string'
            || !entry.slice(1).every(Number.isInteger) || entry[1] < 0 || entry[1] >= saved.packs)
        {
            state.skipped++;
            continue;
        }
        const [name, pack, offset, length, flags] = entry;
        state.entries.set(name, { pack, offset, length, flags: flags & onlyCopy, sum: 0 });
        if (flags & onlyCopy)
        {
            state.onlyCopies.add(pack);
        }
    }
    return bodiesOnly(state);
}
