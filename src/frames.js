/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * frames - a virtual space whose addresses stay put over one shared memory:
 * its frames backed by pages of the memory (`openPages`), cold ones put out to
 * the page file as bodies of the keeper (`evict`, `restore` by name) and read
 * back on the access that needs them, the mapping in a frame table every
 * reader reads (`frame-table.js`).
 *
 * This is for a host whose addresses must not move - an emulator's guest
 * memory, a translator's code reading it. A host that names its data (a
 * video editor's frames) keeps bodies in the cache instead (`Reader.keep`,
 * `coolNow`); nothing there goes through a frame table.
 *
 * Everything a frame is - its state, the pins on it, its generation, when it
 * was trimmed, the page that holds it - lies in the memory beside the table,
 * and each page of the RAM says which frame it holds and when it may be given
 * back, so every thread sees and changes one state with Atomics under one
 * short lock word, never held over a wait, the disk or a scan. What scales is
 * the RAM, not the space: the clock, trims, evictions and the work waiting for
 * quiet walk the pages, and the states are counted as they change.
 *
 * Wasm has no accessed bit, so use is learnt as a system without one learns
 * it: the clock marks frames FRAME_TRIMMED (FRAME_CHECK with it), and the next
 * access to one takes the slow path, whose `fault` clears it - no disk. A frame
 * the clock finds still trimmed was not used since: it goes. A pinned frame is
 * never trimmed or evicted.
 *
 * A range may be backed by a source (`source`, a file mapped as it lies): its
 * frames filled from it on their first access by the fault that reads a frame
 * back, a frame its program may not write clean - let go of with nothing
 * written, filled again - and one it may write its own from its first fill.
 *
 * An eviction unmaps the frame at once (FRAME_CHECK and FRAME_OUT, the null
 * frame) and writes its bytes out only once no thread holds a delta read before
 * (`quiet`): a region running on writes the page nobody has been given yet, and
 * the write is kept. A generation per frame makes an eviction or a restore that
 * outlived a free, a remap or a cancel do nothing.
 */

import { CannotWait, deadlineOf, mayBlock, sharedOnly, waitFor, wake, whole } from './bell.js';
import { FRAMES_MOST, FRAME_BYTES, FRAME_CHECK, FRAME_CLOSED, FRAME_OUT, FRAME_TRIMMED,
    entryBytesFor, frameAt, frameBits, isUnmapped, mapFrame, markSeams } from './frame-table.js';
import { PAGE_BYTES, pagesAccountBytes } from './pages.js';
import { isShared, memoryKind } from './memory64.js';
import { breakOwned, lockOwned, unlockOwned } from './identity.js';
import { reaches, viewReaching, zero } from './bytes.js';

/** A frame's state, the low bits of its state word; the pins on it above them. */
const FREE = 0;
const RESIDENT = 1;
/** Unmapped for eviction, its page still its own, written out once quiet. */
const EVICTING = 2;
const WRITING = 3;
const ON_DISK = 4;
const RESTORING = 5;
/**
 * Mapped, its contents let go of (`discard`, an offer taken) or never made yet
 * (a source's): no page, the next access backs it with a zeroed one as `map`
 * does, or with its source's bytes.
 */
const ZERO = 6;
const KIND = 7;
/** Offered (`offer`), and lost once its contents went while offered: in the state word. */
const OFFERED = 8;
const LOST = 16;
/**
 * Backed by a source (`source`) until unmapped: with no page it is filled from the
 * source, not zeroed. Without DIRTY it is clean - its contents the source's, made
 * again by a fill - so it leaves with nothing written.
 */
const SOURCE = 32;
/** A source's frame its program may write, filled: its own from then on, a frame like any. */
const DIRTY = 64;
/**
 * A source's frame its program made its own (`own`): DIRTY from its fill on, whatever
 * the source's `writable` says - one not filled yet, or being filled, as one filled
 * again after its contents were let go of (`discard`). Until it is unmapped.
 */
const OWN = 128;
const FLAGS = OFFERED | LOST | SOURCE | DIRTY | OWN;
/** One pin; the pins on a frame are its state word from this bit up. */
const PIN = 256;
const PIN_SHIFT = 8;
/** The most pins a frame holds: one more would reach the word's sign. */
export const MOST_PINS = (2 ** 31 - 1) >>> PIN_SHIFT;

/*
 * The header's words, the frames in each state and the pins kept as they
 * change, the counters (`COUNTERS`), the state pages' directory; then each
 * page's words. Each frame's words lie in a state page of the account, one a
 * chunk of `CHUNK_FRAMES` frames, taken as the chunk's first frame is mapped and
 * kept until the space ends, so an opening reads its place once: the state is as
 * large as the chunks used, not the space.
 */
const H_COUNT = 0;
const H_LOCK = 1;
const H_SLEEPS = 2;
const H_PASS = 3;
/** The clock's hand, a page of the account. */
const H_HAND = 4;
/** Pages given back once quiet, not yet. */
const H_GIVING = 5;
const H_PINNED = 6;
const H_PINS = 7;
/** Frames offered now. */
const H_OFFERED = 8;
/** Of them, those room can be made from now: resident and not pinned. */
const H_TAKEABLE = 9;
/**
 * This space's word on the account (`Pages.joinSpace`), one more than its place,
 * where the pages its frames hold are counted: the one record of them, against
 * its share.
 */
const H_SPACE = 10;
/** The pages this space added to the account's demand and has not taken off. */
const H_WANT = 11;
/** The most pages this space's frames may hold (`openFrames`'s `most`); 0 for no ceiling. */
const H_MOST = 12;
/**
 * 1 while the space's end is under way - its frames let go of, gives still
 * waiting for quiet - which the next settle that finds them done finishes, on
 * any opening; 0 before (`close({ end })`).
 */
const H_ENDING = 13;
/**
 * The lock the head is made under, its maker's id (`lockOwned`): the space joined
 * and recorded, then the count said last, so a maker stopped or refused anywhere
 * leaves the head unmade for the next open, which finishes it.
 */
const H_MAKING = 14;
/** The frames in each state, `K_AT + state`. */
const K_AT = 15;
const COUNTERS = /** @type {const} */ ([
    'mapped', 'freed', 'pins', 'releases', 'badReleases', 'trimmed', 'touched', 'evictions',
    'pagesOut', 'pagesIn', 'cancelled', 'stale', 'evictFailed', 'restoreFailed', 'refused',
    'realFaults', 'later', 'undropped', 'waitTimedOut', 'looked', 'recovered',
    'locksBroken', 'pinsAtGone', 'discarded', 'discardPinned', 'offered', 'reclaimedLost',
    'sourced', 'filled', 'fillFailed', 'fillLater', 'owned', 'gaveForDemand', 'wantedOfOthers',
    'ceilingRefused', 'pinsRefused',
    'overCommit', 'detached', 'detachRefused', 'movedLooks',
]);
const C_AT = K_AT + 7;
/** The directory: for each chunk the page its frames' words lie in, 0 for none. */
const D_AT = C_AT + COUNTERS.length;
/** @param {(typeof COUNTERS)[number]} name */
const C = name=>C_AT + COUNTERS.indexOf(name);

const F_STATE = 0;
const F_GEN = 1;
/**
 * No generation: a word holds any int32, -1 too once a frame passed 2^32 - 1 of
 * them, so a frame a read back leaves is named by a number no word holds.
 */
const NOT_READ = 2 ** 32;
const F_PAGE = 2;
/**
 * In a frame's page word, above its page: the frame was detached and an entry of
 * it is in the table (`detach`) - what a read with an epoch looks at, in the word it
 * reads anyway, before it looks at the table. Kept by every write of the page.
 */
const MOVED = 1 << 30;
const PAGE_MASK = MOVED - 1;
/**
 * The quiet ticket an eviction waits on (`EVICTING`); the id of the opening that
 * writes or reads the frame (`WRITING`, `RESTORING`), for `gone` - a frame's own
 * word, so a frame made busy names its owner in that step, page or not.
 */
const F_TICKET = 3;
const FRAME_WORDS = 4;
/** The frames whose words one page holds: 4096, 256 MiB of the space. */
const CHUNK_FRAMES = PAGE_BYTES / 4 / FRAME_WORDS;
/** A frame's chunk is its number shifted by this: a count's bits, not a position's. */
const CHUNK_SHIFT = Math.log2(CHUNK_FRAMES);
/** The chunks of a space of `count` frames. @param {number} count */
const chunksOf = count=>Math.ceil(count / CHUNK_FRAMES);

/**
 * The frame a page holds, plus one; 0 for none; -(chunk + 1) for a state page,
 * the words of chunk `chunk`'s frames.
 */
const P_OWNER = 0;
/**
 * The ticket its giving back waits on; 0 for none; the giver's id, negative, while
 * it gives it.
 */
const P_GIVE = 1;
/**
 * The pass its frame was trimmed at: a page's, as a stamp means something only
 * while the frame is trimmed, resident on it.
 */
const P_STAMP = 2;
const PAGE_WORDS = 3;

/** `pinLook`'s answers where no frame blocked the pin. */
const PIN_LATER = -1;
const PIN_REFUSED = -2;
const PIN_DONE = -3;

/** How long a thread waits for another's write or read of a frame before it says so. */
const BUSY_WAIT_MS = 30_000;

/**
 * The bytes the head of the state of `count` frames over an account of
 * `pageCount` pages (`Pages.count`) takes, beside their table: the counts, the
 * directory and the pages' words. The frames' own words lie in pages the frames
 * take from the account as they are used (16 bytes a frame, a page a chunk of
 * 4096 frames).
 *
 * @param {number} count @param {number} pageCount
 */
export const framesBytes = (count, pageCount)=>(D_AT + chunksOf(count)
    + pageCount * PAGE_WORDS + waitingWords(pageCount) + DETACHED_WORDS) * 4;

/**
 * The most frames `detach` has moved whose pins are not all let go of yet: the
 * entries of the space's table of them.
 */
export const DETACHED_MOST = 256;
/**
 * The table of frames detached, after the pages' words: the detaches made (the
 * epoch, a count that wraps), the entries in use, then its slots, twice as many as
 * entries, each - the frame it was detached from plus one (0: never used since the
 * table was last empty, -1: freed), the epoch it was, the frame its page and pins
 * went to. A frame's entries lie from the slot its number hashes to on, one after
 * another (`slotOfFrame`): a look ends at a slot never used, and a freed one keeps
 * the run whole until no entry is in use.
 */
const DETACHED_SLOTS = 2 * DETACHED_MOST;
const DETACHED_WORDS = 2 + 3 * DETACHED_SLOTS;
/** The slot frame `frame`'s entries begin their look at. @param {number} frame */
const slotOfFrame = frame=>Math.imul(frame, 0x9e3779b1) >>> (32 - Math.log2(DETACHED_SLOTS));
/** A slot freed: a look goes on past it. */
const FREED = -1;

/**
 * The words of the set of the pages that wait for quiet - given back, or their
 * frame being put out - over `pageCount` pages: a bit a page, then a bit a word
 * of those. A walk of the pages waiting looks at these, not at every page.
 *
 * @param {number} pageCount
 */
const waitingWords = pageCount=>Math.ceil(pageCount / 32) + Math.ceil(pageCount / 1024);

/**
 * What a fault, a map or a view comes to: `ok` - done, access again (a fault's
 * frame is mapped now); `real` - not a frame this space backs, or FRAME_CHECK
 * only for a page its owner closed: the caller's own fault; `later` - room is on
 * its way: leave the section, `settle`, ask again (`waitRoom`); or a source's bytes
 * are (its `fill` said so): leave the section, ask again once its host has them;
 * `failed` - not possible: a frame pinned `MOST_PINS` times already, no
 * room and nothing to evict, the page file refused, or a frame another thread
 * had busy did not come back in time; counted.
 *
 * @typedef {'ok' | 'real' | 'later' | 'failed'} FrameAnswer
 */

/**
 * The page file the frames go out to and come back from: a keeper's own calls
 * on its thread (`Keeper.evict`, `restore`, `drop`), or the same over a remote
 * keeper whose pages are this memory (`openKeeperClient`'s `evict(name, offset,
 * length)` called with the view's place).
 *
 * @typedef {{ evict: (name: string, view: Uint8Array) => boolean,
 *     restore: (name: string, view: Uint8Array) => boolean,
 *     drop: (name: string) => unknown }} PageFile
 */

/**
 * What a range of frames is made from (`Frames.source`): a file mapped as it
 * lies, a program's image read the first time a page of it is touched. `fill`
 * writes all 64 KiB of frame `frame`'s page - the file's bytes at the frame's
 * offset, zeros past its end, and any change the host makes to them (a PE
 * image's base relocations) - and answers whether it could; synchronous, as
 * `PageFile.restore`. `'later'` where its bytes are not there yet (a block still
 * on its way): the frame stays unfilled, its page given back, and the call that
 * met it answers `later` - not a loss; the next access fills it. A change that
 * spans two frames (a 4-byte fixup at 0xFFFE) is written by each frame's fill for
 * its own bytes of it: the two are filled
 * apart, in either order, each again after it went. `writable` says whether the
 * program may write the frame, asked at each fill: one that may is its own from
 * its first fill, put out to the page file and read back from it; one that may not
 * is clean, let go of with nothing written and filled again - until its program
 * makes it its own (`own`), as a write to a page of an image makes it a private
 * copy, whatever `writable` says. A function does not cross threads:
 * each opening is given the source by its host (`source` on every opening).
 *
 * @typedef {{ fill: (frame: number, bytes: Uint8Array) => boolean | 'later',
 *     writable: (frame: number) => boolean }} FrameSource
 */

/**
 * Refuses, before anything is written, frames whose parts would write over
 * each other: the pages' account or quiet's words not of this memory, or the
 * frames' state `[at, at + bytes)` over the table, the pages' account or
 * quiet's words. The state and the table may lie in pages the account handed
 * out - each process of a run keeps its own there - checked once the state can
 * be read (the pages under them). A host's mistake here would otherwise corrupt
 * another part's bytes in silence; checked once, at open.
 *
 * @param {WebAssembly.Memory} memory @param {ArrayBufferView} table
 * @param {number} at @param {number} bytes @param {import('./pages.js').Pages} pages
 * @param {import('./quiet.js').Quiet} quiet
 */
const apart = (memory, table, at, bytes, pages, quiet)=>{
    if (pages.memory !== memory)
    {
        throw new RangeError('frames: the pages\' account is not in the memory');
    }
    // Quiet's words over the memory, or over its buffer: that one, or one it
    // had before it grew, whose words read the same.
    if (quiet.memory !== memory && quiet.memory !== memory.buffer
        && (!isShared(quiet.memory)
            || !reaches(memory, quiet.at + quiet.bytes)
            || Atomics.load(new Int32Array(quiet.memory, quiet.at, 2), 1)
                !== Atomics.load(new Int32Array(memory.buffer, quiet.at, 2), 1)))
    {
        throw new RangeError('frames: quiet\'s words are not in the memory');
    }
    /** @type {[string, number, number][]} */
    const parts = [['the pages\' account', pages.at, pagesAccountBytes(pages.count, pages.spaces)],
        ['quiet\'s words', quiet.at, quiet.bytes],
        ['the table', table.byteOffset, table.byteLength]];
    for (const [name, from, length] of parts)
    {
        if (at < from + length && from < at + bytes)
        {
            throw new RangeError(`frames: the frames' state overlaps ${name}`
                + ` ([${at}, ${at + bytes}) and [${from}, ${from + length}))`);
        }
    }
};

/**
 * The head of a space made where it is not yet: under its making's lock, a word of
 * its own on the account taken (`joinSpace`) and recorded, made the space's
 * (`joined`), its ceiling and last its count said. Every step is finished by the
 * next maker: a space recorded is joined by it, whoever took it; one taken and
 * not recorded is freed by the repair of a maker gone (`unjoin`). A maker refused
 * (every space taken) leaves the head unmade; one live inside is waited for a
 * bounded time (`LockHeld`).
 *
 * @param {Int32Array} words @param {import('./pages.js').Pages} pages
 * @param {number} most @param {number} count
 */
const makeHead = (words, pages, most, count)=>{
    const { identities } = pages.identity;
    lockOwned(words, H_MAKING, pages.identity, maker=>{
        identities.fence(maker);
        identities.left(()=>Atomics.load(words, H_MAKING) === maker);
        if (Atomics.load(words, H_SPACE) === 0)
        {
            pages.unjoin(maker);
        }
        if (Atomics.compareExchange(words, H_MAKING, maker, 0) === maker)
        {
            Atomics.add(words, C('locksBroken'), 1);
        }
    }, 'frames: a space made');
    try
    {
        if (Atomics.load(words, H_COUNT) === 0)
        {
            Atomics.store(words, H_MOST, most);
            if (Atomics.load(words, H_SPACE) === 0)
            {
                Atomics.store(words, H_SPACE, pages.joinSpace() + 1);
            }
            pages.joined(Atomics.load(words, H_SPACE) - 1);
            Atomics.store(words, H_COUNT, count);
        }
    }
    finally
    {
        // Its own lock only: a maker fenced inside may have been broken free of it.
        Atomics.compareExchange(words, H_MAKING, pages.id, 0);
    }
};

/**
 * Opens the frames of a virtual space. Every thread that maps, reads or faults
 * opens them the same way over the same memory.
 *
 * @param {Object} options
 * @param {WebAssembly.Memory} options.memory  the one memory
 * @param {import('./frame-table.js').FrameTable} options.table  the frame table, a view of
 *     `memory`, one entry a frame of the space (2^20 at most: 64 GiB)
 * @param {number} options.at  where the frames' state lies (`framesBytes`), zero when
 *     first opened, outside the pages handed out
 * @param {number} options.nullFrame  the null frame's place (a frame of the memory never
 *     written), in the terms of `base`
 * @param {number} [options.base]  the byte of the memory physical 0 lies at, a multiple of
 *     64 KiB: a page `p` is at `p * 65536 - base` in the table's terms
 * @param {import('./pages.js').Pages} options.pages  the memory's page account
 * @param {import('./quiet.js').Quiet} options.quiet  the threads that may hold deltas
 * @param {PageFile | null} [options.pageFile]  this thread's way to the page file; none:
 *     nothing is put out or read back from here (refused, counted)
 * @param {string} [options.prefix]  the page file's names for this space's frames
 * @param {number} [options.most]  the most pages this space's frames may hold, its
 *     host's ceiling for a process it keeps small; none by default (the share alone)
 * @param {boolean} [options.debug]  views revoked at `release`, so a use after it throws
 */
export function openFrames({ memory, table, at, nullFrame, base = 0, pages, quiet,
    pageFile = null, prefix = 'frames/', debug = false, most = Infinity })
{
    sharedOnly(memory.buffer, 'frames');
    const count = table.length;
    const ram = pages.count;
    if (!(count > 0 && count <= FRAMES_MOST && Number.isInteger(at) && at >= 0 && at % 4 === 0
        && reaches(memory, at + framesBytes(count, ram))
        && Number.isInteger(base) && base % FRAME_BYTES === 0 && base >= 0
        && Number.isInteger(nullFrame) && nullFrame >= 0 && nullFrame % FRAME_BYTES === 0))
    {
        throw new RangeError(`frames: ${count} frames (${FRAMES_MOST} at most: 64 GiB), their`
            + ` state at ${at}, base ${base}, the null frame at ${nullFrame}`);
    }
    // The entry's width follows the memory: 8 bytes where a page lies past 4 GiB.
    const entryBytes = entryBytesFor({ address: memoryKind(memory),
        pagesEnd: (pages.first + ram) * PAGE_BYTES - base });
    if (table.BYTES_PER_ELEMENT !== entryBytes)
    {
        throw new RangeError(`frames: a table of ${table.BYTES_PER_ELEMENT}-byte entries over`
            + ` pages reaching ${(pages.first + ram) * PAGE_BYTES - base} bytes, which take`
            + ` ${entryBytes}-byte ones (entryBytesFor)`);
    }
    apart(memory, table, at, framesBytes(count, ram), pages, quiet);
    const words = new Int32Array(memory.buffer, at, framesBytes(count, ram) / 4);
    const chunks = chunksOf(count);
    const DIR = D_AT;
    const PAGES_AT = D_AT + chunks - pages.first * PAGE_WORDS;
    /** The pages waiting for quiet (`waitingWords`): a bit a page, then a bit a word of them. */
    const WAITING_AT = D_AT + chunks + ram * PAGE_WORDS;
    const WAITING_WORDS_AT = WAITING_AT + Math.ceil(ram / 32);
    const WAITING_ABOVE = Math.ceil(ram / 1024);
    const EPOCH_AT = WAITING_AT + waitingWords(ram);
    const DETACHED_IN_USE = EPOCH_AT + 1;
    const DETACHED_AT = EPOCH_AT + 2;
    /**
     * Page `page` waits for quiet: its bit set, then its word's. Set where it
     * starts to (given back, its frame put out), taken off by the walk that finds
     * it waits no more; a repair sets those it finds waiting again.
     *
     * @param {number} page
     */
    const waiting = page=>{
        const index = page - pages.first;
        Atomics.or(words, WAITING_AT + (index >>> 5), 1 << (index & 31));
        Atomics.or(words, WAITING_WORDS_AT + (index >>> 10), 1 << ((index >>> 5) & 31));
    };
    /**
     * Page `page` waits no more: its bit cleared, and its word's where none of its
     * pages waits - looked at again after, so a page another thread set meanwhile
     * keeps its word's bit.
     *
     * @param {number} page
     */
    const waitsNoMore = page=>{
        const index = page - pages.first;
        const word = WAITING_AT + (index >>> 5);
        const bit = 1 << (index & 31);
        if ((Atomics.and(words, word, ~bit) & ~bit) === 0)
        {
            const above = WAITING_WORDS_AT + (index >>> 10);
            const its = 1 << ((index >>> 5) & 31);
            Atomics.and(words, above, ~its);
            if (Atomics.load(words, word) !== 0)
            {
                Atomics.or(words, above, its);
            }
        }
    };
    /**
     * Each page waiting for quiet handed to `each`, the lowest first: the words
     * of the set with a page in it only.
     *
     * @param {(page: number) => void} each
     */
    const eachWaiting = each=>{
        for (let above = 0; above < WAITING_ABOVE; above++)
        {
            for (let its = Atomics.load(words, WAITING_WORDS_AT + above); its !== 0; its &= its - 1)
            {
                const w = above * 32 + 31 - Math.clz32(its & -its);
                for (let bits = Atomics.load(words, WAITING_AT + w); bits !== 0; bits &= bits - 1)
                {
                    each(pages.first + w * 32 + 31 - Math.clz32(bits & -bits));
                }
            }
        }
    };
    /**
     * The account's pages the frames' state and table lie in: each taken and
     * placed (the account's PLACED word, not a frame's page), recorded by no
     * frame of this space - so the clock, a room made, a repair and a discard,
     * which walk only the pages a frame records, never touch one - or refused,
     * the page named. Never given back here: the host's, once the space ended.
     */
    for (const [name, from, length] of /** @type {[string, number, number][]} */ ([
        ['the frames\' state', at, framesBytes(count, ram)],
        ['the frame table', table.buffer === memory.buffer || table.buffer === words.buffer
            ? table.byteOffset : -1, table.byteLength]]))
    {
        const first = from < 0 ? 0 : Math.max(pages.first, Math.floor(from / PAGE_BYTES));
        const end = from < 0 ? 0
            : Math.min(pages.first + ram, Math.ceil((from + length) / PAGE_BYTES));
        for (let page = first; page < end; page++)
        {
            if (!(pages.taken(page) && pages.takerOf(page) === 0))
            {
                throw new RangeError(`frames: page ${page} under ${name} is not taken and placed`);
            }
            if (Atomics.load(words, PAGES_AT + page * PAGE_WORDS + P_OWNER) !== 0
                || Atomics.load(words, PAGES_AT + page * PAGE_WORDS + P_GIVE) !== 0)
            {
                throw new RangeError(`frames: page ${page} under ${name} is a frame's of this`
                    + ' space');
            }
        }
    }
    if (!(most === Infinity || (Number.isInteger(most) && most > 0)))
    {
        throw new RangeError(`frames: a ceiling of ${most} pages`);
    }
    if (Atomics.load(words, H_COUNT) === 0)
    {
        makeHead(words, pages, most === Infinity ? 0 : most, count);
    }
    const said = Atomics.load(words, H_COUNT);
    if (said !== count)
    {
        throw new RangeError(`frames: the state at ${at} is of ${said} frames, not ${count}`);
    }
    // Its word on the account, one more than its place: recorded before the count.
    const space = Atomics.load(words, H_SPACE) - 1;
    // A table of another memory: the state's count read through the table's
    // buffer is not the count just said. (One of the same layout holding the
    // same count there passes: a check, not a proof.)
    if (table.buffer !== memory.buffer && (at + 4 * (H_COUNT + 1) > table.buffer.byteLength
        || Atomics.load(new Int32Array(table.buffer, at, H_COUNT + 1), H_COUNT) !== count))
    {
        throw new RangeError('frames: the table is no view of the memory as it is now');
    }
    /**
     * This opening's id, its pages' opening's (`Pages.id`): what its lock holds, its
     * busy frames say and its pages taken and not placed say, so one `gone` reaches
     * them all.
     */
    const id = pages.id;
    // The thread's identity, the pages': every lock taken and every fault
    // checks its fence first (`identity.js`).
    const identity = pages.identity;
    let closed = false;
    /** Its fence, then whether this opening was closed: every call's first. */
    const check = ()=>{
        identity.check();
        if (closed)
        {
            throw new Error('frames: this opening is closed');
        }
    };
    /**
     * `check`, then a call that would back, map or move frames refused where the
     * space's end is under way.
     */
    const live = ()=>{
        check();
        if (Atomics.load(words, H_ENDING) !== 0)
        {
            throw new Error('frames: the space is ending: a settle or a close ends it');
        }
    };
    /** @param {number} page @param {number} word */
    const pw = (page, word)=>PAGES_AT + page * PAGE_WORDS + word;
    /**
     * The memory's words, as far as the state pages last read need them: a frame's
     * words, and the head's as `wake` and `waitFor` meet them there.
     */
    let all = new Int32Array(memory.buffer);
    /** The head's word `word` in `all`. */
    const HEAD = at / 4;
    /**
     * Each chunk's state page, 0 where this opening has not seen it yet: read from
     * the directory once, as a chunk's page stays its own until the space ends
     * (`close({ end })`), so a hot path reads no directory.
     */
    const chunkPage = new Int32Array(chunks);
    /**
     * Chunk `chunk`'s state page as the directory names it now, kept, `all` made to
     * reach all of it; 0, nothing kept, where it has none yet.
     *
     * @param {number} chunk
     */
    const seeChunk = chunk=>{
        const page = Atomics.load(words, DIR + chunk);
        if (page !== 0)
        {
            all = viewReaching(all, memory, (page + 1) * PAGE_BYTES);
            chunkPage[chunk] = page;
        }
        return page;
    };
    /**
     * Where word `word` of frame `frame` lies in `all`; -1 where its chunk has no
     * state page: every frame of it is FREE.
     *
     * @param {number} frame @param {number} word
     */
    const fw = (frame, word)=>{
        const chunk = frame >>> CHUNK_SHIFT;
        const page = chunkPage[chunk] || seeChunk(chunk);
        return page === 0 ? -1
            : page * (PAGE_BYTES / 4) + (frame & (CHUNK_FRAMES - 1)) * FRAME_WORDS + word;
    };
    /** @param {number} frame @param {number} word */
    const get = (frame, word)=>{
        const index = fw(frame, word);
        return index < 0 ? 0 : Atomics.load(all, index);
    };
    /** @param {number} frame */
    const stateOf = frame=>get(frame, F_STATE);
    /** @param {number} frame @param {number} word @param {number} value */
    const put = (frame, word, value)=>{
        const index = fw(frame, word);
        if (index < 0)
        {
            throw new Error(`frames: frame ${frame} written with no state page`);
        }
        Atomics.store(all, index, value);
    };
    /** Frame `frame`'s page. @param {number} frame */
    const pageOf = frame=>get(frame, F_PAGE) & PAGE_MASK;
    /** Frame `frame` on page `page` from now on, its `MOVED` kept. @param {number} frame @param {number} page */
    const setPage = (frame, page)=>{
        put(frame, F_PAGE, page | (get(frame, F_PAGE) & MOVED));
    };
    /** Frame `frame` said moved or not (`MOVED`), its page kept. @param {number} frame @param {boolean} moved */
    const markMoved = (frame, moved)=>{
        put(frame, F_PAGE, pageOf(frame) | (moved ? MOVED : 0));
    };
    /** Whether state `state` is of a frame made from its source, not written: clean. @param {number} state */
    const clean = state=>(state & (SOURCE | DIRTY)) === SOURCE;
    /**
     * Whether state `state` is one room is made from first, with nothing written:
     * resident, not pinned, offered and not lost. A clean frame is not: it may be the
     * code a program runs most, so it ages as any (the clock) and only leaves with
     * nothing written.
     *
     * @param {number} state
     */
    const takeableNow = state=>(state < PIN
        && (state & (KIND | OFFERED | LOST)) === (RESIDENT | OFFERED) ? 1 : 0);
    /**
     * The state a frame's contents let go of leaves (`ZERO`), from `state`: its source
     * kept, its own writes gone with them, lost where it was offered and can not be
     * made again.
     *
     * @param {number} state
     */
    const zeroOf = state=>(state & ~(KIND | DIRTY)) | ZERO
        | ((state & OFFERED) !== 0 && !clean(state) ? LOST : 0);
    /** A state word without its flags: its kind and its pins. @param {number} frame */
    const flagless = frame=>stateOf(frame) & ~FLAGS;
    /** @param {(typeof COUNTERS)[number]} name @param {number} [by] */
    const count1 = (name, by = 1)=>{
        Atomics.add(words, C(name), by);
    };
    /** @param {number} kind */
    const inState = kind=>Atomics.load(words, K_AT + kind);
    /**
     * A frame's state changed, under the lock: the counts of states and pins follow,
     * and whoever waits on it looks again. The one place a state word is written.
     *
     * @param {number} frame @param {number} state
     */
    const setState = (frame, state)=>{
        const index = fw(frame, F_STATE);
        if (index < 0)
        {
            throw new Error(`frames: frame ${frame} written with no state page`);
        }
        const was = Atomics.exchange(all, index, state);
        Atomics.sub(words, K_AT + (was & KIND), 1);
        Atomics.add(words, K_AT + (state & KIND), 1);
        if ((state ^ was) >= PIN)
        {
            Atomics.add(words, H_PINS, (state >>> PIN_SHIFT) - (was >>> PIN_SHIFT));
            Atomics.add(words, H_PINNED, (state >= PIN ? 1 : 0) - (was >= PIN ? 1 : 0));
        }
        if (((state ^ was) & OFFERED) !== 0)
        {
            Atomics.add(words, H_OFFERED, (state & OFFERED) !== 0 ? 1 : -1);
        }
        const takeable = takeableNow(state) - takeableNow(was);
        if (takeable !== 0)
        {
            Atomics.add(words, H_TAKEABLE, takeable);
        }
        wake(all, index, HEAD + H_SLEEPS);
        // Its charge given back as it is no longer backed (taken by `backFrames`).
        if ((state & KIND) === FREE && (was & KIND) !== FREE)
        {
            pages.uncommit(space, 1);
        }
    };
    /**
     * Frame `frame` of kind `kind` from now on, its pins and its offer's flags kept.
     *
     * @param {number} frame @param {number} kind
     */
    const kindTo = (frame, kind)=>{
        setState(frame, (stateOf(frame) & ~KIND) | kind);
    };
    /** Page `page` holds frame `frame` from now on, or none (-1). @param {number} page @param {number} frame */
    const own = (page, frame)=>{
        const was = Atomics.exchange(words, pw(page, P_OWNER), frame + 1);
        // A state page (negative) is the space's own and no frame's: not held.
        const held = (frame >= 0 ? 1 : 0) - (was > 0 ? 1 : 0);
        if (held !== 0)
        {
            pages.hold(space, held);
        }
    };
    /** @param {number} page */
    const physicalOf = page=>page * FRAME_BYTES - base;
    /** The memory's bytes, as far as the frames last needed them (`viewReaching`). */
    let memoryBytes = new Uint8Array(memory.buffer);
    /** The bytes as far as `end`, the view kept. @param {number} end */
    const bytesTo = end=>(memoryBytes = viewReaching(memoryBytes, memory, end));
    /** @param {number} page */
    const bytesOfPage = page=>bytesTo((page + 1) * FRAME_BYTES).subarray(page * FRAME_BYTES,
        (page + 1) * FRAME_BYTES);
    /** @param {number} frame @param {number} generation */
    const nameOf = (frame, generation)=>`${prefix}${frame}.${generation >>> 0}`;

    // Held around a few stores of one frame's words and entries: never over a wait,
    // the disk or a scan. A spin with no pause: the holder only stores words. A
    // holder fenced or gone is repaired on the way as its `gone` would (`goneOf`),
    // a live one past the bound is `LockHeld` (`lockOwned`).
    const lock = ()=>{
        check();
        lockOwned(words, H_LOCK, identity, goneOf, 'frames');
    };
    const unlock = ()=>{
        unlockOwned(words, H_LOCK, identity);
    };
    /**
     * `work(a, b, c)` under the frames' lock, let go of however it ends: the one way the
     * lock is held (`tools`' check refuses a bare `lock()` past this). A hot section
     * passes what it needs as arguments to a function made once, so a call makes no
     * closure.
     *
     * @template T @param {(a: any, b: any, c: any) => T} work @param {any} [a]
     * @param {any} [b] @param {any} [c] @returns {T}
     */
    const locked = (work, a, b, c)=>{
        lock();
        try
        {
            return work(a, b, c);
        }
        finally
        {
            unlock();
        }
    };

    /** @param {number} frame @param {number} page @param {number} bits */
    const mapTo = (frame, page, bits)=>{
        mapFrame(table, nullFrame, frame, physicalOf(page), bits);
    };
    /**
     * Frame `frame` mapped to its own page again, as it was, trimmed or not.
     *
     * @param {number} frame @param {number} trimmed  0 or FRAME_TRIMMED
     */
    const remap = (frame, trimmed)=>{
        mapTo(frame, pageOf(frame), (frameBits(table, frame) & FRAME_CLOSED) | trimmed);
    };
    /**
     * A page given back once no thread holds a delta that led to it: its ticket kept
     * in the memory, so whichever thread settles after the quiet gives it.
     *
     * @param {number} page
     */
    const giveWhenQuiet = page=>{
        // Its ticket first, its record last: a thread that ends between leaves the
        // page recorded either way (`repair`).
        Atomics.store(words, pw(page, P_GIVE), quiet.ticket());
        waiting(page);
        Atomics.add(words, H_GIVING, 1);
        own(page, -1);
    };
    // The frames `[from, from + length)` lies in, left here by `rangeOf`: no array
    // made for a pin or a view.
    let rangeFirst = 0;
    let rangeCount = 0;
    /** @param {number} from @param {number} length */
    const rangeOf = (from, length)=>{
        live();
        whole('frames', 'an address', from);
        whole('frames', 'a length', length, 1);
        if (from + length > count * FRAME_BYTES)
        {
            throw new RangeError(`frames: ${length} bytes at ${from} in a space of ${count}`
                + ' frames');
        }
        rangeFirst = Math.floor(from / FRAME_BYTES);
        rangeCount = Math.ceil((from + length) / FRAME_BYTES) - rangeFirst;
    };

    /**
     * Pages for the `wanted` frames from `first`, one run where it can be: after the
     * page of the frame before it, else any run, else page by page. As many as were
     * there and the space's ceiling lets it hold, with whether each was given before.
     *
     * @param {number} first @param {number} wanted
     * @returns {{ page: number, given: boolean }[]}
     */
    const takeFor = (first, wanted)=>{
        // No more than this space's ceiling lets it hold: the rest is room to make.
        const ceiling = Atomics.load(words, H_MOST);
        const length = ceiling === 0 ? wanted
            : Math.max(0, Math.min(wanted, ceiling - pages.heldBy(space)));
        if (length === 0)
        {
            return [];
        }
        const before = first > 0 && (stateOf(first - 1) & KIND) === RESIDENT
            ? pageOf(first - 1) : -1;
        const run = (before >= 0 ? pages.takeAt(before + 1, length) : null)
            ?? (length > 1 ? pages.takeRun(length) : null);
        if (run !== null)
        {
            return Array.from({ length }, (_, k)=>({ page: run.page + k,
                given: run.given.includes(run.page + k) }));
        }
        /** @type {{ page: number, given: boolean }[]} */
        const got = [];
        try
        {
            for (let k = 0; k < length; k++)
            {
                const one = pages.take();
                if (one === null)
                {
                    break;
                }
                got.push(one);
            }
        }
        catch (e){
            // A take that throws (a grow lock held): those taken before it go back.
            giveUnplaced(got);
            throw e;
        }
        return got;
    };
    /**
     * Each page of `got` still taken by this opening and not placed, given back: what a
     * map that throws took and handed to no frame.
     *
     * @param {{ page: number }[]} got
     */
    const giveUnplaced = got=>{
        for (let k = 0; k < got.length; k++)
        {
            if (pages.takerOf(got[k].page) === id)
            {
                pages.give(got[k].page);
            }
        }
    };

    /**
     * Frame `frame` unmapped for eviction, where it is resident and not pinned: its
     * page written out once quiet (`writeOut`), by the first thread with a page file
     * that settles after it (`settle`); or, not `write` or clean (its source makes it
     * again), its contents let go of - the page given back once quiet with nothing
     * written, the frame zero (`ZERO`). Under the lock. Whether it began.
     *
     * @param {number} frame @param {boolean} [write]
     */
    const beginEvict = (frame, write = true)=>{
        write &&= !clean(stateOf(frame));
        if (flagless(frame) !== RESIDENT || (write && pageFile === null))
        {
            return false;
        }
        mapFrame(table, nullFrame, frame, -1,
            FRAME_OUT | (frameBits(table, frame) & FRAME_CLOSED));
        if (!write)
        {
            put(frame, F_GEN, get(frame, F_GEN) + 1);
            giveWhenQuiet(pageOf(frame));
            setZero(frame);
            return true;
        }
        // The ticket after the entry is stored: who enters later sees it unmapped.
        put(frame, F_TICKET, quiet.ticket());
        kindTo(frame, EVICTING);
        waiting(pageOf(frame));
        count1('evictions');
        return true;
    };
    /**
     * Frame `frame`, its contents let go of, zero from now on (`zeroOf`). Under the
     * lock.
     *
     * @param {number} frame
     */
    const setZero = frame=>{
        setState(frame, zeroOf(stateOf(frame)));
        count1('discarded');
    };
    /**
     * `beginEvict` under a lock of its own; not `write`, a frame busy or on the disk
     * is let go of too: a write going on is stale and drops what it wrote, a read
     * going on is stale, a copy on the disk is dropped (named in `dropped`).
     *
     * @param {number} frame @param {boolean} [write] @param {string[]} [dropped]
     */
    const evictOne = (frame, write = true, dropped = [])=>locked(()=>{
        let begun = beginEvict(frame, write);
        const state = stateOf(frame);
        const kind = state & KIND;
        if (!write && !begun)
        {
            if (kind === RESIDENT)
            {
                count1('discardPinned');
            }
            else if (kind === EVICTING || kind === WRITING || kind === ON_DISK
                || kind === RESTORING)
            {
                const generation = get(frame, F_GEN);
                put(frame, F_GEN, generation + 1);
                if (kind === EVICTING)
                {
                    giveWhenQuiet(pageOf(frame));
                }
                else if (kind === ON_DISK || (kind === RESTORING && !clean(state)))
                {
                    dropped.push(nameOf(frame, generation));
                }
                // WRITING: its writer finds its generation gone, gives the page back
                // and drops what it wrote; RESTORING: its reader (or filler) finds it
                // stale.
                setZero(frame);
                begun = true;
            }
        }
        return begun;
    });

    /**
     * The page of frame `frame` written to the page file, no thread holding its old
     * delta now: the frame on the disk and its page given back; mapped again where
     * the page file refused (counted), so its bytes are never lost. Nothing where
     * another thread took it first, or a cancel came first; where a free came while
     * it was written, its page given back and its copy dropped.
     *
     * @param {number} frame
     */
    const writeOut = frame=>{
        let generation = 0;
        let page = 0;
        const started = locked(()=>{
            generation = get(frame, F_GEN);
            page = pageOf(frame);
            if (flagless(frame) !== EVICTING)
            {
                return false;
            }
            put(frame, F_TICKET, id);
            kindTo(frame, WRITING);
            return true;
        });
        if (!started)
        {
            return;
        }
        const name = nameOf(frame, generation);
        let written = false;
        try
        {
            written = /** @type {PageFile} */ (pageFile).evict(name, bytesOfPage(page));
        }
        catch {
            // Said below: the frame stays in memory.
        }
        const freed = locked(()=>{
            const stale = get(frame, F_GEN) !== generation;
            if (stale || written)
            {
                // Given first, its record after, the state last: a thread that ends
                // between any two leaves what `repair` reads right. Freed while it was
                // written: past quiet, nobody maps the page.
                pages.give(page);
                own(page, -1);
            }
            if (!stale && written)
            {
                kindTo(frame, ON_DISK);
                count1('pagesOut');
            }
            else if (!stale)
            {
                remap(frame, 0);
                kindTo(frame, RESIDENT);
                count1('evictFailed');
            }
            return stale;
        });
        if (freed)
        {
            count1('stale');
            if (written)
            {
                pageFile?.drop(name);
            }
        }
    };

    /** Set while this thread answers the demand: what it calls does not answer it again. */
    let answering = false;
    /**
     * The account's demand answered from this space, where any is and its frames
     * hold more than its share, or a taker that is no space waits: its own coldest
     * frames evicted through its clock - the normal path - and what it began taken
     * off the demand. One load where
     * none is: every slow path of every space reads it first. Never another
     * space's words; a space whose threads all sleep gives nothing.
     */
    const answerDemand = ()=>{
        if (answering || pages.demand() === 0)
        {
            return;
        }
        // A taker that is no space (a place, a reach) is given for past any share: the
        // run's own pages come before a frame's.
        const held = pages.heldBy(space);
        const over = Math.max(held - pages.share(), Math.min(held, pages.takersDemand()));
        if (over <= 0)
        {
            return;
        }
        answering = true;
        try
        {
            const begun = clock(Math.min(pages.demand(), over), 2 * ram, true);
            if (begun > 0)
            {
                pages.met(begun);
                count1('gaveForDemand', begun);
                settle();
                // A space waiting for these pages is woken, not spun; one given once
                // quiet rings it again from the settle that gives it.
                pages.ringRoom();
            }
        }
        finally
        {
            answering = false;
        }
    };
    /** The room bell's count when this space last answered `later` for want of pages. */
    let roomSeen = 0;

    // The pages `settlePage` gave in the walk under way: no closure a settle.
    let gave = 0;
    /**
     * Page `page`, waiting for quiet, settled where its quiet came: given back to
     * the account, or its frame written out; taken off the pages waiting where it
     * waits no more.
     *
     * @param {number} page
     */
    const settlePage = page=>{
        const ticket = Atomics.load(words, pw(page, P_GIVE));
        if (ticket > 0 && quiet.passed(ticket))
        {
            locked(giveQuiet, page, ticket);
        }
        const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
        if (pageFile !== null && frame >= 0 && flagless(frame) === EVICTING
            && quiet.passed(get(frame, F_TICKET)))
        {
            writeOut(frame);
        }
        // Taken off first, looked at after: a page given back again or put out
        // meanwhile stored its wait before its mark, so the look sees it, or its
        // mark comes after this one went - and it is marked again here.
        if (!waitsForQuiet(page))
        {
            waitsNoMore(page);
            if (waitsForQuiet(page))
            {
                waiting(page);
            }
        }
    };
    /**
     * Page `page`, whose give waited for `ticket`, given back: the giver named in the
     * word while it gives, so one that ends between is finished by `gone`, never lost.
     * Under the lock; made once, so a settle makes no closure a page.
     *
     * @param {number} page @param {number} ticket
     */
    const giveQuiet = (page, ticket)=>{
        if (Atomics.compareExchange(words, pw(page, P_GIVE), ticket, -id) === ticket)
        {
            pages.give(page);
            Atomics.store(words, pw(page, P_GIVE), 0);
            Atomics.sub(words, H_GIVING, 1);
            gave++;
        }
    };
    /** Whether page `page` waits for quiet: given back, or its frame put out. @param {number} page */
    const waitsForQuiet = page=>{
        const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
        return Atomics.load(words, pw(page, P_GIVE)) !== 0
            || (frame >= 0 && flagless(frame) === EVICTING);
    };
    /**
     * Does the work that waited for quiet and may be done now, whichever thread asked
     * for it: pages given back, and - where this thread has a page file - frames
     * written out. Walks the RAM's pages, and only where such work waits. How much of
     * it still waits, of every thread's.
     */
    const settle = ()=>{
        answerDemand();
        // The pages waiting for quiet walked, not the RAM's: an unmap of one frame
        // settles in what it gave.
        if (Atomics.load(words, H_GIVING) > 0 || (pageFile !== null && inState(EVICTING) > 0))
        {
            gave = 0;
            eachWaiting(settlePage);
            // A space that waits for pages another gives is woken, not spun.
            if (gave > 0 && pages.demand() > 0)
            {
                pages.ringRoom();
            }
        }
        const left = Atomics.load(words, H_GIVING) + inState(EVICTING);
        // An end under way, its gives done: finished here, whichever opening settles.
        if (left === 0 && Atomics.load(words, H_ENDING) === 1)
        {
            endNow();
        }
        return left;
    };

    /**
     * The space's end, its frames let go of and their gives done: its want and its
     * count off the account, the state pages back, then the end said done; this
     * opening closed. Each step is done again by whoever runs it next - the want
     * taken by an exchange, the account's word set free, each state page taken again
     * before its record is cleared - so an opening stopped inside leaves the end to
     * the next settle or close. The pages under the head and the table are the
     * host's, which took and placed them: it gives them back once the space ended, as
     * nothing here could record a give of the pages its own record lies in.
     */
    const endNow = ()=>{
        pages.met(Atomics.exchange(words, H_WANT, 0));
        pages.endSpace(space);
        // The state pages found by their page words, each taken again, its word cleared,
        // then given: one stopped before its word is cleared is placed again by the
        // repair (the frames record it) and given by the next end; after, it is the
        // account's to give back, as a page its taker never placed.
        for (let page = pages.first; page < pages.first + ram; page++)
        {
            if (Atomics.load(words, pw(page, P_OWNER)) < 0 && pages.retake(page))
            {
                Atomics.store(words, pw(page, P_OWNER), 0);
                pages.give(page);
            }
        }
        for (let chunk = 0; chunk < chunks; chunk++)
        {
            Atomics.store(words, DIR + chunk, 0);
        }
        Atomics.compareExchange(words, H_ENDING, 1, 2);
        unrepair();
        closed = true;
    };

    /**
     * The clock: from its hand, `most` pages of the RAM looked at at most, each under
     * the lock alone. A resident frame not pinned is trimmed where it is not - a
     * second chance - and, where `wanted` > 0, evicted where it still is (or at once,
     * `force`: frames used again as fast as they are trimmed), until `wanted`
     * evictions began. How many began.
     *
     * @param {number} wanted @param {number} looks @param {boolean} [force]
     */
    const clock = (wanted, looks, force = false)=>{
        clockPass = Atomics.load(words, H_PASS);
        clockEvicts = wanted > 0;
        clockForce = force;
        let begun = 0;
        let looked = 0;
        // A trim looks at all it was given; room, until it is begun.
        const enough = wanted === 0 ? Infinity : wanted;
        for (; looked < looks && begun < enough; looked++)
        {
            // The hand counts every look, so a long run passes 2^31, where its word reads
            // negative: taken as unsigned, its page stays the RAM's (at 2^32 it skips on).
            const page = pages.first + (Atomics.add(words, H_HAND, 1) >>> 0) % ram;
            const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
            // Its words found once for the look and the look again under the lock.
            const its = frame < 0 ? -1 : fw(frame, 0);
            if (its < 0 || (Atomics.load(all, its + F_STATE) & ~FLAGS) !== RESIDENT)
            {
                continue;
            }
            begun += locked(clockLook, page, frame, its);
        }
        count1('looked', looked);
        return begun;
    };
    // The clock's pass, whether it evicts and whether at once, for `clockLook`: no
    // closure a page.
    let clockPass = 0;
    let clockEvicts = false;
    let clockForce = false;
    /**
     * The clock's look at page `page`, under the lock: its frame `frame` (words at
     * `its`), resident on it still, trimmed where it is not, else evicted where the
     * clock evicts: 1 where an eviction began.
     *
     * @param {number} page @param {number} frame @param {number} its
     */
    const clockLook = (page, frame, its)=>{
        if ((Atomics.load(all, its + F_STATE) & ~FLAGS) !== RESIDENT
            || (Atomics.load(all, its + F_PAGE) & PAGE_MASK) !== page)
        {
            return 0;
        }
        if ((frameBits(table, frame) & FRAME_TRIMMED) === 0 && !clockForce)
        {
            remap(frame, FRAME_TRIMMED);
            Atomics.store(words, pw(page, P_STAMP), clockPass);
            count1('trimmed');
            return 0;
        }
        return clockEvicts && beginEvict(frame) ? 1 : 0;
    };

    /**
     * Room for `wanted` pages more: evictions begun and the work quiet allows done.
     * `ok` where the pages may be there now, `later` where room is on its way and this
     * thread can finish it (an eviction waiting for quiet, a page waiting to be given
     * back, a frame written or read by a thread at work), `failed` where none is.
     *
     * @param {number} wanted @returns {FrameAnswer}
     */
    const makeRoom = wanted=>{
        // Evictions begun before, quiet now, are room already: none more for it.
        settle();
        // Room is the account's pages free, as far as this space's ceiling.
        const roomNow = ()=>{
            const ceiling = Atomics.load(words, H_MOST);
            return ceiling === 0 ? pages.free()
                : Math.min(pages.free(), ceiling - pages.heldBy(space));
        };
        let free = roomNow();
        let begun = 0;
        // The frames offered first, their contents let go of with nothing written: as
        // many as can be taken looked for, and no further.
        let takeable = Atomics.load(words, H_TAKEABLE);
        if (free < wanted && takeable > 0)
        {
            let looked = 0;
            for (let page = pages.first; page < pages.first + ram && begun < wanted - free
                && takeable > 0; page++, looked++)
            {
                const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
                if (frame >= 0 && takeableNow(stateOf(frame)) === 1)
                {
                    takeable--;
                    begun += evictOne(frame, false) ? 1 : 0;
                }
            }
            count1('looked', looked);
            settle();
            free = roomNow();
        }
        if (free < wanted)
        {
            // Twice round the RAM at most, the first lap trimming what the second evicts;
            // a third takes any frame not pinned, where all were used again meanwhile.
            const laps = clock(wanted - free, 2 * ram);
            begun += laps < wanted - free ? laps + clock(wanted - free - laps, ram, true) : laps;
            settle();
            free = roomNow();
        }
        if (free >= wanted)
        {
            // What this space wanted of others, found: off the demand.
            const want = Atomics.exchange(words, H_WANT, 0);
            if (want > 0)
            {
                pages.met(want);
            }
            return 'ok';
        }
        // Room made here and taken meanwhile by another thread is room to ask for
        // again; a page given is counted given before its eviction leaves the
        // frame's state.
        if (begun > 0 || Atomics.load(words, H_GIVING) > 0
            || (pageFile !== null && inState(EVICTING) > 0)
            || inState(WRITING) > 0 || inState(RESTORING) > 0)
        {
            count1('later');
            return 'later';
        }
        // Its own ceiling is what stops it: no other space gives for a cap its host
        // chose, so it fails as its own.
        const ceiling = Atomics.load(words, H_MOST);
        if (ceiling !== 0 && ceiling - pages.heldBy(space) < wanted)
        {
            count1('ceilingRefused');
            return 'failed';
        }
        // None of its own to evict, and pages held by another space's frames: what
        // the account lacks added to its demand, met at that space's next call. The
        // bell's count is read before the want is said, so a ring that answers the
        // want before `waitRoom` is not lost to it.
        if (pages.heldByOthers(space) > 0)
        {
            roomSeen = pages.roomSeen();
            const need = wanted - Math.max(0, pages.free()) - pages.demand();
            if (need > 0)
            {
                pages.want(need);
                Atomics.add(words, H_WANT, need);
                count1('wantedOfOthers', need);
            }
            count1('later');
            return 'later';
        }
        count1('refused');
        return 'failed';
    };

    /**
     * Waits for frame `frame` to leave a state another thread holds it in (written
     * out, read back): `ok` once it did, `later` on a thread that may not block,
     * `failed` where it did not in time (counted).
     *
     * @param {number} frame @param {number} state @returns {FrameAnswer}
     */
    const waitBusy = (frame, state)=>{
        if (!mayBlock())
        {
            count1('later');
            return 'later';
        }
        if (waitFor(all, fw(frame, F_STATE), state, HEAD + H_SLEEPS, deadlineOf(BUSY_WAIT_MS))
            === 'timed-out')
        {
            count1('waitTimedOut');
            return 'failed';
        }
        return 'ok';
    };

    /**
     * This opening's sources by range of frames (`source`), the latest last: a
     * function does not cross threads, so each opening keeps those its host gave it.
     *
     * @type {{ first: number, end: number, source: FrameSource }[]}
     */
    let sources = [];
    /** This opening's latest record of a source of frame `frame`, or null. @param {number} frame */
    const sourcedAt = frame=>{
        for (let k = sources.length - 1; k >= 0; k--)
        {
            if (frame >= sources[k].first && frame < sources[k].end)
            {
                return sources[k];
            }
        }
        return null;
    };
    /**
     * This opening's sources wholly in frames `[first, end)` forgotten: what is backed
     * there again is backed anew.
     *
     * @param {number} first @param {number} end
     */
    const forget = (first, end)=>{
        sources = sources.filter(one=>one.first < first || one.end > end);
    };
    /**
     * The first frame of `[frame, end)` made from a source, clean and not its program's
     * own yet - one `own` changes - or `end`: a load a frame, a chunk with no state page
     * (no frame of it in use) passed whole.
     *
     * @param {number} frame @param {number} end
     */
    const toOwn = (frame, end)=>{
        for (; frame < end; frame++)
        {
            const index = fw(frame, F_STATE);
            if (index < 0)
            {
                frame = ((frame >>> CHUNK_SHIFT) + 1) * CHUNK_FRAMES - 1;
                continue;
            }
            const state = Atomics.load(all, index);
            if (clean(state) && (state & OWN) === 0)
            {
                return frame;
            }
        }
        return end;
    };
    /**
     * Whether state `state` is of a frame with no page whose contents are kept
     * elsewhere, so `restore` reads them: on the disk, or clean and made by its
     * source.
     *
     * @param {number} state
     */
    const elsewhere = state=>(state & KIND) === ON_DISK
        || ((state & KIND) === ZERO && clean(state));
    /** Frame `frame`, not read, back where its contents are kept. Under the lock. @param {number} frame */
    const unread = frame=>{
        kindTo(frame, clean(stateOf(frame)) ? ZERO : ON_DISK);
    };

    /**
     * Frames read back and mapped, those of the `length` from `first` whose contents
     * are kept elsewhere (`elsewhere`): read from the page file, or filled by this
     * opening's source - the one way a frame's page comes from outside the memory.
     * Pages taken as one run where they can be.
     *
     * @param {number} first @param {number} length @returns {FrameAnswer}
     */
    const restore = (first, length)=>{
        /** A frame on the disk met here with no page file to read it. */
        let refused = false;
        /** The generation of each frame taken to read back, `NOT_READ` for one not read. */
        const generations = locked(()=>Array.from({ length }, (_, k)=>{
            const state = stateOf(first + k);
            if (!elsewhere(state))
            {
                return NOT_READ;
            }
            if (!clean(state) && pageFile === null)
            {
                refused = true;
                return NOT_READ;
            }
            // Its reader named before it is busy: an opening gone is found by it.
            put(first + k, F_TICKET, id);
            kindTo(first + k, RESTORING);
            return get(first + k, F_GEN);
        }));
        /** @type {FrameAnswer} */
        let answer = 'ok';
        if (refused)
        {
            count1('restoreFailed');
            answer = 'failed';
        }
        const wanted = generations.filter(one=>one !== NOT_READ).length;
        if (wanted === 0)
        {
            return answer;
        }
        const got = takeFor(first, wanted);
        if (got.length < wanted)
        {
            for (let i = 0; i < got.length; i++)
            {
                pages.give(got[i].page);
            }
            // Back where they were, and room made for them.
            locked(()=>generations.forEach((generation, k)=>{
                if (generation !== NOT_READ && get(first + k, F_GEN) === generation)
                {
                    unread(first + k);
                }
            }));
            const room = makeRoom(wanted);
            return room === 'ok' ? restore(first, length) : room;
        }
        // Each page its frame's while it is read, the reader named: an opening gone
        // mid-read is found by its pages (`gone`).
        locked(()=>{
            for (let k = 0, next = 0; k < length; k++)
            {
                if (generations[k] !== NOT_READ && get(first + k, F_GEN) === generations[k])
                {
                    setPage(first + k, got[next].page);
                    put(first + k, F_TICKET, id);
                    own(got[next].page, first + k);
                    pages.placed(got[next].page);
                }
                next += generations[k] === NOT_READ ? 0 : 1;
            }
        });
        for (let k = 0, next = 0; k < length; k++)
        {
            if (generations[k] === NOT_READ)
            {
                continue;
            }
            const frame = first + k;
            const page = got[next++].page;
            // Its flags do not change while it is read: a frame stale meanwhile is read
            // for nothing, whichever way.
            const filling = clean(stateOf(frame));
            const name = filling ? '' : nameOf(frame, generations[k]);
            /** @type {boolean | 'later'} */
            let read = false;
            let dirty = false;
            try
            {
                if (filling)
                {
                    // Asked before the fill: a `writable` that throws leaves the frame
                    // unfilled, never a frame the program may write taken as clean.
                    const source = sourcedAt(frame)?.source ?? null;
                    dirty = source !== null && source.writable(frame);
                    read = source === null ? false : source.fill(frame, bytesOfPage(page));
                }
                else
                {
                    read = /** @type {PageFile} */ (pageFile).restore(name, bytesOfPage(page));
                }
            }
            catch {
                // Said below.
            }
            const stale = locked(()=>{
                // Freed meanwhile (its copy maybe dropped before it was read): nothing
                // failed, the frame is just not this read's any more.
                const gone = get(frame, F_GEN) !== generations[k]
                    || flagless(frame) !== RESTORING;
                if (!gone && read === true)
                {
                    mapTo(frame, page, frameBits(table, frame) & FRAME_CLOSED);
                    // A frame its program may write is its own from its first fill:
                    // dirty, as is one made its own while it was filled.
                    const state = stateOf(frame);
                    dirty ||= (state & OWN) !== 0;
                    setState(frame, (state & ~KIND) | RESIDENT | (dirty ? DIRTY : 0));
                    // A generation of its own: the next eviction's copy is not the one
                    // this thread drops below, after the lock is let go.
                    put(frame, F_GEN, generations[k] + 1);
                    count1(filling ? 'filled' : 'pagesIn');
                }
                else
                {
                    // Never mapped: nobody holds it. Given first, its record after.
                    pages.give(page);
                    if (Atomics.load(words, pw(page, P_OWNER)) === frame + 1)
                    {
                        own(page, -1);
                    }
                }
                if (!gone && read !== true)
                {
                    unread(frame);
                    // Its source's bytes on their way: not filled, nothing lost.
                    if (read === 'later' && filling)
                    {
                        count1('fillLater');
                        answer = answer === 'failed' ? answer : 'later';
                    }
                    else
                    {
                        count1(filling ? 'fillFailed' : 'restoreFailed');
                        answer = 'failed';
                    }
                }
                return gone;
            });
            if (!stale && read === true && !filling)
            {
                // The copy on the disk is of no use now: the frame is in memory.
                /** @type {PageFile} */ (pageFile).drop(name);
            }
            count1('stale', stale ? 1 : 0);
        }
        return answer;
    };

    /**
     * A fault's frame `frame`, resident or being put out, under the lock: an eviction
     * under way cancelled, a trim touched; `real` where its owner closed it, else `ok`
     * (changed meanwhile by another thread: access again). Made once: a touch makes
     * no closure.
     *
     * @param {number} frame @returns {FrameAnswer}
     */
    const touch = frame=>{
        const now = stateOf(frame) & KIND;
        const entry = frameBits(table, frame);
        if (now === EVICTING)
        {
            remap(frame, 0);
            put(frame, F_GEN, get(frame, F_GEN) + 1);
            kindTo(frame, RESIDENT);
            count1('cancelled');
        }
        else if (now === RESIDENT && (entry & FRAME_TRIMMED) !== 0)
        {
            remap(frame, 0);
            count1('touched');
        }
        else if (now === RESIDENT && (entry & FRAME_CHECK) !== 0)
        {
            count1('realFaults');
            return 'real';
        }
        return 'ok';
    };
    /**
     * One pin of each frame of `[first, end)` let go of, under the lock, where every
     * one holds one: whether they did. Made once: a release makes no closure.
     *
     * @param {number} first @param {number} end
     */
    const unpin = (first, end)=>{
        for (let frame = first; frame < end; frame++)
        {
            if (stateOf(frame) < PIN)
            {
                return false;
            }
        }
        for (let frame = first; frame < end; frame++)
        {
            setState(frame, stateOf(frame) - PIN);
        }
        return true;
    };
    // The hop `hopOf` found: the epoch of its entry. No closure a look.
    let hopEpoch = 0;
    /**
     * Where the first detach after epoch `epoch` moved frame `frame`'s pins: the frame
     * of its nearest entry since, its epoch left in `hopEpoch`; -1 where none did.
     *
     * @param {number} frame @param {number} epoch
     */
    const hopOf = (frame, epoch)=>{
        let to = -1;
        let nearest = 0;
        const start = slotOfFrame(frame);
        for (let k = 0; k < DETACHED_SLOTS; k++)
        {
            const entry = DETACHED_AT + 3 * ((start + k) & (DETACHED_SLOTS - 1));
            const was = Atomics.load(words, entry);
            if (was === 0)
            {
                break;
            }
            if (was !== frame + 1)
            {
                continue;
            }
            const moved = Atomics.load(words, entry + 1);
            const since = (moved - epoch) | 0;
            const there = Atomics.load(words, entry + 2);
            if (since > 0 && (nearest === 0 || since < nearest)
                && Atomics.load(words, entry) === frame + 1)
            {
                nearest = since;
                to = there;
                hopEpoch = moved;
            }
        }
        return to;
    };
    /** The hops the last `movedTo` made, each its frame and the frame it went to. */
    const hops = new Int32Array(2 * DETACHED_MOST);
    let hopCount = 0;
    /**
     * Where the pins frame `frame` held at epoch `epoch` are now (`detach`): followed
     * from detach to detach - the frame the first since moved them to, then the frame
     * a detach after that one moved that frame's to, and on - else its own; the hops in
     * `hops`. At most as many hops as entries in use, so a table written meanwhile
     * never holds a look for ever. Read with no lock: the entries asked for are held
     * by those pins, so they do not go meanwhile; an entry written again meanwhile is
     * found so by its frame word read again.
     *
     * @param {number} frame @param {number} epoch
     */
    const movedTo = (frame, epoch)=>{
        hopCount = 0;
        if (Atomics.load(words, EPOCH_AT) === epoch)
        {
            return frame;
        }
        let now = frame;
        let since = epoch;
        for (let left = Math.min(Atomics.load(words, DETACHED_IN_USE), DETACHED_MOST); left > 0;
            left--)
        {
            const to = hopOf(now, since);
            if (to < 0)
            {
                break;
            }
            hops[2 * hopCount] = now;
            hops[2 * hopCount + 1] = to;
            hopCount++;
            now = to;
            since = hopEpoch;
        }
        return now;
    };
    /**
     * One pin of each frame of `[first, end)` taken at epoch `epoch` let go of, under
     * the lock: of the frame a detach moved it to where one did (`movedTo`), all or
     * none. A frame moved to whose last pin goes is unmapped, its page given back once
     * quiet and its charge with it, the entries of the hops to it freed: every pin
     * they led to was in it. A frame a hop passed stays as its own detach left it.
     * Whether they were; how many such frames went is left in `movedFreed`.
     *
     * @param {number} first @param {number} end @param {number} epoch
     */
    const unpinSince = (first, end, epoch)=>{
        for (let frame = first; frame < end; frame++)
        {
            if (stateOf(movedTo(frame, epoch)) < PIN)
            {
                return false;
            }
        }
        for (let frame = first; frame < end; frame++)
        {
            const to = movedTo(frame, epoch);
            const state = stateOf(to) - PIN;
            setState(to, state);
            if (to !== frame && state < PIN)
            {
                // The frame unmapped first, its entries freed last, the last hop's
                // first: a thread that ends between leaves entries that lead to a
                // frame with no pins, which `repair` frees.
                put(to, F_GEN, get(to, F_GEN) + 1);
                mapFrame(table, nullFrame, to, -1);
                giveWhenQuiet(pageOf(to));
                setState(to, FREE);
                for (let k = hopCount - 1; k >= 0; k--)
                {
                    freeEntryOf(hops[2 * k], hops[2 * k + 1]);
                }
                movedFreed++;
            }
        }
        return true;
    };
    let movedFreed = 0;
    /**
     * Every pin on the space's frames let go of, under the lock: how many. A pinned
     * frame always holds a page (a pin reads its frame back, a detach moves the page
     * with the pins), so the RAM's pages are walked, not the space's frames, and the
     * walk ends once it met as many pinned frames as are counted. A frame a detach
     * moved pins to lets go of its page as at its last release (`unpinSince`); with
     * every pin gone, every entry of the table goes.
     */
    const unpinAll = ()=>{
        let left = Atomics.load(words, H_PINNED);
        let pins = 0;
        let page = pages.first;
        for (; page < pages.first + ram && left > 0; page++)
        {
            const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
            const state = frame >= 0 ? stateOf(frame) : 0;
            if (state >= PIN)
            {
                left--;
                pins += state >>> PIN_SHIFT;
                setState(frame, state & (PIN - 1));
            }
        }
        count1('looked', page - pages.first);
        for (let entry = DETACHED_AT; entry < DETACHED_AT + 3 * DETACHED_SLOTS
            && Atomics.load(words, DETACHED_IN_USE) > 0; entry += 3)
        {
            const frame = Atomics.load(words, entry) - 1;
            if (frame < 0)
            {
                continue;
            }
            // A frame moved to that a detach since moved on holds no page of its own.
            const to = Atomics.load(words, entry + 2);
            if ((stateOf(to) & KIND) === RESIDENT && owns(pageOf(to), to))
            {
                put(to, F_GEN, get(to, F_GEN) + 1);
                mapFrame(table, nullFrame, to, -1);
                giveWhenQuiet(pageOf(to));
                setState(to, FREE);
                movedFreed++;
            }
            freeEntryOf(frame, to);
        }
        return pins;
    };
    /** The table's slots all never used again: no entry is in use. */
    const emptyTable = ()=>{
        for (let slot = 0; slot < DETACHED_SLOTS; slot++)
        {
            Atomics.store(words, DETACHED_AT + 3 * slot, 0);
        }
    };
    /**
     * The entry of frame `frame` moved to frame `to`, freed; the table emptied where it
     * was the last in use.
     *
     * @param {number} frame @param {number} to
     */
    const freeEntryOf = (frame, to)=>{
        const start = slotOfFrame(frame);
        for (let k = 0; k < DETACHED_SLOTS; k++)
        {
            const entry = DETACHED_AT + 3 * ((start + k) & (DETACHED_SLOTS - 1));
            const was = Atomics.load(words, entry);
            if (was === 0)
            {
                return;
            }
            if (was === frame + 1 && Atomics.load(words, entry + 2) === to)
            {
                Atomics.store(words, entry, FREED);
                markMoved(frame, entriesOf(frame) > 0);
                if (Atomics.sub(words, DETACHED_IN_USE, 1) === 1)
                {
                    emptyTable();
                }
                return;
            }
        }
    };
    /** How many entries of frame `frame` are in the table. @param {number} frame */
    const entriesOf = frame=>{
        let found = 0;
        const start = slotOfFrame(frame);
        for (let k = 0; k < DETACHED_SLOTS; k++)
        {
            const was = Atomics.load(words, DETACHED_AT + 3 * ((start + k) & (DETACHED_SLOTS - 1)));
            if (was === 0)
            {
                break;
            }
            found += was === frame + 1 ? 1 : 0;
        }
        return found;
    };
    /**
     * `detach`'s work under the lock: the pinned frames of `[first, first + frames)`
     * moved to `[to, to + frames)`, each one's page and pins to its own frame there,
     * itself left mapped and zero; all or none.
     *
     * @param {number} first @param {number} frames @param {number} to
     * @returns {FrameAnswer}
     */
    const detachRange = (first, frames, to)=>{
        let pinned = 0;
        for (let k = 0; k < frames; k++)
        {
            if (stateOf(first + k) < PIN)
            {
                continue;
            }
            if ((stateOf(to + k) & KIND) !== FREE)
            {
                return 'failed';
            }
            pinned++;
        }
        if (pinned === 0)
        {
            return 'ok';
        }
        if (Atomics.load(words, DETACHED_IN_USE) + pinned > DETACHED_MOST
            || !pages.commit(space, pinned))
        {
            return 'failed';
        }
        // The epoch first: a reader of an earlier one that finds it unchanged after
        // reading a frame's page read it before anything here moved.
        const epoch = (Atomics.load(words, EPOCH_AT) + 1) | 0;
        Atomics.store(words, EPOCH_AT, epoch);
        for (let k = 0; k < frames; k++)
        {
            const frame = first + k;
            const state = stateOf(frame);
            if (state < PIN)
            {
                continue;
            }
            const there = to + k;
            const page = pageOf(frame);
            // The frame moved to made whole first, then its entry, then the frame left;
            // the page's record last but one: a thread that ends between any two
            // leaves what `repair` reads right (`repairDetached`).
            setPage(there, page);
            put(there, F_GEN, get(there, F_GEN) + 1);
            setState(there, RESIDENT | (state & -PIN));
            mapTo(there, page, 0);
            let entry = DETACHED_AT + 3 * slotOfFrame(frame);
            while (Atomics.load(words, entry) > 0)
            {
                entry = entry + 3 < DETACHED_AT + 3 * DETACHED_SLOTS ? entry + 3 : DETACHED_AT;
            }
            Atomics.store(words, entry + 1, epoch);
            Atomics.store(words, entry + 2, there);
            Atomics.store(words, entry, frame + 1);
            Atomics.add(words, DETACHED_IN_USE, 1);
            // Marked before it is given another page, which keeps the mark.
            markMoved(frame, true);
            mapFrame(table, nullFrame, frame, -1, FRAME_OUT | (frameBits(table, frame)
                & FRAME_CLOSED));
            put(frame, F_GEN, get(frame, F_GEN) + 1);
            own(page, there);
            setState(frame, zeroOf(state & (PIN - 1)));
        }
        count1('detached', pinned);
        return 'ok';
    };
    // What `pinLook` is told and tells beside its answer: no closure a pin.
    let pinLater = false;
    let pinBlockedState = 0;
    /**
     * A pin's look at frames `[from, first + length)` under the lock, an eviction under
     * way cancelled: the first frame not resident (its state in `pinBlockedState`);
     * else, all resident, `PIN_LATER` where a frame before was answered `later`
     * (`pinLater`), `PIN_REFUSED` where a frame of `[first, first + length)` holds
     * `MOST_PINS`, or `PIN_DONE` with every one pinned.
     *
     * @param {number} from @param {number} first @param {number} length
     */
    const pinLook = (from, first, length)=>{
        for (let frame = from; frame < first + length; frame++)
        {
            const state = stateOf(frame);
            if ((state & KIND) === EVICTING)
            {
                // Its page is still its own: mapped again, the eviction stale.
                remap(frame, 0);
                put(frame, F_GEN, get(frame, F_GEN) + 1);
                kindTo(frame, RESIDENT);
                count1('cancelled');
            }
            else if ((state & KIND) !== RESIDENT)
            {
                pinBlockedState = state;
                return frame;
            }
        }
        if (pinLater)
        {
            return PIN_LATER;
        }
        // A frame pinned as often as its word holds: none pinned, said.
        for (let frame = first; frame < first + length; frame++)
        {
            if (stateOf(frame) >>> PIN_SHIFT >= MOST_PINS)
            {
                return PIN_REFUSED;
            }
        }
        for (let frame = first; frame < first + length; frame++)
        {
            if ((frameBits(table, frame) & FRAME_TRIMMED) !== 0)
            {
                remap(frame, 0);
            }
            setState(frame, stateOf(frame) + PIN);
        }
        return PIN_DONE;
    };
    /**
     * Pins the frames of `[first, first + length)`, each read back first where it is
     * on the disk: `ok` with every one pinned and resident, else none pinned. A
     * frame answered `later` is passed and the rest looked at, so a range answers
     * `later` only where no frame of it failed. A resident range makes nothing.
     *
     * @param {number} first @param {number} length @returns {FrameAnswer}
     */
    const pinFrames = (first, length)=>{
        /** Where the look goes on from: the frames before it are resident, or `later`. */
        let from = first;
        let later = false;
        for (;;)
        {
            pinLater = later;
            const blocked = locked(pinLook, from, first, length);
            if (blocked === PIN_LATER)
            {
                return 'later';
            }
            if (blocked === PIN_REFUSED)
            {
                count1('pinsRefused');
                return 'failed';
            }
            if (blocked === PIN_DONE)
            {
                count1('pins', length);
                return 'ok';
            }
            const blockedState = pinBlockedState;
            const kind = blockedState & KIND;
            if (kind === FREE)
            {
                count1('realFaults');
                return 'real';
            }
            /** @type {FrameAnswer} */
            let got;
            /** Past the frames this step was about. */
            let end = blocked + 1;
            if (elsewhere(blockedState))
            {
                // The run of frames kept elsewhere from it read back together.
                while (end < first + length && elsewhere(stateOf(end)))
                {
                    end++;
                }
                got = restore(blocked, end - blocked);
            }
            else if (kind === ZERO)
            {
                got = frames.map(blocked * FRAME_BYTES, FRAME_BYTES);
            }
            else
            {
                got = waitBusy(blocked, blockedState);
            }
            if (got === 'later')
            {
                later = true;
                from = end;
            }
            else if (got !== 'ok')
            {
                return got;
            }
        }
    };

    /**
     * Views handed out here in debug mode, by range: one set of revokers a view, in
     * the order they were handed out; a release of the range revokes the oldest set.
     *
     * @type {Map<string, (() => void)[][]>}
     */
    const revokers = new Map();
    /**
     * `pieces` as debug views, revoked at a release of their range.
     *
     * @param {number} from @param {number} length @param {Uint8Array[]} pieces
     */
    const revocable = (from, length, pieces)=>{
        /** @type {(() => void)[]} */
        const revoke = [];
        const shown = pieces.map(piece=>{
            const { proxy, revoke: one } = Proxy.revocable(piece, {
                get: (target, key)=>{
                    const value = Reflect.get(target, key, target);
                    return typeof value === 'function' ? value.bind(target) : value;
                },
                set: (target, key, value)=>Reflect.set(target, key, value, target),
            });
            revoke.push(one);
            return proxy;
        });
        const key = `${from}:${length}`;
        revokers.set(key, [...revokers.get(key) ?? [], revoke]);
        return shown;
    };
    /** The oldest debug views of a range revoked. @param {number} from @param {number} length */
    const revokeOldest = (from, length)=>{
        const key = `${from}:${length}`;
        const sets = revokers.get(key);
        if (sets === undefined)
        {
            return;
        }
        for (const one of /** @type {(() => void)[]} */ (sets.shift()))
        {
            one();
        }
        if (sets.length === 0)
        {
            revokers.delete(key);
        }
    };

    /**
     * The frame virtual `address` lies in: a shift below 4 GiB, as a quotient may be
     * a double made on the heap, a division past it (an address is a number).
     *
     * @param {number} address
     */
    const frameOf = address=>(address < 2 ** 32 ? address >>> 16
        : Math.floor(address / FRAME_BYTES));
    /**
     * Where the run of pages from virtual `address` ends, `end` at most: the frames
     * after its own whose pages follow one another. With `held`, for a holder of
     * pins that may have moved (`detach`): each page word read once, and the run
     * ends at a frame marked `MOVED` - one alone where the first is.
     *
     * @param {number} address @param {number} end @param {boolean} [held]
     */
    const runEnd = (address, end, held = false)=>{
        let reach = (frameOf(address) + 1) * FRAME_BYTES;
        let before = get(frameOf(address), F_PAGE);
        const stop = held ? MOVED : 0;
        while (reach < end && (before & stop) === 0)
        {
            const word = get(frameOf(reach), F_PAGE);
            if ((word & stop) !== 0 || (word & PAGE_MASK) !== (before & PAGE_MASK) + 1)
            {
                break;
            }
            before = word;
            reach += FRAME_BYTES;
        }
        return Math.min(reach, end);
    };

    /**
     * The threads that hold back the oldest work waiting for quiet (`Quiet.holders`):
     * none where nothing waits. A wait that never ends names its thread here. Walks
     * the pages waiting for quiet.
     */
    const heldBy = ()=>{
        let oldest = 0;
        if (Atomics.load(words, H_GIVING) > 0 || inState(EVICTING) > 0)
        {
            eachWaiting(page=>{
                const giving = Atomics.load(words, pw(page, P_GIVE));
                const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
                const evicting = frame >= 0 && flagless(frame) === EVICTING
                    ? get(frame, F_TICKET) : 0;
                // The two tickets a page may wait on, each looked at in turn.
                for (let n = 0, ticket = giving; n < 2; n++, ticket = evicting)
                {
                    oldest = ticket === 0 ? oldest : oldest === 0 ? ticket
                        : quiet.older(oldest, ticket);
                }
            });
        }
        return oldest === 0 ? [] : quiet.holders(oldest);
    };

    /**
     * Whether page `page` is recorded as frame `frame`'s.
     *
     * @param {number} page @param {number} frame
     */
    const owns = (page, frame)=>page >= pages.first && page < pages.first + ram
        && Atomics.load(words, pw(page, P_OWNER)) === frame + 1;
    /**
     * Whether page `page`, recorded somewhere, is taken and no other opening's but
     * `dead`'s since: still where it was recorded.
     *
     * @param {number} page @param {number} dead
     */
    const stillOurs = (page, dead)=>{
        const taker = pages.takerOf(page);
        return pages.taken(page) && (taker === 0 || taker === dead);
    };
    /** The frames backed, as the last repair counted them from the words. */
    /**
     * Every frame and page made whole again after opening `dead` died, between any
     * two of its stores: the frames' words and the pages' records are the truth, the
     * table and every count are made again from them. A page is a frame's, on its
     * way back (`P_GIVE`), or the account's, never none and never two: giving wins
     * over a frame's record, and a give `dead` was making is finished. A frame whose
     * page went (an unmap or an eviction cut short) is finished; one whose page is
     * still its own is mapped as its state says; a frame `dead` was writing out is
     * mapped again where its page is still its own, else on the disk; one it was
     * reading back is on the disk again, its page given back once quiet. Under the
     * lock; walks the space, as rare as a thread that ends. How many frames it
     * changed.
     *
     * @param {number} dead
     */
    const repair = dead=>{
        let changed = 0;
        for (let page = pages.first; page < pages.first + ram; page++)
        {
            const giving = Atomics.load(words, pw(page, P_GIVE));
            if (giving === -dead)
            {
                if (pages.taken(page) && pages.takerOf(page) === 0)
                {
                    pages.give(page);
                }
                Atomics.store(words, pw(page, P_GIVE), 0);
            }
            else if (giving !== 0 && Atomics.load(words, pw(page, P_OWNER)) !== 0)
            {
                own(page, -1);
            }
        }
        /**
         * Frame `frame` lets go of page `page` where it records it: given back once
         * quiet, where it is still taken as the frame's and not on its way already.
         *
         * @param {number} frame @param {number} page
         */
        const letGo = (frame, page)=>{
            if (!owns(page, frame))
            {
                return;
            }
            if (stillOurs(page, dead) && Atomics.load(words, pw(page, P_GIVE)) === 0)
            {
                giveWhenQuiet(page);
                return;
            }
            own(page, -1);
        };
        // Only the chunks with a state page: every frame of another is FREE, never
        // mapped.
        const kept = (/** @type {number} */ chunk)=>{
            const page = Atomics.load(words, DIR + chunk);
            return page !== 0 && owns(page, -(chunk + 2));
        };
        /** Each frame of the chunks with a state page, in order. @param {(frame: number) => void} visit */
        const everyFrame = visit=>{
            for (let chunk = 0; chunk < chunks; chunk++)
            {
                for (let frame = chunk * CHUNK_FRAMES; kept(chunk)
                    && frame < Math.min(count, (chunk + 1) * CHUNK_FRAMES); frame++)
                {
                    visit(frame);
                }
            }
        };
        everyFrame(frame=>{
            const state = stateOf(frame);
            const kind = state & KIND;
            const page = pageOf(frame);
            const entry = frameBits(table, frame);
            // Its page still its own: recorded, taken as it was, and not on its way back.
            const itsOwn = owns(page, frame) && stillOurs(page, dead)
                && Atomics.load(words, pw(page, P_GIVE)) === 0;
            const deads = (kind === WRITING || kind === RESTORING)
                && get(frame, F_TICKET) === dead;
            let now = state;
            if (kind === RESIDENT || kind === EVICTING)
            {
                if (!itsOwn)
                {
                    // Its unmap or its discard was cut short: finished - unmapped, or
                    // still mapped with its contents gone, as its entry says.
                    letGo(frame, page);
                    now = (entry & FRAME_OUT) === 0 ? FREE : zeroOf(state);
                }
                else if (kind === RESIDENT && ((entry & FRAME_OUT) !== 0
                    || frameAt(table, frame) !== physicalOf(page)))
                {
                    // An eviction or an unmap cut short before it was one: mapped again.
                    remap(frame, 0);
                }
                else if (kind === EVICTING && (entry & FRAME_OUT) === 0)
                {
                    mapFrame(table, nullFrame, frame, -1, FRAME_OUT | (entry & FRAME_CLOSED));
                }
            }
            else if (deads && kind === WRITING)
            {
                // Its page given (written out) or still its own (not yet).
                if (itsOwn)
                {
                    remap(frame, 0);
                    now = state - WRITING + RESIDENT;
                }
                else
                {
                    letGo(frame, page);
                    now = state - WRITING + ON_DISK;
                }
            }
            else if (deads)
            {
                // Read back from the disk, or filled from its source: where it was.
                letGo(frame, page);
                now = state - RESTORING + (clean(state) ? ZERO : ON_DISK);
            }
            else if (kind === ON_DISK || kind === FREE || kind === ZERO)
            {
                letGo(frame, page);
            }
            if (now !== state)
            {
                put(frame, F_STATE, now);
                changed++;
            }
            const outBits = FRAME_OUT | (frameBits(table, frame) & FRAME_CLOSED);
            if ((now & KIND) === FREE && !isUnmapped(table, frame, nullFrame))
            {
                mapFrame(table, nullFrame, frame, -1);
            }
            else if (((now & KIND) === ON_DISK || (now & KIND) === RESTORING
                || (now & KIND) === ZERO) && (frameBits(table, frame) & FRAME_OUT) === 0)
            {
                mapFrame(table, nullFrame, frame, -1, outBits);
            }
            wake(all, fw(frame, F_STATE), HEAD + H_SLEEPS);
        });
        // A detach, or a release of what one moved, cut short: an entry whose frame
        // moved to holds no pins on its own page and was moved on by no detach since
        // is none - freed, so that an entry whose hop led to it ends at its own frame,
        // looked at again until none goes - and a frame left zero with pins (its pins
        // moved, its state not yet) holds none; the entries counted.
        for (let freed = true; freed;)
        {
            freed = false;
            for (let entry = DETACHED_AT; entry < DETACHED_AT + 3 * DETACHED_SLOTS; entry += 3)
            {
                const there = Atomics.load(words, entry + 2);
                const state = stateOf(there);
                if (Atomics.load(words, entry) > 0 && ((state & KIND) !== RESIDENT
                    || state < PIN || !owns(pageOf(there), there))
                    && hopOf(there, Atomics.load(words, entry + 1)) < 0)
                {
                    Atomics.store(words, entry, FREED);
                    freed = true;
                }
            }
        }
        let detached = 0;
        for (let entry = DETACHED_AT; entry < DETACHED_AT + 3 * DETACHED_SLOTS; entry += 3)
        {
            detached += Atomics.load(words, entry) > 0 ? 1 : 0;
        }
        Atomics.store(words, DETACHED_IN_USE, detached);
        if (detached === 0)
        {
            emptyTable();
        }
        everyFrame(frame=>{
            const state = stateOf(frame);
            if ((state & KIND) === ZERO && state >= PIN)
            {
                setState(frame, state & (PIN - 1));
            }
            // Its mark made again from the table: marked where an entry of it is.
            const moved = (get(frame, F_PAGE) & MOVED) !== 0;
            if (moved !== (detached > 0 && entriesOf(frame) > 0))
            {
                markMoved(frame, !moved);
            }
        });
        // A page recorded as a frame's that is not that frame's page, or by no frame;
        // a state page the directory does not name (its chunk's making cut short).
        for (let page = pages.first; page < pages.first + ram; page++)
        {
            const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
            if (frame >= 0 && pageOf(frame) !== page
                || frame < -1 && Atomics.load(words, DIR - frame - 2) !== page)
            {
                letGo(frame, page);
            }
        }
        // The pages this space holds made again from the words: its word on the account.
        let mine = 0;
        for (let page = pages.first; page < pages.first + ram; page++)
        {
            mine += Atomics.load(words, pw(page, P_OWNER)) > 0 ? 1 : 0;
        }
        pages.holdNow(space, mine);
        // The counts made again from the words.
        const kinds = [0, 0, 0, 0, 0, 0, 0];
        let pinned = 0;
        let pins = 0;
        let offered = 0;
        let takeable = 0;
        let walked = 0;
        everyFrame(frame=>{
            const state = stateOf(frame);
            kinds[state & KIND]++;
            pinned += state >= PIN ? 1 : 0;
            pins += state >>> PIN_SHIFT;
            offered += (state & OFFERED) !== 0 ? 1 : 0;
            takeable += takeableNow(state);
            walked++;
        });
        Atomics.store(words, H_OFFERED, offered);
        Atomics.store(words, H_TAKEABLE, takeable);
        // Its charge, every frame backed, said to the account under the frames' lock,
        // so no map or unmap moves it between the count and the store (the account's
        // lock, which the dead may hold, broken on the way).
        pages.commitNow(space, walked - kinds[FREE]);
        kinds[FREE] -= walked;
        kinds.forEach((one, kind)=>Atomics.store(words, K_AT + kind, one));
        Atomics.store(words, H_PINNED, pinned);
        Atomics.store(words, H_PINS, pins);
        // The count of the pages given back made again, and every page waiting for
        // quiet marked so (one marked meanwhile by another stays so; one marked
        // that waits no more is taken off by the next walk).
        let giving = 0;
        for (let page = pages.first; page < pages.first + ram; page++)
        {
            const given = Atomics.load(words, pw(page, P_GIVE)) !== 0;
            const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
            giving += given ? 1 : 0;
            if (given || (frame >= 0 && flagless(frame) === EVICTING))
            {
                waiting(page);
            }
        }
        Atomics.store(words, H_GIVING, giving);
        // The seams of the chunks walked, and of the frame before each.
        for (let chunk = 0; chunk < chunks; chunk++)
        {
            if (kept(chunk))
            {
                markSeams(table, chunk * CHUNK_FRAMES - 1, (chunk + 1) * CHUNK_FRAMES - 1);
            }
        }
        return changed;
    };

    /**
     * Whether frame `frame` is one `map` gives a page: backed with no page and no
     * source (`ZERO`) - the one way a frame comes to a zeroed page.
     *
     * @param {number} frame
     */
    const backable = frame=>(stateOf(frame) & ~(OFFERED | LOST)) === ZERO;
    /**
     * The frames of `[first, end)` not backed yet backed now, under the lock: the
     * commit charge taken for all of them at once (`Pages.commit`), then each
     * mapped with no page, `state` (`ZERO`, a source's `ZERO | SOURCE`), its next
     * access backing it. `failed` with nothing backed where one is mapped otherwise
     * (`refused`) or the charge would pass the commit limit (`overCommit`). A
     * frame on the disk or with no page still counts: the charge is the hot pages
     * and the page file's together, as a system with a page file keeps it.
     *
     * @param {number} first @param {number} end @param {number} state
     * @returns {FrameAnswer}
     */
    const backFrames = (first, end, state)=>{
        let charge = 0;
        for (let frame = first; frame < end; frame++)
        {
            if (stateOf(frame) !== FREE)
            {
                continue;
            }
            if (!isUnmapped(table, frame, nullFrame))
            {
                count1('refused');
                return 'failed';
            }
            charge++;
        }
        if (charge > 0 && !pages.commit(space, charge))
        {
            count1('overCommit');
            return 'failed';
        }
        for (let frame = first; frame < end; frame++)
        {
            if (stateOf(frame) === FREE)
            {
                mapFrame(table, nullFrame, frame, -1, FRAME_OUT);
                setState(frame, state);
            }
        }
        return 'ok';
    };

    /**
     * The state pages of the chunks of frames `[first, end)` there: a page taken
     * from the account, zeroed and recorded where a chunk has none - its page word,
     * then the directory (a thread that ends between leaves a page recorded that
     * the directory does not name, which `repair` gives back), then placed. A
     * chunk's page stays its own until the space ends, so this takes the lock only
     * for a chunk never used before. `ok`, or the answer room made for a page came to.
     *
     * @param {number} first @param {number} end @returns {FrameAnswer}
     */
    const stateFor = (first, end)=>{
        for (let chunk = first >>> CHUNK_SHIFT; chunk <= (end - 1) >>> CHUNK_SHIFT; chunk++)
        {
            if (chunkPage[chunk] !== 0 || seeChunk(chunk) !== 0)
            {
                continue;
            }
            let got = pages.take();
            if (got === null)
            {
                const room = makeRoom(1);
                got = room === 'ok' ? pages.take() : null;
                if (got === null)
                {
                    return room === 'ok' ? 'later' : room;
                }
            }
            const page = got.page;
            zero(bytesTo((page + 1) * PAGE_BYTES), page * PAGE_BYTES, PAGE_BYTES);
            locked(()=>{
                if (Atomics.load(words, DIR + chunk) === 0)
                {
                    Atomics.store(words, pw(page, P_OWNER), -(chunk + 1));
                    Atomics.store(words, DIR + chunk, page);
                    pages.placed(page);
                }
                else
                {
                    pages.give(page);
                }
            });
        }
        return 'ok';
    };

    /**
     * Whether frame `frame` is one a `map` gives a page: backable, or, where the map
     * backs its range still (`backing`), not backed yet.
     *
     * @param {number} frame @param {boolean} backing
     */
    const toPlace = (frame, backing)=>backable(frame) || backing && stateOf(frame) === FREE;
    /**
     * `map`'s work over frames `[first, end)`, their state pages there: run by run,
     * the pages taken first, then under one lock placed - the first run's lock
     * backing the whole range first (`backFrames`), so a map of frames not backed
     * yet takes the frames' lock once. Where the range can not be backed the pages
     * taken for it go back. Not `backing`, it only gives pages to frames backed
     * already (a fault's): one unmapped meanwhile is not backed again.
     *
     * @param {number} first @param {number} end @param {boolean} [backing]
     * @returns {FrameAnswer}
     */
    const mapRange = (first, end, backing = true)=>{
        for (let frame = first; frame < end;)
        {
            if (!toPlace(frame, backing))
            {
                frame++;
                continue;
            }
            let last = frame + 1;
            while (last < end && toPlace(last, backing))
            {
                last++;
            }
            const got = takeFor(frame, last - frame);
            /** @type {FrameAnswer} */
            let backed;
            // The pages handed to no frame go back, the frames' lock let go of, however
            // the section ends: a charge refused, or a lock of the account held.
            try
            {
                backed = locked(()=>{
                    if (backing)
                    {
                        backing = false;
                        const answer = backFrames(first, end, ZERO);
                        if (answer !== 'ok')
                        {
                            return answer;
                        }
                    }
                    for (let k = 0; k < got.length; k++)
                    {
                        const placed = frame + k;
                        const { page, given } = got[k];
                        // Another thread mapped it meanwhile: the page is not needed.
                        if (!backable(placed))
                        {
                            continue;
                        }
                        if (given)
                        {
                            zero(bytesTo((page + 1) * FRAME_BYTES), page * FRAME_BYTES,
                                FRAME_BYTES);
                        }
                        setPage(placed, page);
                        own(page, placed);
                        pages.placed(page);
                        put(placed, F_GEN, get(placed, F_GEN) + 1);
                        mapTo(placed, page, 0);
                        kindTo(placed, RESIDENT);
                        count1('mapped');
                    }
                    return 'ok';
                });
            }
            finally
            {
                giveUnplaced(got);
            }
            if (backed !== 'ok')
            {
                return backed;
            }
            if (got.length < last - frame)
            {
                const room = makeRoom(last - frame - got.length);
                if (room !== 'ok')
                {
                    return room;
                }
            }
            frame += got.length;
        }
        return 'ok';
    };

    /**
     * `gone`'s work for opening `opening`: also run by `lock` for a holder of the
     * lock fenced or gone. How many frames it recovered.
     *
     * @param {number} opening
     */
    const goneOf = opening=>{
        // Fenced first: from its next call on it changes nothing; inside one,
        // it is waited for a bounded time while it holds the lock. Died holding
        // the lock: a section of its was cut short somewhere. Died anywhere, a
        // step of its may be: the repair is the same.
        identity.identities.fence(opening);
        if (breakOwned(words, H_LOCK, opening, identity.identities))
        {
            count1('locksBroken');
        }
        const recovered = locked(()=>repair(opening));
        // Whose a pin is, nothing says: what is left pinned is the host's to let go
        // of, as it keeps the loans its threads made, and shown here.
        Atomics.store(words, C('pinsAtGone'), Atomics.load(words, H_PINS));
        // The frames' records first, then the account: a page the frames record (or
        // give back once quiet) is theirs, its taker cleared; the rest go back.
        pages.gone(opening, page=>Atomics.load(words, pw(page, P_OWNER)) !== 0
            || Atomics.load(words, pw(page, P_GIVE)) !== 0);
        count1('recovered', recovered);
        return recovered;
    };

    const frames = {
        /**
         * Backs the frames of `[from, from + length)` not backed yet with pages of
         * the memory, zeroed, a range one run where it can be (a stack read across
         * its frames' edges lies as it does in the space). `later` or `failed` where
         * the pages are not there: those mapped meanwhile stay, and a call again
         * maps the rest. A frame mapped otherwise (not by these frames) is `failed`.
         *
         * @param {number} from @param {number} length @returns {FrameAnswer}
         */
        map(from, length){
            rangeOf(from, length);
            const first = rangeFirst;
            const end = first + rangeCount;
            const made = stateFor(first, end);
            return made === 'ok' ? mapRange(first, end) : made;
        },

        /**
         * Backs the frames of `[from, from + length)` with `source` (`FrameSource`):
         * mapped from now on with no page, each filled by the source on its first
         * access, as `map` zeroes one and a frame on the disk is read back. Each
         * opening gives the range its own `source`, as a function does not cross
         * threads: where every frame of the range is not mapped, the call maps it;
         * where every one is backed by a source already (by another opening), it
         * only gives this opening its source there, which is how every opening but
         * the first is given it. `failed`, nothing changed and counted (`refused`),
         * where the range is neither; `later` or `failed` where no page could be had
         * for the range's state, as `map` answers. This opening forgets the source at
         * its own `unmap` of the range or a later `source` over it; an opening that keeps a
         * range's source after another unmapped it fills from it until its host
         * gives it the new one, so the host gives every opening the range's source
         * before any of them maps it again. A frame no source was given for on the
         * thread that touches it is a fill that failed (`fillFailed`).
         *
         * @param {number} from @param {number} length @param {FrameSource} source
         * @returns {FrameAnswer}
         */
        source(from, length, source){
            rangeOf(from, length);
            const first = rangeFirst;
            const end = first + rangeCount;
            let fresh = true;
            let backed = true;
            const made = stateFor(first, end);
            if (made !== 'ok')
            {
                return made;
            }
            // The range looked at and backed under one lock, let go of whatever throws.
            const answer = locked(()=>{
                for (let frame = first; frame < end; frame++)
                {
                    const state = stateOf(frame);
                    fresh &&= state === FREE
                        && isUnmapped(table, frame, nullFrame);
                    backed &&= (state & SOURCE) !== 0;
                }
                return fresh ? backFrames(first, end, ZERO | SOURCE) : 'ok';
            });
            if (answer !== 'ok')
            {
                return answer;
            }
            if (!fresh && !backed)
            {
                count1('refused');
                return 'failed';
            }
            count1('sourced', fresh ? end - first : 0);
            forget(first, end);
            sources.push({ first, end, source });
            return 'ok';
        },

        /**
         * The source the frame at `address` is backed by, with the range this opening
         * was given it for (`source`), in bytes: what its fills read from. Null where
         * the frame is no source's - its state says so, whatever this opening was given
         * before - or this opening was given none for it (a fill there fails). A look
         * with no lock: a frame unmapped meanwhile may be answered as it was.
         *
         * @param {number} address
         * @returns {{ source: FrameSource, from: number, length: number } | null}
         */
        sourceOf(address){
            check();
            const frame = Math.floor(whole('frames', 'an address', address, 0,
                count * FRAME_BYTES - 1) / FRAME_BYTES);
            const given = (stateOf(frame) & SOURCE) === 0 ? null : sourcedAt(frame);
            return given === null ? null : { source: given.source, from: given.first * FRAME_BYTES,
                length: (given.end - given.first) * FRAME_BYTES };
        },

        /**
         * Takes the pages from the frames of `[from, from + length)`: each unmapped at
         * once, its page given back once no thread holds its old delta, its copy on the
         * disk dropped. False, and nothing changed, where a frame of it is pinned.
         *
         * @param {number} from @param {number} length
         */
        unmap(from, length){
            rangeOf(from, length);
            const first = rangeFirst;
            const end = first + rangeCount;
            /** @type {string[]} */
            const dropped = [];
            const done = locked(()=>{
                let pinned = false;
                for (let frame = first; frame < end && !pinned; frame++)
                {
                    pinned = stateOf(frame) >= PIN;
                }
                for (let frame = pinned ? end : first; frame < end; frame++)
                {
                    const state = stateOf(frame);
                    const kind = state & KIND;
                    if (kind === FREE)
                    {
                        continue;
                    }
                    const generation = get(frame, F_GEN);
                    put(frame, F_GEN, generation + 1);
                    mapFrame(table, nullFrame, frame, -1);
                    if (kind === RESIDENT || kind === EVICTING)
                    {
                        giveWhenQuiet(pageOf(frame));
                    }
                    else if (kind === ON_DISK || (kind === RESTORING && !clean(state)))
                    {
                        dropped.push(nameOf(frame, generation));
                    }
                    // WRITING: its writer gives the page back and drops what it wrote.
                    setState(frame, FREE);
                    count1('freed');
                }
                return !pinned;
            });
            if (!done)
            {
                count1('refused');
                return false;
            }
            forget(first, end);
            // Given back now where no thread is inside a section.
            settle();
            for (const name of dropped)
            {
                if (pageFile === null)
                {
                    count1('undropped');
                }
                else
                {
                    pageFile.drop(name);
                }
            }
            return true;
        },

        /**
         * The slow path's call for frame `frame`, whose entry has FRAME_OUT or
         * FRAME_TRIMMED: `ok` where it was trimmed (now marked used, no disk) or paged
         * out (now read back and mapped), or was busy and is not now - access again;
         * `real` where it is not mapped here or only a page its owner closed holds
         * FRAME_CHECK; `later`, `failed` as `FrameAnswer` says. Blocks while it is
         * read back. A touch makes nothing.
         *
         * @param {number} frame @returns {FrameAnswer}
         */
        fault(frame){
            if (!(Number.isInteger(frame) && frame >= 0 && frame < count))
            {
                throw new RangeError(`frames: no frame ${frame}`);
            }
            live();
            // One load: another space's want of pages is answered here first.
            if (pages.demand() !== 0)
            {
                answerDemand();
            }
            const state = stateOf(frame);
            const kind = state & KIND;
            if (kind === FREE)
            {
                count1('realFaults');
                return 'real';
            }
            if (elsewhere(state))
            {
                return restore(frame, 1);
            }
            // A page for it, where it is still backed when one is had: another thread
            // may unmap it meanwhile, and a fault never maps.
            if (kind === ZERO)
            {
                return mapRange(frame, frame + 1, false);
            }
            if (kind === WRITING || kind === RESTORING)
            {
                return waitBusy(frame, state);
            }
            return locked(touch, frame);
        },

        /**
         * Pins the frames of `[from, from + length)`: each read back first where it is
         * paged out, then never trimmed or evicted until released - by any thread
         * (`release`). `ok` with all pinned, else none.
         *
         * @param {number} from @param {number} length @returns {FrameAnswer}
         */
        pin(from, length){
            rangeOf(from, length);
            return pinFrames(rangeFirst, rangeCount);
        },

        /**
         * Lets go of one pin on each frame of `[from, from + length)`, taken by any
         * thread: false, nothing changed and counted (`badReleases`), where a frame
         * of it holds none. Makes nothing, the debug views' revoking aside.
         *
         * `epoch`: the pins were taken at that epoch (`epoch()` read as they were),
         * so where a detach moved them since, they are let go of where they went, and
         * a frame moved to whose last pin goes is unmapped. Without it, pins taken
         * since the last detach.
         *
         * @param {number} from @param {number} length @param {number} [epoch]
         */
        release(from, length, epoch){
            rangeOf(from, length);
            const end = rangeFirst + rangeCount;
            movedFreed = 0;
            const released = epoch === undefined || epoch === Atomics.load(words, EPOCH_AT)
                ? locked(unpin, rangeFirst, end) : locked(unpinSince, rangeFirst, end, epoch);
            if (movedFreed > 0)
            {
                count1('freed', movedFreed);
                settle();
            }
            if (!released)
            {
                count1('badReleases');
                return false;
            }
            count1('releases', rangeCount);
            if (debug)
            {
                revokeOldest(from, length);
            }
            return true;
        },

        /**
         * Lets go of every pin on the space's frames, whoever took it and at whatever
         * epoch - for a host that holds them all: at its process's exit before
         * `close({ end })`, or once the threads that pinned are gone (`pinsAtGone`).
         * A pin names no holder (one thread pins, another releases), so it is all of
         * the space's or none. Walks the RAM's pages, not the space's frames, and ends
         * at the last pinned one. How many pins it let go of.
         *
         * @returns {number}
         */
        releaseAll(){
            check();
            movedFreed = 0;
            const pins = locked(unpinAll);
            count1('releases', pins);
            if (movedFreed > 0)
            {
                count1('freed', movedFreed);
                settle();
            }
            for (const sets of revokers.values())
            {
                sets.flat().forEach(revoke=>revoke());
            }
            revokers.clear();
            return pins;
        },

        /**
         * The bytes of `[from, from + length)` of the space for plain JS: the frames
         * pinned (read back where paged out) and their bytes answered where they lie:
         * an array of pieces, each a `Uint8Array` over the memory - one where the
         * frames follow one another in it, else one a run - never a copy. A host API
         * that takes a typed array takes a piece, not the array. Valid until
         * `release(from, length)`; a view kept after that reads whatever the page
         * holds next (`debug` makes each piece a revocable `Proxy`, so a use throws,
         * and host APIs refuse it). Or the answer that is not `ok`. A resident range
         * makes only what it answers.
         *
         * @param {number} from @param {number} length
         * @returns {Uint8Array[] | Exclude<FrameAnswer, 'ok'>}
         */
        view(from, length){
            const got = frames.pin(from, length);
            if (got !== 'ok')
            {
                return got;
            }
            /** @type {Uint8Array[] | null} */
            let pieces = null;
            for (let address = from; address < from + length;)
            {
                const end = runEnd(address, from + length);
                const where = pageOf(frameOf(address)) * FRAME_BYTES + (address & 0xffff);
                const piece = bytesTo(where + end - address).subarray(where, where + end - address);
                // A range in one run, the common case, answered as an array of one made
                // whole: no array grown for it.
                if (pieces === null)
                {
                    pieces = [piece];
                }
                else
                {
                    pieces.push(piece);
                }
                address = end;
            }
            const shown = /** @type {Uint8Array[]} */ (pieces);
            return debug ? revocable(from, length, shown) : shown;
        },

        /**
         * Where byte `address` of the space lies in the memory, for a frame pinned
         * (`pin`): read without the lock, as a pinned frame's page does not change
         * until it is released; of a frame not pinned the answer means nothing.
         * With `runEnd`, a pinned range read piece by piece in place, nothing made.
         *
         * `epoch`: pinned at that epoch (`epoch()`), so where a detach moved the pins
         * since, where they went - the bytes as they were pinned.
         *
         * @param {number} address @param {number} [epoch]
         */
        where(address, epoch){
            const frame = frameOf(address);
            const word = get(frame, F_PAGE);
            // `MOVED` read with the page, in one load: a frame a detach since the pin
            // gave another page by then is marked (the pin's entry keeps it so), so
            // only a frame moved looks further - at the epoch, read after the page,
            // then the table.
            if ((word & MOVED) === 0 || epoch === undefined
                || Atomics.load(words, EPOCH_AT) === epoch)
            {
                return (word & PAGE_MASK) * FRAME_BYTES + (address & 0xffff);
            }
            count1('movedLooks');
            return pageOf(movedTo(frame, epoch)) * FRAME_BYTES + (address & 0xffff);
        },
        /**
         * Where the run of pages from `address` ends, `end` at most: the frames
         * after its own whose pages follow one another. For a pinned range; with
         * `epoch`, as `where` reads it: a frame at a time from a frame moved (`MOVED`).
         *
         * @param {number} address @param {number} end @param {number} [epoch]
         */
        runEnd: (address, end, epoch)=>runEnd(address, end, epoch !== undefined),
        /** The detaches made so far: what a pin's holder reads as it pins, for `where` and `release`. */
        epoch: ()=>Atomics.load(words, EPOCH_AT),
        /**
         * The guest's range `[from, from + length)` given fresh frames where a pin holds
         * one - a buffer renamed while its old bytes are read in place: each pinned
         * frame's page and pins go to the frame at the same place of `[to, to +
         * length)`, a range of frames not mapped, rounded to whole frames; the frame
         * itself stays mapped with its contents gone (as `discard` leaves it: the next
         * access backs it with a zeroed page). A frame not pinned is left as it is.
         * The holders of the pins read on where they went (`where` with the epoch they
         * pinned at) and let them go there (`release` with it); a frame moved to whose
         * last pin goes is unmapped, its page given back once quiet. The page moved is
         * charged to the space while it is held, as the frame it went to.
         *
         * `ok`, or `failed` with nothing changed and counted (`detachRefused`): a
         * frame of `to` mapped, `DETACHED_MOST` frames detached already and not let go
         * of, or no charge for them. Another thread holding a delta from before (a
         * region running on) may still write the old page until it is quiet, as after
         * a discard. Threads that pin the range and detach it say among themselves
         * which comes first: a pin's epoch is read after its pin.
         *
         * @param {number} from @param {number} length @param {number} to
         * @returns {FrameAnswer}
         */
        detach(from, length, to){
            rangeOf(from, length);
            const first = rangeFirst;
            const spanned = rangeCount;
            whole('frames', 'an address', to);
            if (to % FRAME_BYTES !== 0 || to / FRAME_BYTES + spanned > count)
            {
                throw new RangeError(`frames: frames detached to ${to}, not a frame's start of`
                    + ` ${spanned} frames in the space`);
            }
            const there = to / FRAME_BYTES;
            if (there < first + spanned && first < there + spanned)
            {
                throw new RangeError(`frames: ${spanned} frames at ${from} detached onto`
                    + ' their own');
            }
            const made = stateFor(there, there + spanned);
            if (made !== 'ok')
            {
                return made;
            }
            const answer = locked(detachRange, first, spanned, there);
            if (answer !== 'ok')
            {
                count1('detachRefused');
            }
            return answer;
        },

        /**
         * The owner's word that `[from, from + length)` will be needed: its frames
         * on the disk read back now, not pinned.
         *
         * @param {number} from @param {number} length @returns {FrameAnswer}
         */
        pageIn(from, length){
            const got = frames.pin(from, length);
            if (got === 'ok')
            {
                frames.release(from, length);
            }
            return got;
        },

        /**
         * The owner's word that `[from, from + length)` will not be needed soon: its
         * resident frames not pinned evicted now, not when the clock finds them cold.
         * How many began (written out once quiet).
         *
         * @param {number} from @param {number} length
         */
        evictNow(from, length){
            return frames.discard(from, length, true);
        },

        /**
         * The owner's word that the contents of `[from, from + length)` may go now
         * (`evictNow` with nothing written): each frame not pinned lets go of its page
         * - given back once quiet - and of its copy on the disk; a write going on is
         * stale and drops what it wrote, a read going on is stale. The frames stay
         * mapped, with no page: the next access backs each with a zeroed page, as
         * `map` does. A pinned frame is not let go of (`discardPinned`). How many
         * were (`discarded`).
         *
         * @param {number} from @param {number} length @param {boolean} [write]  `evictNow`'s
         */
        discard(from, length, write = false){
            rangeOf(from, length);
            /** @type {string[]} */
            const dropped = [];
            let started = 0;
            for (let frame = rangeFirst, end = rangeFirst + rangeCount; frame < end; frame++)
            {
                // A chunk with no state page has no frame in use: passed whole.
                if (fw(frame, F_STATE) < 0)
                {
                    frame = ((frame >>> CHUNK_SHIFT) + 1) * CHUNK_FRAMES - 1;
                    continue;
                }
                started += evictOne(frame, write, dropped) ? 1 : 0;
            }
            settle();
            for (const name of dropped)
            {
                if (pageFile === null)
                {
                    count1('undropped');
                }
                else
                {
                    pageFile.drop(name);
                }
            }
            return started;
        },

        /**
         * The owner's offer of `[from, from + length)`: its frames are the first room
         * is made from, their contents let go of with nothing written, until
         * `reclaim`. An access before that reads either the contents or zeros - the
         * owner's error. How many frames were offered.
         *
         * @param {number} from @param {number} length
         */
        offer(from, length){
            rangeOf(from, length);
            let offered = 0;
            locked(()=>{
                for (let frame = rangeFirst, end = rangeFirst + rangeCount; frame < end; frame++)
                {
                    const state = stateOf(frame);
                    if ((state & KIND) !== FREE && (state & OFFERED) === 0)
                    {
                        setState(frame, state | OFFERED);
                        offered++;
                    }
                }
            });
            count1('offered', offered);
            return offered;
        },

        /**
         * The frames of `[from, from + length)` made from a source made their program's
         * own, as a write makes a page of an image a private copy (the program made it
         * writable, `VirtualProtect`): each one filled and clean is its own from now -
         * written out to the page file, never let go of with nothing written - and
         * each one not filled yet, being filled now, or filled again after its
         * contents went (`discard`), is filled as its own, until it is unmapped. A
         * frame that is its program's alone already, or no source's, is left as it
         * is. How many were made so (`owned`).
         *
         * @param {number} from @param {number} length
         */
        own(from, length){
            rangeOf(from, length);
            const end = rangeFirst + rangeCount;
            // Looked at first with no lock: a host makes its own every range it writes,
            // nearly always one owned already or no source's. A frame found to change is
            // looked at again under the lock, as another thread may have owned, unmapped
            // or put it out meanwhile; each one before it was looked at once, untouched.
            const first = toOwn(rangeFirst, end);
            if (first === end)
            {
                return 0;
            }
            let owned = 0;
            locked(()=>{
                for (let frame = toOwn(first, end); frame < end; frame = toOwn(frame + 1, end))
                {
                    const state = stateOf(frame);
                    setState(frame, state | OWN | ((state & KIND) === RESIDENT ? DIRTY : 0));
                    owned++;
                }
            });
            count1('owned', owned);
            return owned;
        },

        /**
         * Takes `[from, from + length)` out of the offer: false where the contents of
         * a frame of it went meanwhile (`reclaimedLost`) - it reads zeros.
         *
         * @param {number} from @param {number} length
         */
        reclaim(from, length){
            rangeOf(from, length);
            let kept = true;
            locked(()=>{
                for (let frame = rangeFirst, end = rangeFirst + rangeCount; frame < end; frame++)
                {
                    const state = stateOf(frame);
                    if ((state & OFFERED) === 0)
                    {
                        continue;
                    }
                    setState(frame, state & ~(OFFERED | LOST));
                    if ((state & LOST) !== 0)
                    {
                        kept = false;
                        count1('reclaimedLost');
                    }
                }
            });
            return kept;
        },

        /**
         * A trim: the next `limit` pages of the RAM from the clock's hand looked at
         * (the RAM's at most), each resident frame not pinned among them marked
         * FRAME_TRIMMED (FRAME_CHECK with it), so the next access to it says it is used
         * (`fault`). Each trim is a pass: frames trimmed before it and untouched are
         * cold to `evictCold`. How many were trimmed.
         *
         * @param {number} limit  pages looked at
         */
        trim(limit){
            Atomics.add(words, H_PASS, 1);
            const before = Atomics.load(words, C('trimmed'));
            clock(0, Math.min(limit, ram));
            return Atomics.load(words, C('trimmed')) - before;
        },

        /**
         * Up to `limit` frames trimmed at an earlier pass and not used since evicted,
         * oldest first: how many began (written out once quiet). Looks at the RAM's
         * pages once, not the space's frames, under no lock.
         *
         * @param {number} limit
         */
        evictCold(limit){
            // Passes compared by their difference as an int32: the pass word of a long
            // run passes 2^31 and reads negative.
            const pass = Atomics.load(words, H_PASS);
            // The `limit` oldest kept in order: a short list, not one a frame.
            /** @type {number[]} */
            const chosen = [];
            /** @type {number[]} */
            const stamps = [];
            for (let page = pages.first; page < pages.first + ram; page++)
            {
                const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
                if (frame < 0 || flagless(frame) !== RESIDENT
                    || (frameBits(table, frame) & FRAME_TRIMMED) === 0
                    || ((Atomics.load(words, pw(page, P_STAMP)) - pass) | 0) >= 0)
                {
                    continue;
                }
                const stamp = Atomics.load(words, pw(page, P_STAMP));
                let k = stamps.length;
                while (k > 0 && ((stamps[k - 1] - stamp) | 0) > 0)
                {
                    k--;
                }
                if (k < limit)
                {
                    chosen.splice(k, 0, frame);
                    stamps.splice(k, 0, stamp);
                    chosen.length = Math.min(chosen.length, limit);
                    stamps.length = chosen.length;
                }
            }
            count1('looked', ram);
            let begun = 0;
            for (let i = 0; i < chosen.length; i++)
            {
                begun += evictOne(chosen[i]) ? 1 : 0;
            }
            settle();
            return begun;
        },

        settle,

        /** This opening's id: what the host keeps for `gone`, and the lock says (`lockedBy`). */
        id,

        /**
         * The width of the table's entries, 4 or 8 bytes, chosen by the memory: what a
         * translator reads to choose the reader it emits (docs/frames.md, the table).
         */
        entryBytes,

        /**
         * What opening `opening` (another thread's `id`) held, given back once its
         * thread ended - a worker terminated, its `exit` event - as `quiet.part` gives
         * back its slot: what its pages' opening held (`Pages.gone`: the grow lock, the
         * pages it took and had not placed), the frames' lock where it died holding it
         * (`locksBroken`: the few words it was storing may be half stored), a frame it
         * was writing out mapped again from its page, whose bytes are whole, and a
         * frame it was reading back on the disk again, its page given back
         * (`recovered`). Walks the RAM's pages. How many frames it recovered.
         *
         * @param {number} opening
         */
        gone(opening){
            check();
            if (opening === id || !(Number.isInteger(opening) && opening > 0))
            {
                throw new RangeError(`frames: opening ${opening} is not another's`);
            }
            return goneOf(opening);
        },

        /**
         * Waits, `timeoutMs` at most, for the pages this space was answered `later`
         * for while others' frames held them: until a space gives pages for the
         * demand (a bell, not a spin), serving meanwhile. Then the call that was
         * answered `later` is made again.
         *
         * @param {number} timeoutMs
         */
        waitRoom(timeoutMs){
            check();
            if (!mayBlock())
            {
                throw new CannotWait('frames: a wait for room', 'a worker for the space\'s'
                    + ' thread, or the call made again later');
            }
            pages.waitRoom(roomSeen, timeoutMs);
        },

        /**
         * This opening ends of its own: its repair taken off its identity's table.
         * What it mapped and the pages under it are the space's, as they were;
         * pins are the host's to let go of, as at `gone` (`pinsAtGone`). Its
         * pages' opening is the caller's to close after it. Calls after it throw.
         * With `end`, the space ends with it - the host has closed or said gone
         * every other opening of it: every frame let go of with nothing written
         * (its page given back, its copy in the page file dropped), the gives
         * that wait for quiet waited out, and last the account's pages the
         * frames' state and table lie in given back. Refuses, changing nothing,
         * only where a frame is pinned (the host releases its pins, then closes
         * again); never half done: where the thread may not block and gives still
         * wait, the end is
         * recorded as under way and answered false - the next settle that finds
         * them done, on any opening, or a close again, finishes it, and until then
         * a call that would back or move a frame is refused (`figures().ending`).
         * True where it closed, and ended with `end`.
         *
         * @param {{ end?: boolean }} [options] @returns {boolean}
         */
        close({ end = false } = {}){
            check();
            if (!end)
            {
                unrepair();
                closed = true;
                return true;
            }
            // Every frame let go of with nothing written, its page given back and its
            // copy in the page file dropped; then the end recorded, so whichever
            // settle finds the gives done finishes it - this one at once where none
            // waits. A second close of an end under way lets go of nothing more.
            if (Atomics.load(words, H_ENDING) === 0)
            {
                // A pinned frame keeps its page: an end would leave it taken for good,
                // with nobody to release it.
                const pins = Atomics.load(words, H_PINS);
                if (pins > 0)
                {
                    throw new Error(`frames: the space cannot end with ${pins} pins on its`
                        + ' frames: release them (releaseAll), then close again');
                }
                frames.discard(0, count * FRAME_BYTES);
                Atomics.compareExchange(words, H_ENDING, 0, 1);
            }
            // The gives that wait for quiet waited out, serving meanwhile; on a thread
            // that may not block, left to the next settle or close: the end under way.
            while (settle() > 0)
            {
                if (!mayBlock())
                {
                    return false;
                }
                waitFor(words, H_GIVING, Atomics.load(words, H_GIVING), H_SLEEPS,
                    deadlineOf(5));
            }
            // Ended by another opening's settle: this one only closes.
            if (!closed)
            {
                unrepair();
                closed = true;
            }
            return true;
        },

        /**
         * Runs `work` under the frames' lock: a caller that maps a frame itself
         * (`mapFrame`, a body of the cache mapped into the space) writes the table
         * under it, as these frames do.
         *
         * @template T @param {() => T} work @returns {T}
         */
        locked,

        /**
         * What the frames are now and what was done, read from counters in the
         * memory: every thread's figures are the same. `pinned` frames and `pinsNow`
         * on them (one taken and never released stays here), `looked` the pages the
         * clock and `evictCold` looked at, and the counts since the first open.
         */
        figures(){
            let statePages = 0;
            for (let chunk = 0; chunk < chunks; chunk++)
            {
                statePages += Atomics.load(words, DIR + chunk) !== 0 ? 1 : 0;
            }
            const figures = /** @type {Record<(typeof COUNTERS)[number], number>} */ (
                Object.fromEntries(COUNTERS.map(name=>[name, Atomics.load(words, C(name)) >>> 0])));
            return { ...figures, resident: inState(RESIDENT), evicting: inState(EVICTING),
                writing: inState(WRITING), onDisk: inState(ON_DISK),
                restoring: inState(RESTORING), zero: inState(ZERO),
                offeredNow: Atomics.load(words, H_OFFERED),
                takeableNow: Atomics.load(words, H_TAKEABLE), pinned: Atomics.load(words, H_PINNED),
                pinsNow: Atomics.load(words, H_PINS), giving: Atomics.load(words, H_GIVING),
                pass: Atomics.load(words, H_PASS), lockedBy: Atomics.load(words, H_LOCK),
                backed: inState(RESIDENT) + inState(EVICTING) + inState(WRITING) + inState(ON_DISK)
                    + inState(RESTORING) + inState(ZERO),
                statePages, ending: Atomics.load(words, H_ENDING) === 1,
                heldBy: heldBy(), held: pages.heldBy(space),
                wanted: Atomics.load(words, H_WANT), most: Atomics.load(words, H_MOST) || Infinity,
                pages: pages.figures() };
        },
    };
    // Said gone through the thread's table: the frames' repair runs before the
    // account's, as the frames record pages the account would give back.
    const unrepair = identity.identities.onGone(id, opening=>{
        if (opening !== id)
        {
            frames.gone(opening);
        }
    }, true);
    return frames;
}

/** @typedef {ReturnType<typeof openFrames>} Frames */
