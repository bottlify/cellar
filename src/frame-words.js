/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the words of a space of frames lie that others read: the pages' account, which sums
 * what is on its way back, and a thread with no frames open that weighs whether one can leave
 * (`runKinds`) - a keeper's. The rest of a space is `frames.js`'s, which such a thread need
 * not load.
 * `frames.js` binds these as constants of its own: one imported is read at each use, and its hot
 * paths were a fifth slower for it. A hot reader added here does the same.
 */

import { FRAMES_MOST } from './frame-table.js';
import { WrongLayout, viewsTo } from './bytes.js';

/** The bytes of a page, as every module of the memory counts them. */
const PAGE_BYTES = 65536;

/**
 * The words of a space's head that say what is on its way back to the account: the pages
 * given once quiet, and the counts of its frames by kind, of which those being put out
 * (`KIND_EVICTING`, `KIND_WRITING`). Named here for `Pages.coming`, which reads them.
 */
export const SPACE_GIVING = 5;
/** The pins on its frames now. */
export const SPACE_PINS = 7;
export const SPACE_KINDS = 63;
export const KIND_EVICTING = 2;
export const KIND_WRITING = 3;
/** A frame being read back onto its page: it may leave once it is there. */
export const KIND_RESTORING = 5;

/** A space refuses a run: every run of its length crosses a frame pinned there. */
export const RUN_PINNED = 1;
/**
 * A space refuses a run: every run of its length crosses a page that cannot leave - one
 * placed by another than a space's frames, or a frame with nowhere to go.
 */
export const RUN_APART = 2;
/** A run crosses a frame of a space whose thread waits for pages in its section (`waitedIn`). */
export const RUN_WAITED = 16;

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
    'zeroFaults', 'fallbackPages', 'alternatePages', 'homeWaits', 'homeWaitUs',
    'homeWaitMostUs', 'wentHome', 'movedAside']);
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
/** A positive return ticket, the negative id of an active writer, or zero. */
export const P_GIVE = 1;
export const PAGE_WORDS = 4;

/**
 * Where the space's end is, its low two bits, 0 before (`close({ end })`), and above them the
 * ticket that says no other thread looks at it from before that (`Pages.looksTicket`), 0 till it
 * is taken. `ENDING`: its frames let go of, gives still waiting for quiet; the next settle that
 * finds them and the ticket passed goes on, on any opening. `ENDED`: off the account, and the
 * pages under its head its host's to give once this ticket passed too.
 */
export const H_ENDING = 13;
export const ENDING = 1;
export const ENDED = 2;
export const END_STEP = 3;
/** The head's first word: its frames, under the tag of how its words lie. */
export const H_COUNT = 0;
// Publish the version and the count in one store. Older readers cannot
// mistake the negative tagged value for a count, even by account place.
export const FRAME_LAYOUT = -0x4d000000;
/** @param {Int32Array} words @param {number} [from]  the space's first word in them */
export function frameCount(words, from = 0){
    const tag = Atomics.load(words, from + H_COUNT);
    if (tag === 0)
    {
        return 0;
    }
    const count = tag - FRAME_LAYOUT;
    if (count < 1 || count > FRAMES_MOST)
    {
        throw new WrongLayout('frames', { at: words.byteOffset + 4 * from });
    }
    return count;
}

/** How many runs are chosen by the homes they lie on before the lowest is taken as it comes. */
export const RUNS_WEIGHED = 8;
/** What a program's page kept from its home costs a run, beside a page that leaves for it. */
export const HOME_COST = 4;

/**
 * The homes of the space that has them, as `lookAtHomes` found them for the look under way: how
 * many it uses, the first one's page, and the word its chunks' list begins at. One record for all,
 * as no look is made inside another; the views are the looker's own, as
 * kept here they would hold an ended run's memory.
 */
const homesSeen = { count: 0, from: 0, chunksAt: 0 };
/**
 * Looks which space has the homes (`Pages.homes`), for `homeWanted` to tell its pages: the views
 * it reads them in, null where none has them. As any thread reads it.
 *
 * @param {import('./pages.js').Pages} pages
 */
export const lookAtHomes = pages=>{
    const place = pages.homes === 0 ? -1 : pages.windowPlace();
    const space = place < 0 ? null : pages.spaceAt(place);
    homesSeen.count = 0;
    if (space === null)
    {
        return null;
    }
    // Any frame's state page may lie anywhere in it: seen as far as the thread sees it.
    const views = viewsTo(pages.memory, pages.memory.buffer.byteLength);
    homesSeen.count = Math.min(pages.homes, frameCount(views.ints, space.at / 4));
    homesSeen.from = pages.homesAt;
    homesSeen.chunksAt = space.at / 4 + D_AT;
    return views;
};
/**
 * Whether page `page` is the home of a frame its program has mapped, as `lookAtHomes` saw them:
 * what is laid there for long keeps that frame away for as long.
 *
 * @param {import('./bytes.js').Views} views  that look's @param {number} page
 */
export const homeWanted = (views, page)=>{
    const { count, from, chunksAt } = homesSeen;
    const frame = page - from;
    if (frame < 0 || frame >= count)
    {
        return false;
    }
    const { ints } = views;
    const states = Atomics.load(ints, chunksAt + (frame >>> CHUNK_SHIFT));
    return states !== 0 && (Atomics.load(ints, states * (PAGE_BYTES / 4)
        + (frame & CHUNK_FRAMES - 1) * FRAME_WORDS + F_STATE) & KIND) !== 0;
};

/**
 * Where a run of `length` pages is made, as `kindOf` sees its pages: the first page of
 * a run whose every page is free, on its way back, or a frame that can leave (`runKindOf`).
 * Beside a program's homes the one that keeps the fewest of its frames from theirs, the lowest of
 * those; once `RUNS_WEIGHED` of these had a page in the way after all, and with no homes, the
 * lowest from `floor` on, so a floor raised past a page in the way passes over no run that could
 * be made. Where none is, the refusal, negated: `RUN_PINNED` where a run would be but for frames
 * pinned (or one passed over below the floor), `RUN_WAITED` where but for frames held up by takers
 * that wait, else `RUN_APART`. One walk of the RAM's pages.
 *
 * @param {import('./pages.js').Pages} pages @param {number} length @param {number} floor
 * @param {(page: number) => number} kindOf  what a page is to the run: a space's own view,
 *     or one that reads every space's words
 */
export const runFor = (pages, length, floor, kindOf)=>{
    const wanted = floor - pages.first < RUNS_WEIGHED ? lookAtHomes(pages) : null;
    const from = wanted === null ? floor : pages.first;
    let best = -1;
    let least = Infinity;
    let homes = 0;
    let pinnedOnly = false;
    // A window contains a blocker exactly while its last occurrence is in it.
    let lastPinned = -1;
    let lastHeld = -1;
    let lastWaited = -1;
    let waitedOnly = false;
    for (let k = 0; k < pages.count; k++)
    {
        const kind = kindOf(pages.first + k);
        homes += wanted !== null && homeWanted(wanted, pages.first + k) ? 1 : 0;
        if (kind === RUN_PINNED)
        {
            lastPinned = k;
        }
        else if (kind === RUN_APART)
        {
            lastHeld = k;
        }
        else if (kind === RUN_WAITED)
        {
            lastWaited = k;
        }
        const first = k - length + 1;
        homes -= first > 0 && wanted !== null
            && homeWanted(wanted, pages.first + first - 1) ? 1 : 0;
        if (first >= 0 && lastHeld < first)
        {
            const start = pages.first + first;
            if (lastPinned >= first || start < from)
            {
                pinnedOnly = true;
            }
            else if (lastWaited >= first)
            {
                waitedOnly = true;
            }
            else if (wanted === null)
            {
                return start;
            }
            else if (homes < least)
            {
                best = start;
                least = homes;
            }
        }
    }
    return best >= 0 ? best : waitedOnly ? -RUN_WAITED : pinnedOnly ? -RUN_PINNED : -RUN_APART;
};

/**
 * What a frame's page is to a run, read in the words of the space at `place` by a thread that
 * need have no frames open: 0 on its way back or out, -1 a frame that can leave, `RUN_PINNED`,
 * or `RUN_APART` where it cannot. Read with no lock: its space looks again as it puts it out.
 * Null where no space is there. Its views are made once, for one look at many.
 *
 * @param {import('./pages.js').Pages} pages @param {number} place
 * @param {number} restoring  what one being read back is
 * @returns {((page: number) => number) | null}
 */
const frameLook = (pages, place, restoring)=>{
    const space = pages.spaceAt(place);
    const { buffer } = pages.memory;
    const count = space === null ? 0 : frameCount(new Int32Array(buffer, space.at, 1));
    if (space === null || count === 0)
    {
        return null;
    }
    const at = D_AT + chunksOf(count) - pages.first * PAGE_WORDS;
    const head = new Int32Array(buffer, space.at, D_AT + chunksOf(count)
        + pages.count * PAGE_WORDS);
    const all = new Int32Array(buffer);
    const goes = pages.filed() || pages.movesAside();
    // Of one that ends every page is on its way back, and its frames' words with them.
    if (Atomics.load(head, H_ENDING) !== 0)
    {
        return ()=>0;
    }
    return page=>{
        if (Atomics.load(head, at + page * PAGE_WORDS + P_GIVE) !== 0)
        {
            return 0;
        }
        const owner = Atomics.load(head, at + page * PAGE_WORDS + P_OWNER);
        const states = owner <= 0 ? 0 : Atomics.load(head, D_AT + (owner - 1 >>> CHUNK_SHIFT));
        if (states === 0)
        {
            // Taken and not named yet: a frame's soon.
            return owner === 0 ? -1 : RUN_APART;
        }
        const state = Atomics.load(all, states * (PAGE_BYTES / 4)
            + (owner - 1 & CHUNK_FRAMES - 1) * FRAME_WORDS + F_STATE);
        const kind = state & KIND;
        if (kind === KIND_EVICTING || kind === KIND_WRITING)
        {
            return 0;
        }
        // Written, no page file in the run and no page to move it to: it cannot go, pinned or not.
        return kind === KIND_RESTORING ? restoring : kind !== RESIDENT
            || !(goes || (state & (SOURCE | DIRTY)) === SOURCE) ? RUN_APART
            : state >= PIN ? RUN_PINNED : -1;
    };
};

/**
 * What each page of the account is to a run, as any thread reads it (`runFor`'s `kindOf`): 0
 * free or on its way, -1 a frame that can leave, else what is in the way - `RUN_WAITED` for one
 * that could leave but for a taker that waits in its space (`Pages.seeWaited` first).
 *
 * @param {import('./pages.js').Pages} pages
 * @param {number} [restoring]  what a frame being read back is: in a run's way by default
 * @returns {(page: number) => number}
 */
export const runKinds = (pages, restoring = RUN_APART)=>{
    /** @type {Map<number, ReturnType<typeof frameLook>>} */
    const looks = new Map();
    return page=>{
        if (!pages.taken(page))
        {
            return 0;
        }
        const place = pages.framer(page);
        if (place < 0)
        {
            return RUN_APART;
        }
        let look = looks.get(place);
        if (look === undefined)
        {
            look = frameLook(pages, place, restoring);
            looks.set(place, look);
        }
        const kind = look === null ? RUN_APART : look(page);
        return kind <= 0 && pages.waitedIn(place) ? RUN_WAITED : kind;
    };
};
