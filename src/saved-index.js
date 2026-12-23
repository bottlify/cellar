/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The files a keeper keeps on its disk, by name, and its last saved index read from them:
 * apart from the keeper, so that a page that only asks what a cache holds, and every thread
 * that imports the advanced entry, loads no keeper.
 */

import { bodySum } from './body-sum.js';
import { DOUBT, readIndexFile } from './index-file.js';
import { F_ONLY_COPY } from './shared.js';

/** Packs a run opens at most: 64 TiB of the default packs. */
export const MAX_PACKS = 1 << 20;
/** The keeper's two index files: a save goes to the one not holding the last whole base. */
export const INDEX_FILES = /** @type {const} */ (['index-a', 'index-b']);

/** A pack's file on the disk. @param {number} number */
export const packFile = number=>`pack-${number}`;

/**
 * Which of the two index files is the index: the whole one of the later
 * generation, -1 for neither.
 *
 * @param {(import('./index-file.js').IndexFileState | null)[]} read
 */
export const newerIndex = read=>(read[1] !== null && (read[0] === null
    || read[1].generation > read[0].generation) ? 1 : read[0] !== null ? 0 : -1);

/**
 * The bodies a keeper's disk holds as its last saved index says, read without
 * a keeper and without writing anything: a page asking how much of a cache is
 * there, or putting a whole file together from its bodies. Each body by name,
 * in pack `packFile(pack)` at `offset`, `length` bytes; `packs` every pack
 * whose file may be on the disk (one let go of is listed until its file is
 * gone); null where neither file is an index. A body past its pack's end is
 * the reader's to check: the index is true of the disk only as of its save. `sum`: what the
 * body's bytes read there are to be held against (`savedBodyWhole`) before they are used, as a
 * power cut may have lost some; null where the disk held them for sure.
 *
 * @param {(Uint8Array | null)[]} files  the bytes of `INDEX_FILES`, in order; null for one
 *     the disk does not have
 * @returns {{ packs: number[], bodies: Map<string, { pack: number, offset: number,
 *     length: number, sum: number | null }> } | null}
 */
export function readSaved(files){
    const read = INDEX_FILES.map((_, at)=>{
        const bytes = files[at];
        return bytes ? readIndexFile(bytes, MAX_PACKS, F_ONLY_COPY) : null;
    });
    const chosen = newerIndex(read);
    const saved = chosen < 0 ? null : read[chosen];
    if (!saved)
    {
        return null;
    }
    return { packs: [...saved.packs], bodies: new Map([...saved.entries].map(([name, entry])=>
        [name, { pack: entry.pack, offset: entry.offset, length: entry.length,
            sum: (entry.flags & DOUBT) !== 0 ? entry.sum : null }])) };
}

/**
 * Whether `bytes`, read from a pack where the saved index says a body lies, are that body.
 *
 * @param {{ length: number, sum: number | null }} body  as `readSaved` has it
 * @param {Uint8Array} bytes
 */
export const savedBodyWhole = ({ length, sum }, bytes)=>bytes.length === length
    && (sum === null || bodySum(bytes) === sum);
