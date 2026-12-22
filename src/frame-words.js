/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the words of a space of frames lie that others read: the pages' account, which sums
 * what is on its way back, and a thread with no frames open that weighs whether one can leave
 * (`frameLook`) - a keeper's. The rest of a space is `frames.js`'s, which such a thread need
 * not load.
 */

import { FRAMES_MOST } from './frame-table.js';
import { WrongLayout } from './bytes.js';

/** The bytes of a page, as every module of the memory counts them. */
const PAGE_BYTES = 65536;

/**
 * The words of a space's head that say what is on its way back to the account: the pages
 * given once quiet, and the counts of its frames by kind, of which those being put out
 * (`KIND_EVICTING`, `KIND_WRITING`). Named here for `Pages.coming`, which reads them.
 */
export const SPACE_GIVING = 5;
export const SPACE_KINDS = 63;
export const KIND_EVICTING = 2;
export const KIND_WRITING = 3;

/** A frame's state, the low bits of its state word (`KIND`): on its page. */
export const RESIDENT = 1;
/**
 * A source's frame mapped onto a page of a body of the cache (`FrameSource.body`), not
 * one of its own: clean, outside the space's clock, the body held while any frame of
 * the space maps it, let go of once quiet (`P_LENT`).
 */
export const LENT = 8;
export const KIND = 15;
/**
 * Backed by a source (`source`) until unmapped: with no page it is filled from the
 * source, not zeroed. Without DIRTY it is clean - its contents the source's, made
 * again by a fill - so it leaves with nothing written.
 */
export const SOURCE = 64;
/** A source's frame its program may write, filled: its own from then on, a frame like any. */
export const DIRTY = 128;
/** One pin; the pins on a frame are its state word from this bit up. */
export const PIN = 512;

/** The frames in each state, `K_AT + state`. */
export const K_AT = SPACE_KINDS;
export const COUNTERS = /** @type {const} */ ([
    'mapped', 'freed', 'pins', 'releases', 'badReleases', 'trimmed', 'touched', 'evictions',
    'pagesOut', 'pagesIn', 'cancelled', 'stale', 'evictFailed', 'restoreFailed', 'refused',
    'realFaults', 'later', 'undropped', 'waitTimedOut', 'looked', 'recovered',
    'locksBroken', 'pinsAtGone', 'discarded', 'discardPinned', 'offered', 'reclaimedLost',
    'sourced', 'filled', 'fillFailed', 'fillLater', 'owned', 'gaveForDemand', 'gaveForRun',
    'wantedOfOthers', 'othersPutOut', 'noPageFile',
    'ceilingRefused', 'pinsRefused', 'putOutRefused', 'wantsWithdrawn',
    'overCommit', 'detached', 'detachRefused', 'movedLooks', 'aliasesLost',
    'lent', 'copiedOnWrite', 'lendNoRoom', 'lentEvicted',
    'zeroFaults', 'fallbackPages', 'alternatePages',
]);
export const C_AT = K_AT + LENT + 1;
/** The directory: for each chunk the page its frames' words lie in, 0 for none. */
export const D_AT = C_AT + COUNTERS.length;

export const F_STATE = 0;
export const FRAME_WORDS = 4;
/** The frames whose words one page holds: 4096, 256 MiB of the space. */
export const CHUNK_FRAMES = PAGE_BYTES / 4 / FRAME_WORDS;
/** A frame's chunk is its number shifted by this: a count's bits, not a position's. */
export const CHUNK_SHIFT = Math.log2(CHUNK_FRAMES);
/** The chunks of a space of `count` frames. @param {number} count */
export const chunksOf = count=>Math.ceil(count / CHUNK_FRAMES);

/**
 * The frame a page holds, plus one; 0 for none; -(chunk + 1) for a state page,
 * the words of chunk `chunk`'s frames.
 */
export const P_OWNER = 0;
export const PAGE_WORDS = 4;

/** The head's first word: its frames, under the tag of how its words lie. */
export const H_COUNT = 0;
// Publish the version and the count in one store. Older readers cannot
// mistake the negative tagged value for a count, even by account place.
export const FRAME_LAYOUT = -0x4a000000;
/** @param {Int32Array} words */
export function frameCount(words){
    const tag = Atomics.load(words, H_COUNT);
    if (tag === 0)
    {
        return 0;
    }
    const count = tag - FRAME_LAYOUT;
    if (count < 1 || count > FRAMES_MOST)
    {
        throw new WrongLayout('frames', { at: words.byteOffset });
    }
    return count;
}

/**
 * How the frames of the space at `place` are weighed by a thread that has none open: whether
 * the one on a page can leave it, as the space's words say now - on its page or on its way
 * out, not pinned, and with somewhere to go. Read with no lock: its space looks again as it
 * puts it out. Null where no space is there. Its views are made once, for one look at many.
 *
 * @param {import('./pages.js').Pages} pages @param {number} place
 * @returns {((page: number) => boolean) | null}
 */
export const frameLook = (pages, place)=>{
    const space = pages.spaceAt(place);
    const { buffer } = pages.memory;
    const count = space === null ? 0 : frameCount(new Int32Array(buffer, space.at, 1));
    if (space === null || count === 0)
    {
        return null;
    }
    const owners = D_AT + chunksOf(count) - pages.first * PAGE_WORDS + P_OWNER;
    const head = new Int32Array(buffer, space.at, D_AT + chunksOf(count)
        + pages.count * PAGE_WORDS);
    const all = new Int32Array(buffer);
    return page=>{
        const frame = Atomics.load(head, owners + page * PAGE_WORDS) - 1;
        const states = frame < 0 ? 0 : Atomics.load(head, D_AT + (frame >>> CHUNK_SHIFT));
        if (states === 0)
        {
            return false;
        }
        const state = Atomics.load(all, states * (PAGE_BYTES / 4)
            + (frame & CHUNK_FRAMES - 1) * FRAME_WORDS + F_STATE);
        const kind = state & KIND;
        return kind === KIND_EVICTING || kind === KIND_WRITING || (kind === RESIDENT
            && state < PIN && (pages.filed() || (state & (SOURCE | DIRTY)) === SOURCE));
    };
};
