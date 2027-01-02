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

import { CannotWait, deadlineOf, mayBlock, serveTurn, sharedOnly, waitFor, wake,
    whole } from './bell.js';
import { FRAMES_MOST, FRAME_BYTES, FRAME_CHECK, FRAME_CLOSED, FRAME_OUT, FRAME_TRIMMED,
    entryBytesFor, frameAt, frameBits, frameName, isUnmapped, mapFrame, markSeams }
    from './frame-table.js';

export { frameName };
import { BINDING_LOCK, KIND_EVICTING, KIND_WRITING, PAGE_BYTES, ROOM_AGAIN, ROOM_ASKED,
    ROOM_COMING, ROOM_PINNED, RUN_APART, RUN_PINNED, RUN_WAITED, SETTLE_MS, SPACE_GIVING,
    bindingJournal, framedBy, namedMark, pagesAccountBytes } from './pages.js';
import * as frameWords from './frame-words.js';
import { kernelOver } from './kernel.js';
import { isShared, memoryKind } from './memory64.js';
import { GONE_BOUND_MS, LockHeld, fenceOf, lockForRepair, lockOwned, unlockOwned }
    from './identity.js';
import { bufferReaching, bufferTo, bytesOptions, isBufferOf, lengthOf,
    reaches, viewReaching, zero }
    from './bytes.js';
import { R_LENGTH, R_OFFSET, R_STATE, TRANSFER, viewIndex, wordPlace } from './shared.js';
import { NoRoom } from './reader.js';
import { openQuiet } from './quiet.js';

// This module's own: the engine folds a constant of a module into its code, and reads an imported
// one at each use, a fifth more of a map's time.
const { CHUNK_FRAMES, CHUNK_SHIFT, COUNTERS, C_AT, DIRTY, D_AT, ENDED, ENDING, END_STEP,
    FRAME_LAYOUT, FRAME_WORDS, F_STATE, H_COUNT, H_ENDING, KIND, K_AT, LENT, PAGE_WORDS, PIN,
    P_GIVE, P_OWNER, RESIDENT, SOURCE,
    chunksOf, frameCount, runFor } = frameWords;

/**
 * A host coordinates the mappings, the table is shared by all its readers.
 * A release with an outstanding reader returns false: retry after quiet.
 * @typedef {{release: () => boolean, makePrivate: () => boolean,
 *     makePrivateTogether: (bindings: FrameBinding[]) => boolean,
 *     takeBack: () => boolean}} FrameBinding
 * @typedef {{readonly from: number, readonly length: number}} SharedFrameSource
 * @typedef {{first: number, size: number, owner: object, done: boolean,
 *     memory: WebAssembly.Memory, at: number, start: number, count: number,
 *     cancelRestore: (page: number) => void,
 *     active: () => boolean, page: (i: number) => number}} BoundRange
 */

// Local capability only. The page numbers, owners, reference counts and
// outstanding reader tickets must all survive a lost coordinator.
/** @type {WeakMap<FrameBinding | SharedFrameSource, BoundRange>} */
const handles = new WeakMap();

/** A frame's state, the low bits of its state word; the pins on it above them. */
const FREE = 0;
/** Unmapped for eviction, its page still its own, written out once quiet. */
const EVICTING = KIND_EVICTING;
const WRITING = KIND_WRITING;
const ON_DISK = 4;
const RESTORING = frameWords.KIND_RESTORING;
/**
 * Mapped, its contents let go of (`discard`, an offer taken) or never made yet
 * (a source's): no page, the next access backs it with a zeroed one as `map`
 * does, or with its source's bytes.
 */
const ZERO = 6;
// A section's page: resident outside the space's clock. Only the binding
// that placed it can detach it. Other openings see the same state word.
const ALIAS = 7;
/** Offered (`offer`), and lost once its contents went while offered: in the state word. */
const OFFERED = 16;
const LOST = 32;
/**
 * A source's frame its program made its own (`own`): DIRTY from its fill on, whatever
 * the source's `writable` says - one not filled yet, or being filled, as one filled
 * again after its contents were let go of (`discard`). Until it is unmapped.
 */
const OWN = 256;
const FLAGS = OFFERED | LOST | SOURCE | DIRTY | OWN;
const PIN_SHIFT = 9;
/** The bytes `tell` writes. */
export const TOLD_BYTES = 76;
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

const H_LOCK = 1;
const H_SLEEPS = 2;
const H_PASS = 3;
/** The clock's hand, a page of the account. */
const H_HAND = 4;
/** Pages given back once quiet, not yet. */
const H_GIVING = SPACE_GIVING;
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
 * The lock the head is made under, its maker's id (`lockOwned`): the space joined
 * and recorded, then the count said last, so a maker stopped or refused anywhere
 * leaves the head unmade for the next open, which finishes it.
 */
const H_MAKING = 14;
/*
 * Where the space's other words lie, recorded by its maker before its count: what an
 * opening by its place alone (`openFrames({ pages, space })`) reads, so any thread puts
 * out any space's frames - the table's byte (a quarter of it, unsigned), the null frame's
 * and the base's 64 KiB pages, quiet's byte (a quarter, unsigned), and the prefix of its
 * names in the page file: its length in UTF-16 units, then two units a word.
 */
const H_TABLE = 15;
const H_NULL = 16;
const H_BASE = 17;
const H_QUIET = 18;
const H_PREFIX = 19;
/** The longest prefix a space's names have, in UTF-16 units: recorded in its head. */
const PREFIX_MOST = 64;
// Positive length shares frames, negative takes them back. The
// sign of H_JOIN distinguishes preparation from committed work.
const H_JOIN = H_PREFIX + 1 + PREFIX_MOST / 2;
const H_FIRST = H_JOIN + 1;
const H_LENGTH = H_FIRST + 1;
// Absolute wait count. A negative count is a proof from a guarded
// walk that all waits are restores. A full ceiling can defer them all.
const H_DRAIN = H_LENGTH + 1;
/**
 * The lent pages whose body's leave waits for quiet: no page given
 * back, so not among `H_GIVING`, which room is reckoned on.
 */
const H_LEAVING = H_DRAIN + 1;
/** The frame the clock looks at next for a lent frame not used since its last look. */
const H_LENT_HAND = H_LEAVING + 1;
/** The frames backed that the commit charge leaves out (`charged`). */
/**
 * The index of the cache the space's frames are lent through (its root, low and high
 * words, high biased by one and negative while the first lend is provisional),
 * recorded by the first lend: an opening given a reader of another is given none.
 */
const H_CACHE_LOW = H_LENT_HAND + 1;
const H_CACHE_HIGH = H_CACHE_LOW + 1;
// A cache transfer under the frames lock. Record plus one, and the page whose
// P_LENT commits the hold (NO_PAGE while no page has been chosen).
const H_TRANSFER = H_CACHE_HIGH + 1;
const H_TRANSFER_PAGE = H_TRANSFER + 1;
const H_UNCHARGED = H_TRANSFER_PAGE + 1;
const EXTENT = 256;
/** The pages a row of frames has room for where it goes on elsewhere: 4 MiB. */
const ROW = 64;
/** How often a page is tried for anew after room was made, before its asker is told to wait. */
const ROOM_TURNS = 3;
const counterAt = Object.fromEntries(COUNTERS.map((name, i)=>[name, C_AT + i]));
/** @param {(typeof COUNTERS)[number]} name */
const C = name=>counterAt[name];

const F_GEN = 1;
/** The name a space's state pages are placed under (`Pages.holderOf`). */
const STATES = namedMark('states');
/**
 * No generation: a word holds any int32, -1 too once a frame passed 2^32 - 1 of
 * them, so a frame a read back leaves is named by a number no word holds.
 */
const NOT_READ = 2 ** 32;
const NOT_THROWN = Symbol('no error');
/**
 * Frames resident on one page of the RAM in so many, or fewer: the clock keeps their pages
 * (`findFew`), where its hand would turn far to meet one.
 */
const FEW_IN = 64;
/**
 * So few frames resident and a space puts out none of them for its next: an instruction may need as
 * many at once - its code, what it reads and writes, its stack, each over an edge - and one put
 * out for the other, round and round, never ends. Others' go, where they hold more than it.
 */
const OWN_LEAST = 16;
/** How many of the frames an opening put out last it knows, and how soon one is straight back. */
const WENT_KEPT = 64;
const STRAIGHT_MS = 1000;
const F_PAGE = 2;
/**
 * In a frame's page word, above its page: the frame was detached and an entry of
 * it is in the table (`detach`) - what a read with an epoch looks at, in the word it
 * reads anyway, before it looks at the table. Kept by every write of the page.
 */
const MOVED = 1 << 30;
const PAGE_MASK = MOVED - 1;
/** A frame's page word with no page: past every account's pages. */
const NO_PAGE = PAGE_MASK;
/**
 * The binding owner for an alias, or minus the old page plus one while joining.
 * The quiet ticket an eviction waits on (`EVICTING`); the id of the opening that
 * writes or reads the frame (`WRITING`, `RESTORING`), for `gone` - a frame's own
 * word, so a frame made busy names its owner in that step, page or not.
 */
const F_TICKET = 3;
/** The bits of the second a frame went out at (`wentNow`). */
const SECONDS = 0xfffffff;
/**
 * A frame wanted again within so many seconds was not cold. So many of them in a stretch as long
 * make it a short one, and each has the memory grow by `SOON_PAGES`: from the `SOON_STRETCHES`th
 * in a row on by twice as many as the one before, `SOON_DOUBLED` times at the most.
 */
const SOON_S = 10;
const SOON_MOST = 16;
const SOON_STRETCHES = 3;
const SOON_PAGES = 64;
const SOON_DOUBLED = 2;

/**
 * The pass its frame was trimmed at: a page's, as a stamp means something only
 * while the frame is trimmed, resident on it.
 */
const P_STAMP = 2;
// An alias is never on the trim clock. Use the same two words while
// shared. The owner tag is below every possible -(chunk + 1). Subtract
// the group length on the first page. P_STAMP is a reference count or
// a negative quiet ticket only while this tag is present.
const GROUP = -0x40000000;
// The failed owner may have a second mapping in its own space. Keep
// its group marked through the recount, also if repair itself is lost.
const LOST_GROUP = 1 << 22;
/**
 * A page of a body of the cache (`LENT`): how many frames of this space map it, or
 * the negative quiet ticket once none does and the body's leave waits. The space
 * holds the body's record once in either case, its id in `P_STAMP`.
 */
const P_LENT = 3;
/** A lent page being counted again by a repair, its frames added below it. */
const LEAVE_RECOUNT = 1 << 28;
const RECOUNT = 1 << 22;

/** `pinLook`'s answers where no frame blocked the pin. */
const PIN_LATER = -1;
const PIN_REFUSED = -2;
const PIN_DONE = -3;
/** A range short of room, whose frames had each other go as they came back. */
const NOT_TOGETHER = -4;

/** How long a thread waits for another's write or read of a frame before it says so. */
const BUSY_WAIT_MS = 30_000;
/**
 * The bytes the head of the state of `count` frames over an account of
 * `pageCount` pages (`Pages.count`) takes, beside their table: the counts, the
 * directory and the pages' words. The frames' own words lie in pages the frames
 * take from the account as they are used (16 bytes a frame, a page a chunk of
 * 4096 frames).
 *
 * @param {{ count: number, pageCount: number }} options
 */
export const framesBytes = options=>{
    const { count, pageCount } = bytesOptions('framesBytes', '{ count, pageCount }', options);
    return (D_AT + chunksOf(count) + pageCount * PAGE_WORDS + waitingWords(pageCount)
        + DETACHED_WORDS + 1 + Math.ceil(count / EXTENT)
        + (pageCount >= 2 * EXTENT ? Math.ceil(count / 32) : 0)
        + 2 + waitingWords(pageCount) + WINDOW_WORDS) * 4;
};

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
/**
 * The space's window (`openFrames`' `window`), the state's last words: how it may be read
 * (`WINDOW_WHOLE` and after, a state that only rises), how many frames have a home in it (0: the
 * space has none), the quiet ticket of its last rise (below 0 where its thread ended before it had
 * one), and its readers' page flags: the memory's word they begin at, and the bit that says a page
 * is away (0: they have none, and nothing of the window goes). Then its top: the frames whose
 * homes the memory reaches, which only rises. Last how many frames were ever laid astray, by which
 * every thread knows of one another thread laid.
 */
const W_STATE = 0;
const W_FRAMES = 1;
const W_TICKET = 2;
const W_FLAGS = 3;
const W_BIT = 4;
const W_TOP = 5;
const W_STRAYED = 6;
const WINDOW_WORDS = 7;
/** No frame of the window is away from its home: a plain access to one is right. */
const WINDOW_WHOLE = 0;
/** A frame may be away: its pages' flags say so, tested before each access. */
const WINDOW_AWAY = 1;
/** In `W_BIT`: its readers read the table at every access; any frame may go as in any space. */
const BY_TABLE = -1;
/** The flag words of a frame: a byte a 4 KiB page. */
const FRAME_FLAGS = 4;
/** The window is given up, for good: its frames lie anywhere, as the table says. */
const WINDOW_LEFT = 2;
/** How long a share waits for the readers of a window given up: many slices of guest code. */
const WINDOW_LEFT_MS = 200;
/**
 * The homes past those the program has that others keep out of: 64 MiB of them, an eighth of all
 * where those are few. More would leave pages touched before to lie free there.
 *
 * @param {import('./pages.js').Pages} pages
 */
const homesAhead = pages=>Math.min(1024, pages.homes >>> 3);
/** How long a map waits for its homes to be moved out of, at most, in ms. */
const HOME_MS = 8;
/**
 * How long a frame whose home has a body of the cache's that cannot leave yet - read or lent - is
 * answered `later` before it lies elsewhere, while every frame is at home: one away has all the
 * code of its program made again, a game's 60 MB of it. Three pictures at the most, as a program
 * is not to be seen standing. Once one is away no other waits so, nor for memory held there.
 */
const HOME_PATIENCE_MS = 50;
/** The pages the RAM has free beside those paged out that `becomeWhole` brings back: 16 MiB. */
const BROUGHT_SPARE = 256;
/** Between two looks at the frames astray, in ms, and how many are moved home at a time. */
const STRAY_MS = 20;
const STRAYS_AT_ONCE = 16;
/**
 * The longest between two asks for the homes of frames astray, in ms: after one the cache keeps,
 * memory held there or bodies with nowhere to go, the next is asked for twice as late each time,
 * whichever frame's. A page given back whole is seen at the next look all the same, with nobody
 * asked, and has them asked for at once again.
 */
const ASK_MOST_MS = 2000;
/** In `W_TICKET`: no reader has to be waited for. */
const NOBODY = 0;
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
 * or a frame changed generation during restoration: retry with current sources;
 * `failed` - not possible: a frame pinned `MOST_PINS` times already, no
 * room and nothing to evict, the page file refused, or a frame another thread
 * had busy did not come back in time; counted.
 * An open set: a minor version may add a value, so code that branches on it keeps a
 * default branch.
 *
 * @typedef {'ok' | 'real' | 'later' | 'failed'} FrameAnswer
 */

/**
 * The page file the frames go out to and come back from: a keeper's own calls
 * on its thread (`Keeper.evict`, `restore`, `drop`), or the same over a remote
 * keeper whose pages are this memory (`openKeeperClient`'s `evict(name, offset,
 * length)` called with the view's place).
 * The host implements it: a minor version adds to it only members that are optional.
 *
 * `byFrame`, where it is given, is called in place of the three: a frame by its space's
 * `prefix`, its number and generation, its page by the byte of the memory it lies at and its
 * length, so putting out and reading back make no name and no view. A disk that needs the
 * name makes it (`frameName`): the same one, as another thread's page file may take names.
 *
 * @typedef {{ evict: (name: string, view: Uint8Array) => boolean,
 *     restore: (name: string, view: Uint8Array) => boolean,
 *     drop: (name: string) => unknown, byFrame?: PageFileByFrame }} PageFile
 */

/**
 * A page file told its frames by numbers (`PageFile.byFrame`): each answers as the call of
 * `PageFile` it stands for.
 *
 * @typedef {{ evict: (prefix: string, frame: number, generation: number, offset: number,
 *     length: number) => boolean,
 *     restore: (prefix: string, frame: number, generation: number, offset: number,
 *     length: number) => boolean,
 *     drop: (prefix: string, frame: number, generation: number) => unknown }} PageFileByFrame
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
 * The host implements it: a minor version adds to it only members that are optional.
 *
 * `body`, where a frame's bytes lie as they are in a body of the cache (a file's
 * block, a data file mapped with nothing changed in it): the body's name and the
 * offset of the frame's first byte in it; null where they do not. A frame clean and
 * not made its own whose 64 KiB lie whole in the body at a page of the account is
 * mapped onto that page, no page of its own and no copy (`openFrames`'s `cache`); else
 * it is filled.
 *
 * @typedef {{ fill: (frame: number, bytes: Uint8Array) => boolean | 'later',
 *     writable: (frame: number) => boolean,
 *     body?: (frame: number) => { name: string, offset: number } | null }} FrameSource
 */

/**
 * A reader can prepare a lookup outside the lock. Only readers exposing the
 * matching index can transfer holds under the lock. Other caches use fill.
 *
 * `shared` names the index the holds are of; a space records the one it lent through
 * first, and an opening given another treats the cache as not given.
 *
 * @typedef {{ lend: (name: string) => { hold: number, at: number, length: number,
 *     memory: WebAssembly.Memory } | null, unlend: (hold: number) => void,
 *     prepareLend?: (name: string) => { id: number, nameAt: number, epoch: number } | null,
 *     frameHolds?: { index: ReturnType<typeof viewIndex>, lent: () => void, unlent: () => void },
 *     canUnlend?: () => boolean, shared: { memory: WebAssembly.Memory, root: number } }} Cache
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
    if (quiet.memory !== memory && !isBufferOf(memory, quiet.memory)
        && (!isShared(quiet.memory)
            || !reaches(memory, quiet.at + quiet.bytes)
            || Atomics.load(new Int32Array(quiet.memory, quiet.at, 2), 1) !== Atomics.load(
                new Int32Array(bufferReaching(memory, quiet.at + 8), quiet.at, 2), 1)))
    {
        throw new RangeError('frames: quiet\'s words are not in the memory');
    }
    const account = pagesAccountBytes({ count: pages.count, spaces: pages.spaces });
    /** @type {[string, number, number][]} */
    const parts = [['the pages\' account', pages.at, account],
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
 * @param {number} most @param {number} count @param {number} at  the head's byte
 * @param {number[]} where  the words of `H_TABLE` on (`whereOf`), recorded before the count
 * @param {FramesWhere['window']} window  whether it asks for the run's window, had where no other
 *     space has it
 */
const makeHead = (words, pages, most, count, at, where, window)=>{
    const { identities } = pages.identity;
    lockOwned(words, H_MAKING, pages.identity, maker=>{
        identities.fence(maker);
        identities.left(()=>Atomics.load(words, H_MAKING) === maker, maker);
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
            where.forEach((word, k)=>{
                Atomics.store(words, H_TABLE + k, word);
            });
            if (Atomics.load(words, H_SPACE) === 0)
            {
                Atomics.store(words, H_SPACE, pages.joinSpace(at) + 1);
            }
            const space = Atomics.load(words, H_SPACE) - 1;
            pages.joined(space);
            const { flags = null, table = false, starts = 'whole', most: homed = Infinity }
                = typeof window === 'object' ? window : {};
            const homes = Math.min(pages.homes, count, framesHolding('window\'s most', homed));
            // The memory up to the first home from the start, so a view from there can be made.
            if (window && pages.holdHomes(space) && pages.reach(pages.homesAt))
            {
                if (starts === 'away' && flags === null)
                {
                    throw new TypeError('frames: a window that starts away names its flags');
                }
                Atomics.store(words, words.length - WINDOW_WORDS + W_FLAGS,
                    (flags?.at ?? 0) / 4 | 0);
                Atomics.store(words, words.length - WINDOW_WORDS + W_BIT, table ? BY_TABLE
                    : flags?.bit ?? 0);
                Atomics.store(words, words.length - WINDOW_WORDS + W_STATE,
                    table || starts === 'away' ? WINDOW_AWAY : WINDOW_WHOLE);
                // Nobody read it otherwise: no section to wait for.
                Atomics.store(words, words.length - WINDOW_WORDS + W_TICKET, NOBODY);
                Atomics.store(words, words.length - WINDOW_WORDS + W_FRAMES, homes);
                Atomics.store(words, words.length - WINDOW_WORDS + W_TOP, 0);
                pages.homesFor(homesAhead(pages));
            }
            else if (table && pages.holdHome(space))
            {
                Atomics.store(words, words.length - WINDOW_WORDS + W_BIT, BY_TABLE);
            }
            Atomics.store(words, H_COUNT, FRAME_LAYOUT + count);
        }
    }
    finally
    {
        // Its own lock only: a maker fenced inside may have been broken free of it.
        Atomics.compareExchange(words, H_MAKING, pages.id, 0);
    }
};

/**
 * The frames that hold `bytes` bytes, Infinity as many as there are.
 *
 * @param {string} what @param {number} bytes
 */
const framesHolding = (what, bytes)=>(bytes === Infinity ? Infinity
    : Math.ceil(whole('frames', `a ${what}`, bytes, 1) / FRAME_BYTES));

/**
 * Views of a window, each from its first byte (`Frames.windowViews`).
 *
 * @typedef {Readonly<{ u8: Uint8Array, i8: Int8Array, u16: Uint16Array, i16: Int16Array,
 *     u32: Uint32Array, i32: Int32Array, f32: Float32Array, f64: Float64Array,
 *     view: DataView }>} WindowViews
 */

/**
 * The views of the `bytes` bytes of `memory` from `at`.
 *
 * @param {FramesWhere['memory']} memory @param {number} at @param {number} bytes
 * @returns {WindowViews}
 */
const viewsOf = (memory, at, bytes)=>{
    const buffer = bufferReaching(memory, at + bytes);
    return Object.freeze({ u8: new Uint8Array(buffer, at, bytes),
        i8: new Int8Array(buffer, at, bytes), u16: new Uint16Array(buffer, at, bytes / 2),
        i16: new Int16Array(buffer, at, bytes / 2), u32: new Uint32Array(buffer, at, bytes / 4),
        i32: new Int32Array(buffer, at, bytes / 4), f32: new Float32Array(buffer, at, bytes / 4),
        f64: new Float64Array(buffer, at, bytes / 8), view: new DataView(buffer, at, bytes) });
};

/**
 * Where the page flags of a window's readers end, in bytes.
 *
 * @param {Int32Array} words @param {number} at
 */
const flagsEnd = (words, at)=>((Atomics.load(words, at + W_FLAGS) >>> 0)
    + Atomics.load(words, at + W_FRAMES) * FRAME_FLAGS) * 4;

/**
 * The words a head records of where the space's parts lie (`H_TABLE` to the prefix's
 * last), as its maker writes them and every other opening checks them.
 *
 * @param {number} tableAt @param {number} nullFrame @param {number} base
 * @param {number} quietAt @param {string} prefix
 */
const whereOf = (tableAt, nullFrame, base, quietAt, prefix)=>{
    if (prefix.length > PREFIX_MOST)
    {
        throw new RangeError(`frames: a prefix of ${prefix.length} units, ${PREFIX_MOST} at most`
            + ' (a space\'s head records it)');
    }
    const where = [tableAt / 4 | 0, nullFrame / FRAME_BYTES, base / FRAME_BYTES, quietAt / 4 | 0,
        prefix.length, ...new Array(PREFIX_MOST / 2).fill(0)];
    for (let k = 0; k < prefix.length; k++)
    {
        where[5 + (k >>> 1)] |= prefix.charCodeAt(k) << (16 * (k & 1));
    }
    return where;
};

/** The prefix a head records (`whereOf`). @param {Int32Array} words */
const prefixIn = words=>{
    const length = Atomics.load(words, H_PREFIX);
    let prefix = '';
    for (let k = 0; k < length; k++)
    {
        prefix += String.fromCharCode(
            (Atomics.load(words, H_PREFIX + 1 + (k >>> 1)) >>> (16 * (k & 1))) & 0xffff);
    }
    return prefix;
};

/**
 * Internals of an opening another opening of the same thread reaches: the run's clock
 * (`putOutAny`) looks at any space's pages and settles what it put out through them,
 * with no call of the space's public face. Never crosses a thread.
 *
 * @typedef {{ space: number, place: number, frames: { close: () => boolean },
 *     look: (page: number, force: boolean, cleanOnly: boolean) => number,
 *     runKind: (page: number) => number,
 *     runOut: (page: number) => number, settleOut: () => number,
 *     alias: (page: number) => number, clearAlias: (page: number) => void,
 *     resumeWait: (page: number, retire: boolean) => void,
 *     restoreSole: (page: number) => void, repairAliases: (dead: number) => void,
 *     refusals: () => number, stuck: () => boolean, cleanOut: (wanted: number) => number,
 *     open: () => boolean, ending: () => boolean,
 *     give: (wanted: number, run: ReturnType<import('./pages.js').Pages['run']>)
 *         => string | number }} Inner
 * @type {WeakMap<object, Inner>}
 */
const inner = new WeakMap();
/** A look of the run's clock (`Inner.look`): an eviction begun, room on its way, a frame pinned, a frame no page file here can take. */
const LOOK_BEGUN = 1;
const LOOK_ON_WAY = 2;
const LOOK_PINNED = 3;
const LOOK_NO_FILE = 4;
/** How long after a page file refused a frame it is asked again, in ms. */
const REFUSED_MS = 1000;
/** The lent frames looked at in passing, where only frames with nothing to write may go. */
const LENT_LOOKS = 256;
/**
 * The opening of each account that puts out frames for a take that is no space's
 * (`Pages.giveBy`): the first on that thread's opening of the account, or the first with a page
 * file. One without puts out clean frames, which their source makes again.
 *
 * @type {WeakMap<import('./pages.js').Pages, { frames: object, filed: boolean }>}
 */
const givers = new WeakMap();

/**
 * The space at place `place` of `pages`'s account opened on this thread from what its
 * head records (`whereOf`), quiet opened for tickets alone; null where no space is
 * joined there or its head is not made yet.
 *
 * @param {FramesByPlace} options @returns {Frames | null}
 */
const openByPlace = ({ pages, space: place, pageFile = null, debug = false })=>{
    const found = pages.spaceAt(place);
    if (found === null)
    {
        return null;
    }
    const { memory } = pages;
    if (!reaches(memory, found.at + K_AT * 4))
    {
        return null;
    }
    const head = new Int32Array(bufferReaching(memory, found.at + K_AT * 4), found.at, K_AT);
    const count = frameCount(head);
    if (count === 0 || Atomics.load(head, H_SPACE) - 1 !== found.space)
    {
        return null;
    }
    const base = Atomics.load(head, H_BASE) * FRAME_BYTES;
    const tableAt = (Atomics.load(head, H_TABLE) >>> 0) * 4;
    const quietAt = (Atomics.load(head, H_QUIET) >>> 0) * 4;
    const wide = entryBytesFor({ address: memoryKind(memory),
        pagesEnd: (pages.first + pages.count) * PAGE_BYTES - base }) === 8;
    const tableIn = bufferReaching(memory, tableAt + count * (wide ? 8 : 4));
    const table = wide ? new BigInt64Array(tableIn, tableAt, count)
        : new Int32Array(tableIn, tableAt, count);
    const quiet = openQuiet({ memory, at: quietAt, joins: false, identity: pages.identity,
        slots: Atomics.load(new Int32Array(bufferReaching(memory, quietAt + 8), quietAt, 2), 1) });
    try
    {
        return framesOf({ memory, table, at: found.at, nullFrame: Atomics.load(head, H_NULL)
            * FRAME_BYTES, base, pages, quiet, pageFile, prefix: prefixIn(head), debug }, quiet);
    }
    catch (e){
        quiet.close();
        throw e;
    }
};

/**
 * What opens a space by its place alone (`openFrames`'s second form): the account, the
 * place (`Pages.framer`, `Pages.spaceAt`), and this thread's page file and debug, the
 * rest read from the space's head.
 *
 * @typedef {{ pages: import('./pages.js').Pages, space: number,
 *     pageFile?: PageFile | null, debug?: boolean }} FramesByPlace
 */

/**
 * Opens the frames of a virtual space. Every thread that maps, reads or faults
 * opens them the same way over the same memory - or, by its place on the account
 * alone (`{ pages, space, pageFile }`), from what the space's head records: what a
 * thread short of pages does to put out the space's frames (throws where no space is
 * joined at that place).
 *
 * @param {FramesWhere | FramesByPlace} options @returns {Frames}
 */
export function openFrames(options){
    if ('space' in options)
    {
        const frames = openByPlace(options);
        if (frames === null)
        {
            throw new RangeError(`frames: no space at place ${options.space} of the account`);
        }
        return frames;
    }
    return framesOf(options, null);
}

/**
 * A thread's way to put out cold frames of the run's spaces for a take of its own, with no space
 * of its own: through whichever space stands, opened by its place when room is first wanted. One
 * of its own space's is used before it. Answers what ends it (`run.givesRoom`'s).
 *
 * @param {import('./pages.js').Pages} pages @param {PageFile | null} pageFile
 * @returns {() => void}
 */
export function giveOver(pages, pageFile){
    /** @type {Inner | null} */
    let through = null;
    const leave = ()=>{
        through?.open() && through.frames.close();
        through = null;
    };
    pages.giveBy((wanted, run)=>{
        if (through !== null && (!through.open()
            || pages.spaceAt(through.place)?.space !== through.space))
        {
            leave();
        }
        for (let place = 0; through === null && place < pages.spaces; place++)
        {
            const frames = openByPlace({ pages, space: place, pageFile });
            through = frames && /** @type {Inner} */ (inner.get(frames));
        }
        return through === null ? ROOM_ASKED : through.give(wanted, run);
    }, true);
    return ()=>{
        pages.giveBy(null, true);
        leave();
    };
}

/**
 * What a space's frames are opened over, given by its host.
 *
 * @typedef {Object} FramesWhere
 * @property {WebAssembly.Memory} memory  the one memory
 * @property {import('./frame-table.js').FrameTable} table  the frame table, a view of
 *     `memory`, one entry a frame of the space (2^20 at most: 64 GiB)
 * @property {number} at  where the frames' state lies (`framesBytes`), zero when
 *     first opened, outside the pages handed out
 * @property {number} nullFrame  the null frame's place (a frame of the memory never
 *     written), in the terms of `base`
 * @property {number} [base]  the byte of the memory physical 0 lies at, a multiple of
 *     64 KiB: a page `p` is at `p * 65536 - base` in the table's terms
 * @property {import('./pages.js').Pages} pages  the memory's page account
 * @property {import('./quiet.js').Quiet} quiet  the threads that may hold deltas
 * @property {PageFile | null} [pageFile]  this thread's way to the page file; none:
 *     nothing is put out or read back from here (refused, counted)
 * @property {Cache | null} [cache]  this thread's reader of the cache whose bodies the
 *     space's sources name (`FrameSource.body`): a frame mapped onto a body where it
 *     lies, held and let go of through it; none: every frame filled, and the leaves
 *     of lent pages left to an opening given one
 * @property {string} [prefix]  the page file's names for this space's frames
 * @property {number} [most]  the most pages this space's frames may hold, its
 *     host's ceiling for a process it keeps small; none by default (the share alone)
 * @property {boolean | { flags?: { at: number, bit: number }, starts?: 'whole' | 'away',
 *     table?: boolean, most?: number, step?: number }} [window]  the space asks for the run's
 *     window (`createMemory`'s) as
 *     it is made: each of its frames from 0 on then lies at its home there, or is not backed, and
 *     nothing of the space goes from its page while that is so. `flags`: its readers' page flags,
 *     a byte a 4 KiB page of the space from byte `at` of the memory (a multiple of 4), `bit` the
 *     one of a byte's bits that says its page is away: with them a frame may go for want of RAM,
 *     without none does. `starts`: `'away'`, read by the flags from the start (`'whole'` by
 *     default), so a source's frames may be filled later, until `becomeWhole`. `table`: its readers
 *     read the table at every access all the same: its frames have their homes, and all else is as
 *     in any space; in a run with no window they lie at one constant as far as the RAM has the
 *     places free. `most`: the bytes of the space from 0 on that have homes, all the window holds
 *     by default; a frame past them lies outside, by the table. `step`: the memory reaches the
 *     homes of this many bytes at first, and of twice as many each time one past them is mapped
 *     (`windowTopAt`), all by default. What it got is `Frames.window`; an opening after the first
 *     reads it from
 *     the space's head
 * @property {boolean} [debug]  views revoked at `release`, so a use after it throws
 */

/**
 * The frames of a virtual space opened, `opened` the quiet this opening made itself
 * (closed with it), null where its host gave it.
 *
 * @param {FramesWhere} options @param {import('./quiet.js').Quiet | null} opened
 */
function framesOf({ memory, table, at, nullFrame, base = 0, pages, quiet,
    pageFile = null, cache = null, prefix = 'frames/', debug = false, most = Infinity,
    window = false }, opened)
{
    sharedOnly(memory.buffer, 'frames');
    const count = table.length;
    const ram = pages.count;
    if (!(count > 0 && count <= FRAMES_MOST && Number.isInteger(at) && at >= 0 && at % 4 === 0
        && reaches(memory, at + framesBytes({ count, pageCount: ram }))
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
    apart(memory, table, at, framesBytes({ count, pageCount: ram }), pages, quiet);
    const wordsLength = framesBytes({ count, pageCount: ram });
    const words = new Int32Array(bufferReaching(memory, at + wordsLength), at, wordsLength / 4);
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
    const LAYOUT = EPOCH_AT + DETACHED_WORDS;
    const HOMES = LAYOUT + 1;
    const ALTERNATES = HOMES + Math.ceil(count / EXTENT);
    const WINDOW_AT = words.length - WINDOW_WORDS;
    /** When the page file last refused a frame, in ms of every thread's clock; 0 since it took one. */
    const REFUSED_AT = WINDOW_AT - 2 - waitingWords(ram);
    /** The page the look at clean frames goes on from (`cleanClock`). */
    const CLEAN_HAND = REFUSED_AT + 1;
    /**
     * The pages that may hold a clean frame: a bit a page, then a bit a word of them. A bit is set
     * before the frame is there, and cleared by a look that finds none: one too many is a look,
     * one missing would be a frame that never leaves.
     */
    const CLEAN_AT = CLEAN_HAND + 1;
    const CLEAN_ABOVE = CLEAN_AT + Math.ceil(ram / 32);
    /** Page `page` may hold a clean frame. Under the lock. @param {number} page */
    const maybeClean = page=>{
        const index = page - pages.first;
        const word = CLEAN_AT + (index >>> 5);
        const bit = 1 << (index & 31);
        if (index >= 0 && index < ram && (Atomics.load(words, word) & bit) === 0)
        {
            Atomics.or(words, CLEAN_ABOVE + (index >>> 10), 1 << ((index >>> 5) & 31));
            Atomics.or(words, word, bit);
        }
    };
    /** The page guest frame `frame` lies on where it has a home. @param {number} frame */
    const homeOf = frame=>pages.homesAt + frame;
    /** Whether the space has a window, as its head says once it is made: so for its life. */
    let windowed = false;
    /** How many frames, from 0 on, lie at their homes or are not backed: 0 with no window. */
    const homes = ()=>(!windowed || Atomics.load(words, WINDOW_AT + W_STATE) === WINDOW_LEFT ? 0
        : Atomics.load(words, WINDOW_AT + W_FRAMES));
    /**
     * Whether the memory reaches the homes of the first `frames` frames of the window, grown to
     * them where it does not; the top said after, as far as the memory is by then: a plain access
     * below it never traps. Others keep out of the homes from here on, and of some past them.
     *
     * @param {number} frames
     */
    const topOver = frames=>{
        pages.homesFor(frames + homesAhead(pages));
        let was = Atomics.load(words, WINDOW_AT + W_TOP);
        if (was >= frames)
        {
            return true;
        }
        if (!pages.reach(homeOf(frames)))
        {
            return false;
        }
        const top = Math.min(Atomics.load(words, WINDOW_AT + W_FRAMES),
            Math.floor(lengthOf(memory) / PAGE_BYTES) - homeOf(0));
        while (was < top)
        {
            const now = Atomics.compareExchange(words, WINDOW_AT + W_TOP, was, top);
            was = now === was ? top : now;
        }
        return true;
    };
    /** The views `windowViews` made last, and the top they reach. @type {WindowViews | null} */
    let viewsMade = null;
    let viewsTop = 0;
    /** Whether every section entered before the window's last rise has ended. */
    const windowRead = ()=>{
        const ticket = Atomics.load(words, WINDOW_AT + W_TICKET);
        return ticket === NOBODY || (ticket > 0 && quiet.passed(ticket));
    };
    /** Whether a thread may read the window by plain accesses: then nothing of the space may go. */
    const windowWhole = ()=>homes() > 0
        && (Atomics.load(words, WINDOW_AT + W_STATE) === WINDOW_WHOLE || !windowRead());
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
     * @param {(page: number, recover: boolean, ending: boolean) => void | boolean} each
     * @param {boolean} [recover] @param {boolean} [ending]
     */
    const eachWaiting = (each, recover = false, ending = false)=>{
        let done = true;
        for (let above = 0; above < WAITING_ABOVE; above++)
        {
            for (let its = Atomics.load(words, WAITING_WORDS_AT + above); its !== 0; its &= its - 1)
            {
                const w = above * 32 + 31 - Math.clz32(its & -its);
                for (let bits = Atomics.load(words, WAITING_AT + w); bits !== 0; bits &= bits - 1)
                {
                    const page = pages.first + w * 32 + 31 - Math.clz32(bits & -bits);
                    if (each(page, recover, ending) === false)
                    {
                        done = false;
                    }
                }
            }
        }
        return done;
    };
    /**
     * The account's pages the frames' state and table lie in: each taken and
     * placed (the account's PLACED word, not a frame's page), recorded by no
     * frame of this space - so the clock, a room made, a repair and a discard,
     * which walk only the pages a frame records, never touch one - or refused,
     * the page named. Never given back here: the host's, once the space ended.
     */
    for (const [name, from, length] of /** @type {[string, number, number][]} */ ([
        ['the frames\' state', at, framesBytes({ count, pageCount: ram })],
        ['the frame table', isBufferOf(memory, table.buffer)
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
    // Where its parts lie, recorded for an opening by its place: every opening the same.
    const recorded = whereOf(table.byteOffset, nullFrame, base, quiet.at, prefix);
    if (Atomics.load(words, H_COUNT) === 0)
    {
        makeHead(words, pages, most === Infinity ? 0 : most, count, at, recorded, window);
    }
    const said = frameCount(words);
    if (said !== count)
    {
        throw new RangeError(`frames: the state at ${at} is of ${said} frames, not ${count}`);
    }
    recorded.forEach((word, k)=>{
        if (Atomics.load(words, H_TABLE + k) !== word)
        {
            throw new RangeError(`frames: the space at ${at} records ${['its table',
                'its null frame', 'its base', 'quiet\'s words'][k] ?? 'the prefix of its names'}`
                + ' otherwise than this opening is given: every opening of a space says the'
                + ' same, as any thread opens it by what its head records');
        }
    });
    windowed = Atomics.load(words, WINDOW_AT + W_FRAMES) !== 0;
    const awayBit = Atomics.load(words, WINDOW_AT + W_BIT);
    /** Whether its readers read the table at every access: a home is where a frame lies best. */
    const byTable = awayBit === BY_TABLE;
    /**
     * Without a window, where the first frame of a space that reads the table lies best: a quarter
     * of the RAM up, so the cache and the other spaces, who take the lowest, meet it last. Below 0
     * for any other space.
     */
    const oneHome = byTable && Atomics.load(words, WINDOW_AT + W_FRAMES) === 0
        ? pages.first + Math.floor(pages.count / 4) : -1;
    /** The page flags of the window's readers, four words a frame. @type {Int32Array | null} */
    const pageFlags = awayBit === 0 || byTable ? null
        : new Int32Array(bufferReaching(memory, flagsEnd(words, WINDOW_AT)),
            (Atomics.load(words, WINDOW_AT + W_FLAGS) >>> 0) * 4,
            Atomics.load(words, WINDOW_AT + W_FRAMES) * FRAME_FLAGS);
    // Its word on the account, one more than its place: recorded before the count.
    const space = Atomics.load(words, H_SPACE) - 1;
    /** Its place on the account, which its frames' pages name (`Pages.framer`). */
    const place = space % pages.spaces;
    /** The page word of a frame of this space (`framedBy`). */
    const framed = framedBy(place);
    // A table of another memory: the state's count read through the table's
    // buffer is not the count just said. (One of the same layout holding the
    // same count there passes: a check, not a proof.)
    if (!isBufferOf(memory, table.buffer) && (at + 4 * (H_COUNT + 1) > table.buffer.byteLength
        || frameCount(new Int32Array(table.buffer, at, H_COUNT + 1)) !== count))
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
    /** Unpublished reads still taken by this opening. Only its next locked
     * section rolls them back. A fenced reader leaves them to ordinary gone.
     * @type {(() => void) | null} */
    let rollback = null;
    /** Its fence, then whether this opening was closed: every call's first. */
    const validate = ()=>{
        identity.check();
        if (closed)
        {
            throw new Error('frames: this opening is closed');
        }
    };
    const check = ()=>{
        validate();
        if (rollback !== null)
        {
            locked(()=>{});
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
     * words, and from the start the head's, as `wake` and `waitFor` meet them there, and the
     * account's own.
     */
    let all = new Int32Array(bufferReaching(memory, Math.max(at + wordsLength,
        pages.at + pagesAccountBytes({ count: pages.count, spaces: pages.spaces }))));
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
    /** Invalidate work on the old backing under the lock. @param {number} frame */
    const advanceGeneration = frame=>{
        return Atomics.add(all, fw(frame, F_GEN), 1);
    };
    /** Frame `frame`'s page. @param {number} frame */
    const pageOf = frame=>get(frame, F_PAGE) & PAGE_MASK;
    /** Frame `frame` on page `page` from now on, its `MOVED` kept. @param {number} frame @param {number} page */
    const setPage = (frame, page)=>{
        clean(get(frame, F_STATE)) && page !== NO_PAGE && maybeClean(page);
        put(frame, F_PAGE, page | (get(frame, F_PAGE) & MOVED));
    };
    /** Frame `frame` said moved or not (`MOVED`), its page kept. @param {number} frame @param {boolean} moved */
    const markMoved = (frame, moved)=>{
        put(frame, F_PAGE, pageOf(frame) | (moved ? MOVED : 0));
    };
    /** Whether state `state` is of a frame made from its source, not written: clean. @param {number} state */
    const clean = state=>(state & (SOURCE | DIRTY)) === SOURCE;
    /**
     * Whether a frame in state `state` counts in the commit charge: backed, and able to
     * hold bytes that are its program's alone. A clean frame not made its own is not:
     * its source makes it again, as a system charges no commit for a file's clean pages.
     *
     * @param {number} state
     */
    const charged = state=>(state & KIND) !== FREE && (state & (SOURCE | DIRTY | OWN)) !== SOURCE;
    /** Whether a frame in state `state` is backed and not charged. @param {number} state */
    const uncharged = state=>(state & KIND) !== FREE && !charged(state);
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
        if ((state & KIND) === RESIDENT && clean(state))
        {
            maybeClean(pageOf(frame));
        }
        const was = Atomics.exchange(all, index, state);
        const changed = state ^ was;
        // Pins alone, at every lend made and done: its kind counted as it was, and its flags and
        // charge untouched.
        if ((changed & (PIN - 1)) === 0)
        {
            Atomics.add(words, H_PINS, (state >>> PIN_SHIFT) - (was >>> PIN_SHIFT));
            const first = (state >= PIN ? 1 : 0) - (was >= PIN ? 1 : 0);
            if (first !== 0)
            {
                Atomics.add(words, H_PINNED, first);
                const takeable = takeableNow(state) - takeableNow(was);
                takeable !== 0 && Atomics.add(words, H_TAKEABLE, takeable);
            }
            wake(all, index, HEAD + H_SLEEPS);
            return;
        }
        // The negative FREE count already counts all backed frames. Aliases
        // take no new header word, preserving the existing memory layout.
        if ((was & KIND) !== ALIAS)
        {
            Atomics.sub(words, K_AT + (was & KIND), 1);
        }
        if ((state & KIND) !== ALIAS)
        {
            Atomics.add(words, K_AT + (state & KIND), 1);
        }
        // Changing only the kind of a clean unpinned frame preserves
        // its charge, offer and pins. Wake any waiter on its old state.
        if ((state & ~KIND) === SOURCE && (was & ~KIND) === SOURCE)
        {
            wake(all, index, HEAD + H_SLEEPS);
            return;
        }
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
        // Its charge given back as it no longer counts; one that comes to count was
        // charged by its caller first (`backFrames`, `chargeFor`).
        // A pin changes neither: looked at only where the kind or a flag changed.
        if (((state ^ was) & (PIN - 1)) !== 0)
        {
            if (charged(was) && !charged(state))
            {
                pages.uncommit(space, 1);
            }
            const unchargedNow = (uncharged(state) ? 1 : 0) - (uncharged(was) ? 1 : 0);
            if (unchargedNow !== 0)
            {
                Atomics.add(words, H_UNCHARGED, unchargedNow);
            }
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
    /** @param {number} page @param {number} frame */
    const own = (page, frame)=>{
        const owner = frame + 1;
        const was = Atomics.exchange(words, pw(page, P_OWNER), owner);
        const held = Number(owner > 0) - Number(was > 0);
        if (held !== 0)
        {
            pages.hold(space, held);
        }
    };
    // Take the page back into this opening before removing its last record.
    // Once the account can reuse it there is nothing left for repair to return.
    /** @param {number} page */
    const retakeFrame = page=>{
        if (!pages.unframe(page, place, true))
        {
            throw new Error('frames: a resident page lost its placement');
        }
    };
    /** @param {number} page */
    const physicalOf = page=>page * FRAME_BYTES - base;
    /** The memory's bytes, as far as the frames last needed them (`viewReaching`). */
    let memoryBytes = new Uint8Array(bufferTo(memory, 0));
    /** The bytes as far as `end`, the view kept. @param {number} end */
    const bytesTo = end=>(memoryBytes = viewReaching(memoryBytes, memory, end));
    /** @param {number} page */
    const bytesOfPage = page=>bytesTo((page + 1) * FRAME_BYTES).subarray(page * FRAME_BYTES,
        (page + 1) * FRAME_BYTES);
    /**
     * The page file's three calls for a frame, by numbers where it takes them.
     *
     * @param {number} frame @param {number} generation @param {number} page
     */
    const evictToFile = (frame, generation, page)=>{
        const file = /** @type {PageFile} */ (pageFile);
        return file.byFrame ? file.byFrame.evict(prefix, frame, generation >>> 0,
            page * FRAME_BYTES, FRAME_BYTES)
            : file.evict(frameName(prefix, frame, generation), bytesOfPage(page));
    };
    /** @param {number} frame @param {number} generation @param {number} page */
    const restoreFromFile = (frame, generation, page)=>{
        const file = /** @type {PageFile} */ (pageFile);
        return file.byFrame ? file.byFrame.restore(prefix, frame, generation >>> 0,
            page * FRAME_BYTES, FRAME_BYTES)
            : file.restore(frameName(prefix, frame, generation), bytesOfPage(page));
    };
    /** @param {number} frame @param {number} generation */
    const dropFromFile = (frame, generation)=>{
        const file = /** @type {PageFile} */ (pageFile);
        return file.byFrame ? file.byFrame.drop(prefix, frame, generation >>> 0)
            : file.drop(frameName(prefix, frame, generation));
    };
    /**
     * The copies of frames let go of dropped, counted where this thread has no page file.
     *
     * @param {number[]} dropped  each frame and its generation, in turn
     */
    const dropAll = dropped=>{
        for (let i = 0; i < dropped.length; i += 2)
        {
            if (pageFile === null)
            {
                count1('undropped');
            }
            else
            {
                dropFromFile(dropped[i], dropped[i + 1]);
            }
        }
    };

    // Held around a few stores of one frame's words and entries: never over a wait,
    // the disk or a scan. A spin with no pause: the holder only stores words. A
    // holder fenced or gone is repaired on the way as its `gone` would (`goneOf`),
    // a live one past the bound is `LockHeld` (`lockOwned`).
    const lock = ()=>{
        validate();
        lockOwned(words, H_LOCK, identity, goneOf, 'frames');
    };
    /** Whether the section under way edited the table: its word odd, till the lock is let go of. */
    let edited = false;
    // Mark the whole edit, including the seam on the frame before it.
    const changing = ()=>{
        if (!edited && !(Atomics.load(words, LAYOUT) & 1))
        {
            Atomics.add(words, LAYOUT, 1);
        }
        edited = true;
    };
    const unlock = ()=>{
        // Nobody edits but under the lock: the word is read by whoever edited, or broke the lock
        // of one that may have.
        if (edited)
        {
            edited = false;
            Atomics.add(words, LAYOUT, 1);
        }
        unlockOwned(words, H_LOCK, identity);
    };
    /**
     * `work(a)` under the frames' lock taken for a repair of `holder`: passed straight
     * from it where it holds it (`lockForRepair`), counted as a lock broken.
     *
     * @template T @param {number} holder @param {(a: any) => T} work @param {any} a
     * @returns {T}
     */
    const lockedFor = (holder, work, a)=>locked(work, a, undefined, undefined, undefined,
        undefined, holder);
    /**
     * `work(a, b, c, d)` under the frames' lock, let go of however it ends: the one way the
     * lock is held (`tools`' check refuses a bare `lock()` past this). A hot section
     * passes what it needs as arguments to a function made once, so a call makes no
     * closure.
     *
     * @template T @param {(a: any, b: any, c: any, d: any) => T} work @param {any} [a]
     * @param {any} [b] @param {any} [c] @param {any} [d]
     * @param {T} [busy] where supplied, return this on contention without waiting
     * @param {number} [holder] a thread fenced or gone this takes the lock for a repair
     *     of (`lockForRepair`), counted as a lock broken where it held it
     * @param {boolean} [editing] the caller may write the table directly
     * @returns {T}
     */
    const locked = (work, a, b, c, d, busy, holder, editing = false)=>{
        if (holder !== undefined)
        {
            validate();
            if (lockForRepair(words, H_LOCK, identity, holder, goneOf, 'frames'))
            {
                count1('locksBroken');
            }
            // Broken: whoever had it may have ended in the middle of an edit.
            edited = (Atomics.load(words, LAYOUT) & 1) !== 0;
        }
        else if (busy === undefined)
        {
            lock();
        }
        else
        {
            validate();
            if (Atomics.compareExchange(words, H_LOCK, 0, id) !== 0)
            {
                return busy;
            }
        }
        try
        {
            if (rollback !== null)
            {
                rollback();
                rollback = null;
            }
            if (editing)
            {
                changing();
            }
            return work(a, b, c, d);
        }
        finally
        {
            unlock();
        }
    };

    // A binding spans spaces. Hold the account's binding word before
    // locking a frame space, never the reverse. Only repair can re-enter
    // this guard, when taking a frame lock left by a dead opening.
    const guard = pages.at / 4 + BINDING_LOCK;
    const journalAt = pages.at / 4 + bindingJournal(pages.spaces);
    /**
     * @template T
     * @param {(...args: any[]) => T} work @param {any} [a] @param {any} [b]
     * @param {any} [c] @param {any} [d]
     * @returns {T}
     */
    const coordinated = (work, a, b, c, d)=>{
        if (work === recoverOpening)
        {
            // Let lockedFor break the dead holder's lock before running rollback.
            // Taking it through check here would re-enter this same repair.
            validate();
            if (Atomics.load(all, guard) === id)
            {
                return work(a, b, c, d);
            }
        }
        else
        {
            check();
        }
        lockOwned(all, guard, identity, null, 'frame bindings');
        return guarded(work, a, b, c, d);
    };
    /** Run after either a blocking or a single-attempt acquisition.
     * @type {typeof coordinated} */
    const guarded = (work, a, b, c, d)=>{
        const began = pages.lookIn();
        try
        {
            const journal = Atomics.load(all, journalAt);
            if (journal < 0)
            {
                const target = Atomics.load(all, journalAt + 1);
                const peer = otherAt(Math.abs(target) - 1);
                if (!peer)
                {
                    throw new Error('frames: a pending wait lost its space');
                }
                peer.resumeWait(pages.first - journal - 1, target < 0);
                Atomics.store(all, journalAt, 0);
            }
            else if (journal > 0)
            {
                pages.returnShared(null, forgetTickets);
            }
            return work(a, b, c, d);
        }
        finally
        {
            unlockOwned(all, guard, identity);
            began && pages.lookOut();
        }
    };

    /** @param {number} frame @param {number} page @param {number} [bits] */
    const writeEntry = (frame, page, bits = 0)=>{
        changing();
        // On a page other than its home it is away too: only the table says where it lies.
        const away = pageFlags !== null && frame < homes()
            && Atomics.load(words, WINDOW_AT + W_STATE) === WINDOW_AWAY
            && ((bits & (FRAME_OUT | FRAME_TRIMMED)) !== 0
                || (page >= 0 && page !== physicalOf(homeOf(frame))));
        if (away)
        {
            flagAway(frame, true);
        }
        mapFrame(table, nullFrame, frame, page, bits);
        // There again, or no frame: its reader finds the bytes, or what its host says of the page.
        if (!away && pageFlags !== null && frame * FRAME_FLAGS < pageFlags.length)
        {
            flagAway(frame, false);
        }
    };
    /**
     * The pages of frame `frame` said away to the window's readers, or there: before its entry
     * says so, or after.
     *
     * @param {number} frame @param {boolean} away
     */
    const flagAway = (frame, away)=>{
        const flags = /** @type {Int32Array} */ (pageFlags);
        const mask = Math.imul(awayBit, 0x01010101);
        for (let k = frame * FRAME_FLAGS, end = k + FRAME_FLAGS; k < end; k++)
        {
            if (away)
            {
                Atomics.or(flags, k, mask);
            }
            else if ((Atomics.load(flags, k) & mask) !== 0)
            {
                Atomics.and(flags, k, ~mask);
            }
        }
    };
    /** @param {number} frame @param {number} page @param {number} bits */
    const mapTo = (frame, page, bits)=>{
        writeEntry(frame, physicalOf(page), bits);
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
    const queueGive = page=>{
        // Its ticket first, its record last: a thread that ends between leaves the
        // page recorded either way (`repair`).
        Atomics.store(words, pw(page, P_GIVE), quiet.ticket());
        waiting(page);
        Atomics.add(words, H_GIVING, 1);
    };
    /** @param {number} page */
    const giveWhenQuiet = page=>{
        queueGive(page);
        own(page, -1);
    };
    /**
     * Frame `frame` mapped onto page `page` of a body of the cache that `hold` holds
     * (`Reader.lend`), from the frame being filled: the space holds a body's record once
     * while any frame of it maps the body's page or its leave waits, so where it holds it
     * already, true - the caller lets `hold` go - and a leave waiting is called off.
     * Null, nothing changed, where the page is held as another record's. Under the lock.
     *
     * @param {number} frame @param {number} page @param {number} hold
     */
    const lendTo = (frame, page, hold)=>{
        const lent = Atomics.load(words, pw(page, P_LENT));
        const held = lent !== 0;
        if (held && Atomics.load(words, pw(page, P_STAMP)) !== hold)
        {
            return null;
        }
        if (lent < 0)
        {
            Atomics.sub(words, H_LEAVING, 1);
        }
        if (!held)
        {
            Atomics.store(words, H_TRANSFER_PAGE, page);
        }
        Atomics.store(words, pw(page, P_STAMP), hold);
        Atomics.store(words, pw(page, P_LENT), lent < 0 ? 1 : lent + 1);
        finishFirstLend(true);
        setPage(frame, page);
        mapTo(frame, page, frameBits(table, frame) & FRAME_CLOSED);
        setState(frame, (stateOf(frame) & ~KIND) | LENT);
        advanceGeneration(frame);
        count1('lent');
        return held;
    };
    /**
     * A first candidate can lend but cannot settle another index's leaves.
     * Only the page's lend word commits the choice of index.
     * @param {boolean} [candidate]
     */
    const cacheIsTheSpaces = (candidate = false)=>{
        if (!holds || cache?.shared !== holds.index.place || cache.shared.memory !== memory
            || cache.canUnlend?.() === false)
        {
            return false;
        }
        const high = Atomics.load(words, H_CACHE_HIGH);
        const root = cache.shared.root;
        return (candidate && high <= 0) || (high === Math.floor(root / 2 ** 32) + 1
            && Atomics.load(words, H_CACHE_LOW) === (root | 0));
    };
    /** @param {boolean} committed */
    const finishFirstLend = committed=>{
        const high = Atomics.load(words, H_CACHE_HIGH);
        if (high < 0)
        {
            Atomics.store(words, H_CACHE_HIGH, committed ? -high : 0);
        }
    };
    // Heads are larger than 4 KiB and disjoint, so their starting 4 KiB blocks
    // are distinct throughout this memory, including above 4 GiB.
    const transferOwner = Math.floor(at / 4096) + 1;
    const holds = cache?.frameHolds;
    /**
     * A transfer prepared before claiming its stripe. Recovery can run even on an
     * opening without a reader, using the index the space recorded before the claim.
     * @param {ReturnType<typeof viewIndex>} index @param {number} hold
     */
    const startTransfer = (index, hold)=>{
        Atomics.store(words, H_TRANSFER_PAGE, NO_PAGE);
        if (Atomics.load(words, H_CACHE_HIGH) === 0)
        {
            const { root } = index.place;
            Atomics.store(words, H_CACHE_LOW, root | 0);
            Atomics.store(words, H_CACHE_HIGH, -(Math.floor(root / 2 ** 32) + 1));
        }
        Atomics.store(words, H_TRANSFER, hold + 1);
        if (!index.claimTransfer(hold, transferOwner))
        {
            Atomics.store(words, H_TRANSFER, 0);
            finishFirstLend(false);
            return false;
        }
        return true;
    };
    const repairTransfer = ()=>{
        const hold = Atomics.load(words, H_TRANSFER) - 1;
        if (hold < 0 && Atomics.load(words, H_CACHE_HIGH) >= 0)
        {
            return;
        }
        const page = Atomics.load(words, H_TRANSFER_PAGE);
        const keep = page !== NO_PAGE && Atomics.load(words, pw(page, P_LENT)) !== 0;
        if (hold >= 0)
        {
            const root = (Math.abs(Atomics.load(words, H_CACHE_HIGH)) - 1) * 2 ** 32
                + (Atomics.load(words, H_CACHE_LOW) >>> 0);
            viewIndex({ memory, root }).finishTransfer(hold, transferOwner, keep);
            Atomics.store(words, H_TRANSFER, 0);
        }
        finishFirstLend(keep);
    };
    /**
     * Lent frame `frame` let go of its page, its entry unmapped or put out by the caller:
     * where it was the space's last frame on the page, the body's record left once no
     * thread holds a delta that led to it (`leaveQuiet`). Under the lock.
     *
     * @param {number} frame
     */
    const unlendFrame = frame=>{
        const page = pageOf(frame);
        advanceGeneration(frame);
        const lent = Atomics.load(words, pw(page, P_LENT));
        if (lent !== 1)
        {
            Atomics.store(words, pw(page, P_LENT), lent - 1);
            return;
        }
        queueLeave(page);
    };
    /** @param {number} page */
    const queueLeave = page=>{
        Atomics.store(words, pw(page, P_LENT), -quiet.ticket());
        Atomics.add(words, H_LEAVING, 1);
        waiting(page);
    };
    /** @param {number} lent */
    const leaveDue = lent=>lent < 0 && quiet.passed(-lent);

    // The frames `[from, from + length)` lies in, left here by `rangeOf`: no array
    // made for a pin or a view.
    let rangeFirst = 0;
    const spaceBytes = count * FRAME_BYTES;
    let rangeCount = 0;
    /** @param {number} from @param {number} length */
    const rangeOf = (from, length)=>{
        live();
        whole('frames', 'an address', from);
        whole('frames', 'a length', length, 1);
        const last = from + length - 1;
        if (last >= spaceBytes)
        {
            throw new RangeError(`frames: ${length} bytes at ${from} in a space of ${count}`
                + ' frames');
        }
        // No division below 4 GiB: its quotient, not whole, is a number made.
        rangeFirst = from <= 0xffffffff ? from >>> 16 : Math.floor(from / FRAME_BYTES);
        rangeCount = (last <= 0xffffffff ? last >>> 16 : Math.floor(last / FRAME_BYTES))
            - rangeFirst + 1;
    };

    // takeFor only observes the ceiling. Another opening can publish
    // while these pages are private, so check again under the frame lock.
    /** @param {number} size */
    const fits = size=>{
        const ceiling = Atomics.load(words, H_MOST);
        return !ceiling || pages.heldBy(space) + size <= ceiling;
    };

    /**
     * The window's state raised to `state`, with the ticket its readers' sections are waited by,
     * taken after the state is stored: who enters later reads it. One whose thread ended between
     * is given its ticket by the next. Under the lock; made once.
     *
     * @param {number} state
     */
    const raiseWindow = state=>{
        if (Atomics.load(words, WINDOW_AT + W_STATE) < state)
        {
            Atomics.store(words, WINDOW_AT + W_TICKET, -1);
            Atomics.store(words, WINDOW_AT + W_STATE, state);
        }
        if (Atomics.load(words, WINDOW_AT + W_TICKET) < 0)
        {
            Atomics.store(words, WINDOW_AT + W_TICKET, quiet.ticket());
        }
    };
    /**
     * Whether a frame of the space may go now for want of RAM: one with a window has its readers
     * told first, once and for good, and waits for those inside. Never where they have no flags.
     */
    const mayGo = ()=>{
        if (!windowWhole())
        {
            return true;
        }
        // Nor where no thread has a page file to put one out to and it cannot be moved.
        if (awayBit === 0 || !(pages.filed() || pages.movesAside()))
        {
            return false;
        }
        locked(raiseWindow, WINDOW_AWAY);
        return windowRead();
    };
    /**
     * After `mayGo` said no: whether it will say yes, its readers told and some inside then. Not
     * asked of them again, as the last may have left since.
     */
    const goingSoon = ()=>Atomics.load(words, WINDOW_AT + W_STATE) === WINDOW_AWAY;
    /**
     * Whether every reader of the window knows its state, waited for a slice of theirs where this
     * thread may wait.
     */
    const readersKnow = ()=>{
        for (const until = performance.now() + WINDOW_LEFT_MS; !windowRead();)
        {
            if (!mayBlock() || performance.now() >= until)
            {
                return false;
            }
            waitFor(words, WINDOW_AT + W_STATE, Atomics.load(words, WINDOW_AT + W_STATE), -1,
                performance.now() + SETTLE_MS, 0);
        }
        return true;
    };
    /**
     * The state word back to `WINDOW_WHOLE` where no frame of the window is away (`becomeWhole`),
     * those only trimmed said there again. Under the lock; made once.
     */
    const gatherWindow = ()=>{
        const end = homes();
        const there = (/** @type {number} */ frame)=>{
            const kind = stateOf(frame) & KIND;
            return kind === FREE || ((kind === RESIDENT || kind === ALIAS)
                && pageOf(frame) === homeOf(frame));
        };
        for (let frame = 0; frame < end; frame++)
        {
            if (fw(frame, F_STATE) < 0)
            {
                frame = ((frame >>> CHUNK_SHIFT) + 1) * CHUNK_FRAMES - 1;
            }
            else if (!there(frame))
            {
                return false;
            }
            else if ((frameBits(table, frame) & FRAME_TRIMMED) !== 0)
            {
                remap(frame, 0);
            }
        }
        // Readers by the flags are right in it too: nobody is waited for.
        Atomics.store(words, WINDOW_AT + W_TICKET, NOBODY);
        Atomics.store(words, WINDOW_AT + W_STATE, WINDOW_WHOLE);
        return true;
    };
    /**
     * The frames of the window paged out, where they are all that is away, `few` of them at the
     * most and the RAM has that many pages free and as many more as a program soon asks: null
     * otherwise. Under the lock.
     *
     * @param {number} few @returns {number[] | null}
     */
    const outAlone = few=>{
        const end = homes();
        const out = [];
        for (let frame = 0; frame < end; frame++)
        {
            if (fw(frame, F_STATE) < 0)
            {
                frame = ((frame >>> CHUNK_SHIFT) + 1) * CHUNK_FRAMES - 1;
                continue;
            }
            const kind = stateOf(frame) & KIND;
            if (kind === FREE || ((kind === RESIDENT || kind === ALIAS)
                && pageOf(frame) === homeOf(frame)))
            {
                continue;
            }
            if (kind !== ON_DISK || out.push(frame) > few)
            {
                return null;
            }
        }
        return pages.free() >= out.length + BROUGHT_SPARE ? out : null;
    };
    /** Whether the last `takeFor` stopped at a home that comes free by itself, not for want of RAM. */
    let homeBusy = false;
    /** Whether the home it stopped at is another's for as long as that one likes: a page shared. */
    let homeLost = false;
    /**
     * A frame of the window may lie on another page than its home: its readers told to test its
     * pages' flags, or, where they have none, the window given up for good. Whether every section
     * entered before that has ended, so it may now. Asked again till it is so.
     */
    const mayStray = ()=>{
        locked(raiseWindow, awayBit === 0 ? WINDOW_LEFT : WINDOW_AWAY);
        const passed = windowRead();
        homeBusy ||= !passed;
        return passed;
    };
    /**
     * `mayStray` in the step that lays a frame on another page than its home: what it said before
     * is no more true where the window was called whole since (`gatherWindow`), which looks at the
     * frames that lie somewhere by then. Under the lock.
     */
    const mayStrayNow = ()=>{
        raiseWindow(awayBit === 0 ? WINDOW_LEFT : WINDOW_AWAY);
        return windowRead();
    };
    /**
     * Whether each of `got`, for the frames from `first` on, is its frame's home or may be laid
     * there all the same (`mayStrayNow`). Under the lock.
     *
     * @param {number} first @param {{ page: number }[]} got
     */
    const mayLie = (first, got)=>{
        if (byTable || first >= homes())
        {
            return true;
        }
        for (let k = 0; k < got.length; k++)
        {
            const frame = first + k;
            if (frame < homes() && got[k].page !== homeOf(frame))
            {
                return mayStrayNow();
            }
        }
        return true;
    };
    /**
     * Home `page`, given back by its frame and waiting for quiet, taken again for it: no page
     * but that frame's lies there, and a thread that reads memory its program freed reads what
     * the program put there since. Not one still written to the disk. Under the lock; made once.
     *
     * @param {number} page
     */
    const takeHomeBack = page=>{
        if (Atomics.load(words, pw(page, P_OWNER)) !== 0 || pages.framer(page) !== place
            || !(Atomics.load(words, pw(page, P_GIVE)) > 0))
        {
            return false;
        }
        retakeFrame(page);
        Atomics.store(words, pw(page, P_GIVE), 0);
        Atomics.sub(words, H_GIVING, 1);
        waitsNoMore(page);
        return true;
    };
    /**
     * The frame of this space that lies astray on page `page`, another's home, put out for that
     * one: whether it is on its way. Under the lock; made once.
     *
     * @param {number} page
     */
    const evictStray = page=>{
        const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
        return frame >= 0 && pages.framer(page) === place && page !== homeOf(frame)
            && (flagless(frame) === EVICTING || beginEvict(frame));
    };
    /**
     * The frames astray, whoever laid them, looked at till they are at home (`goHome`), and how
     * many were ever laid so when this opening last went over all.
     *
     * @type {Set<number>}
     */
    const strays = new Set();
    let straysSeen = 0;
    /** The frames astray found by a walk of those mapped: once for each time more were laid so. */
    const findStrays = ()=>{
        straysSeen = Atomics.load(words, WINDOW_AT + W_STRAYED);
        for (let frame = 0, end = homes(); frame < end; frame++)
        {
            if (fw(frame, F_STATE) < 0)
            {
                frame = ((frame >>> CHUNK_SHIFT) + 1) * CHUNK_FRAMES - 1;
            }
            else if ((stateOf(frame) & KIND) === RESIDENT && pageOf(frame) !== homeOf(frame))
            {
                strays.add(frame);
            }
        }
    };
    /**
     * The frames in the RAM and not at their homes, by who has the home now: another frame, the
     * cache, a page placed for good (a ring, a table) and under what name, one taken and not said
     * what for, nobody.
     */
    const awayBy = ()=>{
        const by = { frames: 0, cache: 0, placed: 0, taken: 0, free: 0 };
        /** Of the placed, by the name each was placed under, '' for none. @type {Record<string, number>} */
        const names = {};
        for (let frame = 0, end = homes(); frame < end; frame++)
        {
            const kind = stateOf(frame) & KIND;
            const home = homeOf(frame);
            if (kind === RESIDENT && pageOf(frame) !== home)
            {
                const held = pages.holderOf(home);
                by[held.by]++;
                if (held.by === 'placed')
                {
                    names[held.name ?? ''] = (names[held.name ?? ''] ?? 0) + 1;
                }
            }
        }
        return { ...by, names };
    };
    /** Of those, the ones unmapped for the move, waiting for quiet. @type {Set<number>} */
    const homeward = new Set();
    let strayedAt = 0;
    /** When a home is asked of the cache again, and how long after the last time: one for all. */
    let asksAt = 0;
    let askWait = 0;
    /**
     * Whether so few are astray that the window may soon be whole again: that is worth a body of
     * the cache's. Of hundreds one more at home gains nothing but its own reads.
     */
    const nearlyWhole = ()=>strays.size <= STRAYS_AT_ONCE;
    /**
     * Whether the RAM has pages to spare. Short of them a frame stays where it is, read by the
     * table: what the cache would move for it has nowhere to go.
     */
    const roomToMove = ()=>pages.free() > Math.min(BROUGHT_SPARE, ram >>> 5);
    /**
     * A few frames astray whose homes are free again moved there: unmapped as one put out is, and
     * copied once no thread can be reading it. A page of the cache's there is asked for.
     */
    const goHome = ()=>{
        for (const frame of homeward)
        {
            if (flagless(frame) !== EVICTING)
            {
                homeward.delete(frame);
            }
            else if (quiet.passed(get(frame, F_TICKET)))
            {
                homeward.delete(frame);
                const home = pages.takeHome(homeOf(frame));
                if (home !== null && !locked(moveTo, frame, home.page))
                {
                    pages.give(home.page);
                }
                else if (home !== null)
                {
                    count1('wentHome');
                }
            }
        }
        const now = performance.now();
        if (homeward.size > 0 || now - strayedAt < STRAY_MS)
        {
            return;
        }
        strayedAt = now;
        const run = pages.run();
        Atomics.load(words, WINDOW_AT + W_STRAYED) !== straysSeen && findStrays();
        let looks = strays.size;
        for (const frame of strays)
        {
            if (looks-- === 0 || homeward.size >= STRAYS_AT_ONCE)
            {
                break;
            }
            const home = homeOf(frame);
            strays.delete(frame);
            if (homes() === 0 || (stateOf(frame) & KIND) !== RESIDENT || pageOf(frame) === home)
            {
                continue;
            }
            // Behind the others for the next look.
            strays.add(frame);
            // One moved out of the way of a run being made would come back into it.
            if (run !== null && run.page >= 0 && home >= run.page && home < run.page + run.length)
            {
                continue;
            }
            if (!pages.taken(home) && locked(leaveForMove, frame))
            {
                homeward.add(frame);
                askWait = 0;
                asksAt = 0;
            }
            else if (pages.movable(home))
            {
                // Each ask has the keeper look through what it holds: a program of hundreds of
                // such frames in a full RAM had its thread do that alone.
                if (now >= asksAt && (nearlyWhole() || roomToMove()))
                {
                    pages.clearHomes(home, 1, 0, !nearlyWhole());
                    // Not known yet where the keeper is another thread's: seen at the next look.
                    if (pages.taken(home))
                    {
                        askWait = Math.min(ASK_MOST_MS, 2 * Math.max(STRAY_MS, askWait));
                        asksAt = now + askWait;
                    }
                }
            }
            else
            {
                // Another astray there: two in each other's homes would stay so.
                locked(evictStray, home);
            }
        }
    };
    /**
     * Frame `frame` unmapped for its move to another page. Under the lock; made once.
     *
     * @param {number} frame
     */
    const leaveForMove = frame=>{
        if (flagless(frame) !== RESIDENT || windowWhole())
        {
            return false;
        }
        writeEntry(frame, -1, FRAME_OUT | (frameBits(table, frame) & FRAME_CLOSED));
        put(frame, F_TICKET, quiet.ticket());
        kindTo(frame, EVICTING);
        waiting(pageOf(frame));
        return true;
    };
    /**
     * Frame `frame`, unmapped and read by nobody, copied to page `to`, taken for it, and mapped
     * there. False where it was touched meanwhile. Under the lock; made once.
     *
     * @param {number} frame @param {number} to
     */
    const moveTo = (frame, to)=>{
        const was = pageOf(frame);
        if (flagless(frame) !== EVICTING || !quiet.passed(get(frame, F_TICKET)))
        {
            return false;
        }
        // The page moved to is the frame's whole before its word names it, and the one it left
        // given up after: a thread that ends between any two leaves the frame on one of them, its
        // bytes there, and the other to `repair` or to the account. Its own before the copy: a
        // page taken and nobody's yet counts for the run's, and has a commit at the limit refused.
        own(to, frame);
        pages.placed(to, 1, framed);
        bytesOfPage(to).set(bytesOfPage(was));
        setPage(frame, to);
        advanceGeneration(frame);
        mapTo(frame, to, frameBits(table, frame) & FRAME_CLOSED);
        kindTo(frame, RESIDENT);
        waitsNoMore(was);
        retakeFrame(was);
        own(was, -1);
        pages.give(was);
        return true;
    };
    /**
     * Frame `frame`, put out of the way of the run chosen and read by nobody, moved to a page
     * free elsewhere: whether it is off this page or need not be, false where it is in no run's
     * way or no page is free for it.
     *
     * @param {number} frame
     */
    const moveAside = frame=>{
        const run = pages.run();
        const page = pageOf(frame);
        if (run === null || run.page < 0 || page < run.page || page >= run.page + run.length
            || !pages.movesAside())
        {
            return false;
        }
        const to = pages.takeAside();
        if (to < 0)
        {
            return false;
        }
        if (!locked(moveTo, frame, to))
        {
            pages.give(to);
            return true;
        }
        if (frame < homes())
        {
            Atomics.add(words, WINDOW_AT + W_STRAYED, 1);
        }
        count1('movedAside');
        gave++;
        return true;
    };
    /**
     * Frame `frame`, unmapped to be moved and with nowhere to go any more, mapped where it lies.
     * Under the lock; made once.
     *
     * @param {number} frame
     */
    const stayPut = frame=>{
        if (flagless(frame) === EVICTING)
        {
            remap(frame, 0);
            advanceGeneration(frame);
            kindTo(frame, RESIDENT);
        }
    };
    /**
     * The cache's bodies moved out of those of the `length` homes from page `start` it has: asked
     * of the keeper, waited for `HOME_MS` at most, and counted.
     *
     * @param {number} start @param {number} length
     */
    const clearHomes = (start, length)=>{
        let from = start;
        while (from < start + length && !pages.movable(from))
        {
            from++;
        }
        if (from === start + length)
        {
            return;
        }
        const asked = performance.now();
        pages.clearHomes(from, start + length - from, HOME_MS);
        const us = Math.ceil((performance.now() - asked) * 1000);
        count1('homeWaits');
        count1('homeWaitUs', us);
        for (let was = Atomics.load(words, C('homeWaitMostUs')); was < us;)
        {
            const now = Atomics.compareExchange(words, C('homeWaitMostUs'), was, us);
            was = now === was ? us : now;
        }
    };
    /**
     * Whether page `page`, a home, is this space's and on its way to be free: a frame put out from
     * it or a page of an unmapped one, which wait for the threads inside.
     *
     * @param {number} page
     */
    const comesBack = page=>{
        if (pages.framer(page) !== place)
        {
            return false;
        }
        const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
        return frame < 0 ? Atomics.load(words, pw(page, P_GIVE)) !== 0
            : flagless(frame) === EVICTING || flagless(frame) === WRITING;
    };
    /**
     * Whether a thread took page `page` and says not yet what for: that takes it no time, so it is
     * waited for, `HOME_MS` at most. One that keeps a page so is in the way as any holder.
     *
     * @param {number} page
     */
    const takenNow = page=>{
        const taker = pages.takerOf(page);
        if (taker === 0 || taker === identity.id || !identity.identities.live(taker))
        {
            return false;
        }
        for (const until = performance.now() + HOME_MS; pages.takerOf(page) === taker;)
        {
            const now = performance.now();
            if (!mayBlock())
            {
                return true;
            }
            if (now >= until)
            {
                return false;
            }
            waitFor(words, WINDOW_AT + W_STATE, Atomics.load(words, WINDOW_AT + W_STATE), -1,
                now + 0.5, 0);
        }
        return !pages.taken(page);
    };
    /** The home last found the cache's still, and since when. */
    let lostHome = -1;
    let lostSince = 0;
    /**
     * Whether home `page`, the cache's after it was asked for, is waited for yet
     * (`HOME_PATIENCE_MS`).
     *
     * @param {number} page
     */
    const waitedYet = page=>{
        if (byTable || !pages.movable(page) || pages.homeStays(page)
            || Atomics.load(words, WINDOW_AT + W_STATE) !== WINDOW_WHOLE)
        {
            return false;
        }
        const now = performance.now();
        if (lostHome !== page)
        {
            lostHome = page;
            lostSince = now;
        }
        return now - lostSince < HOME_PATIENCE_MS;
    };
    /**
     * The `length` pages of a run one by one, whether each was given before: those it says are in
     * their order, so each is looked for where the last was met.
     *
     * @param {{ page: number, given: boolean }[]} got  added to
     * @param {{ page: number, given: number[] }} run @param {number} length
     */
    const addEach = (got, { page, given }, length)=>{
        for (let k = 0, met = 0; k < length; k++)
        {
            const was = given[met] === page + k;
            met += was ? 1 : 0;
            got.push({ page: page + k, given: was });
        }
        return got;
    };
    /**
     * The homes of the `length` frames from `first`, taken: as many from the first on as are to
     * be had. None where the first is its frame's still (`homeBusy`), or the RAM has no page more.
     * `homeLost` where that one is another's now, a page shared and still held there.
     *
     * @param {number} first @param {number} length
     * @returns {{ page: number, given: boolean }[]}
     */
    const takeHomes = (first, length)=>{
        const start = homeOf(first);
        const run = pages.takeHome(start, length);
        if (run !== null)
        {
            return addEach([], run, length);
        }
        clearHomes(start, length);
        /** @type {{ page: number, given: boolean }[]} */
        const got = [];
        try
        {
            for (let page = start; page < start + length; page++)
            {
                const one = pages.takeHome(page);
                if (one !== null)
                {
                    got.push({ page, given: one.given.length > 0 });
                }
                else if (locked(takeHomeBack, page))
                {
                    got.push({ page, given: true });
                }
                else
                {
                    homeBusy = pages.withheld(page);
                    // A frame of this space astray there goes to the disk where no page is free:
                    // one must go for this one, and it is the one in the way.
                    if (got.length === 0 && pages.free() <= 0 && locked(evictStray, page))
                    {
                        break;
                    }
                    // Held by a frame astray, by its taker, by one that ended, or free in a run
                    // kept for another's ask: only this space's own page on its way back is
                    // waited for past `HOME_MS`.
                    homeLost = homeBusy && got.length === 0 && !comesBack(page)
                        && !takenNow(page) && !waitedYet(page);
                    break;
                }
            }
        }
        catch (e){
            giveUnplaced(got);
            throw e;
        }
        return got;
    };

    /**
     * Pages for the `length` frames from `first` where they lie best in a RAM without a window
     * (`oneHome`): as many from the first on as are free there, none where the first is not.
     *
     * @param {number} first @param {number} length
     * @returns {{ page: number, given: boolean }[]}
     */
    const takeAtOne = (first, length)=>{
        const start = oneHome + first;
        const run = length > 1 ? pages.takeAt(start, length) : null;
        if (run !== null)
        {
            return addEach([], run, length);
        }
        /** @type {{ page: number, given: boolean }[]} */
        const got = [];
        try
        {
            for (let k = 0; k < length; k++)
            {
                const one = pages.takeAt(start + k, 1);
                if (one === null)
                {
                    break;
                }
                got.push({ page: start + k, given: one.given.length > 0 });
            }
        }
        catch (e){
            giveUnplaced(got);
            throw e;
        }
        return got;
    };

    /** Pages wherever they lie, `length` or as many as there are. @param {number} length */
    const takeSingles = length=>{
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
        count1('fallbackPages', got.length);
        return got;
    };
    /** The pages of `runs`, one by one.
     * @param {{ page: number, given: number[], length: number }[]} runs */
    const pagesOf = runs=>{
        /** @type {{ page: number, given: boolean }[]} */
        const got = [];
        runs.forEach(run=>addEach(got, run, run.length));
        return got;
    };
    /** A map under way asks for its pages in a row (`map`'s `row`). */
    let rowWanted = false;
    /**
     * Pages for the `wanted` frames from `first`, one run where possible:
     * its last page, saved delta, neighbour, any run or single pages. As many as were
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
        homeBusy = false;
        homeLost = false;
        if (first < homes())
        {
            const got = takeHomes(first, length);
            // Its home another's: anywhere, that frame alone, once its readers know. And anywhere
            // at once for readers of the table, where the home is not to be had now.
            if (got.length > 0 || !homeLost || (!byTable && !mayStray()))
            {
                return got;
            }
            homeBusy = false;
            // Where any take that names no place goes: beside the program's homes while it can.
            const one = pages.take();
            if (one !== null)
            {
                Atomics.add(words, WINDOW_AT + W_STRAYED, 1);
            }
            return one === null ? [] : [one];
        }
        if (oneHome >= 0)
        {
            const got = takeAtOne(first, length);
            if (got.length > 0)
            {
                return got;
            }
        }
        const before = first > 0 && (stateOf(first - 1) & KIND) === RESIDENT
            ? pageOf(first - 1) : -1;
        // Keep a delta through holes. A hint owns no pages and can lose any race.
        const index = HOMES + Math.floor(first / EXTENT);
        const home = Atomics.load(words, index);
        const preferred = first + home - FRAMES_MOST - 1;
        // A free frame remembers its page even outside the extent's preferred run.
        // Claim it normally so reuse never holds RAM or trusts old contents.
        const kept = stateOf(first) === FREE ? pageOf(first) : 0;
        const last = kept === NO_PAGE || kept === preferred ? 0 : kept;
        // Without a window pages the program gave back come before any never touched, whatever row
        // that parts: a touched one is the machine's for good.
        if (pages.homes === 0 && rowWanted && length > 1)
        {
            const row = pages.takeRow(length);
            if (row !== null)
            {
                return pagesOf([{ ...row, length }]);
            }
        }
        if (pages.homes === 0)
        {
            const runs = pages.takeGiven(length, before >= 0 ? before + 1 : last || preferred,
                before >= 0 ? ROW : length);
            if (runs !== null && runs.length > 0)
            {
                const got = pagesOf(runs);
                // One taken by another meanwhile parted them: the rest where any is.
                return got.length === length ? got : got.concat(takeSingles(length - got.length));
            }
        }
        let run = last ? pages.takeAt(last, length) : null;
        // Without a window a stretch's place is worth no longer memory; the page after a
        // neighbour is, as a row grows by it, and comes first: the row may have moved.
        const rows = pages.homes === 0;
        const beside = before >= 0 && before + 1 !== preferred;
        if (!run && rows && beside)
        {
            run = pages.takeAt(before + 1, length);
        }
        if (!run && home && preferred >= pages.first
            && (!rows || before >= 0 && !beside
                || (preferred + length) * PAGE_BYTES <= lengthOf(memory)))
        {
            run = pages.takeAt(preferred, length);
        }
        if (!run && !rows && beside)
        {
            run = pages.takeAt(before + 1, length);
        }
        // Leave the bottom for the keeper. Bound the initial growth on large accounts.
        if (!run && !home && pages.homes > 0 && pages.count >= 2 * EXTENT)
        {
            // Beside the homes, where another space has them.
            const next = pages.roomToGrow(EXTENT);
            run = next === null ? null : pages.takeAt(next, length);
        }
        // A peer can occupy the old extent while scattered faults bring it back.
        if (!run && length === 1 && pages.homes > 0 && pages.count >= 2 * EXTENT)
        {
            const slot = ALTERNATES + Math.floor(first / 32);
            const saved = Atomics.load(words, slot);
            const offset = first % 32;
            run = saved ? pages.takeAt(saved - 1 + offset, 1) : null;
            if (!run)
            {
                // Filling holes in our own extent can displace the next fault.
                const avoid = home ? preferred - first % EXTENT : -EXTENT;
                run = pages.takeInWord(offset, avoid, EXTENT);
                if (run)
                {
                    Atomics.compareExchange(words, slot, saved, run.page - offset + 1);
                }
            }
            if (run)
            {
                count1('alternatePages');
            }
        }
        // A row that met another's page goes on where one has room: read whole it is a view, not
        // a copy, where its frames lie in a row.
        if (!run && before >= 0 && rows && pages.count >= 2 * EXTENT)
        {
            const next = pages.rowRoom(Math.max(ROW, length));
            run = next === null ? null : pages.takeAt(next, length);
        }
        run ??= length > 1 ? pages.takeRun(length, 1, 'moves') : null;
        if (run && pages.count >= 2 * EXTENT)
        {
            const span = Math.ceil((first % EXTENT + length) / EXTENT);
            for (let k = 0; k < span; k++)
            {
                // Bias the delta so zero always means no hint.
                Atomics.compareExchange(words, index + k, 0, run.page - first + FRAMES_MOST + 1);
            }
        }
        if (run !== null)
        {
            return addEach([], run, length);
        }
        return takeSingles(length);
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

    /** The frames this opening put out last, and when. */
    const wentFrames = new Int32Array(WENT_KEPT).fill(-1);
    const wentTimes = new Float64Array(WENT_KEPT);
    let wentAt = 0;
    /** Those it brought back within `STRAIGHT_MS` in the second that began at `backSince`. */
    let backSince = 0;
    let backNow = 0;
    /**
     * Frame `frame` is read back: counted where this opening put it out just now. Many a second and
     * the space has not the pages its steps need, and goes round for them (`OWN_LEAST`).
     *
     * @param {number} frame
     */
    const straightBack = frame=>{
        const where = wentFrames.indexOf(frame);
        const now = where < 0 ? 0 : performance.now();
        if (where < 0 || now - wentTimes[where] > STRAIGHT_MS)
        {
            return;
        }
        wentFrames[where] = -1;
        count1('cameStraightBack');
        backNow = now - backSince > STRAIGHT_MS ? 1 : backNow + 1;
        backSince = backNow === 1 ? now : backSince;
        raiseMost(backNow);
    };
    /** The most in a second of any opening. @param {number} came */
    const raiseMost = came=>{
        const index = C('cameBackMost');
        let was = Atomics.load(words, index);
        while (was < came && Atomics.compareExchange(words, index, was, came) !== was)
        {
            was = Atomics.load(words, index);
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
        if (flagless(frame) !== RESIDENT || (write && pageFile === null) || windowWhole())
        {
            return false;
        }
        writeEntry(frame, -1,
            FRAME_OUT | (frameBits(table, frame) & FRAME_CLOSED));
        if (!write)
        {
            advanceGeneration(frame);
            giveWhenQuiet(pageOf(frame));
            setZero(frame);
            return true;
        }
        // The ticket after the entry is stored: who enters later sees it unmapped.
        put(frame, F_TICKET, quiet.ticket());
        kindTo(frame, EVICTING);
        waiting(pageOf(frame));
        count1('evictions');
        wentAt = (wentAt + 1) % WENT_KEPT;
        wentFrames[wentAt] = frame;
        wentTimes[wentAt] = performance.now();
        return true;
    };
    /**
     * Frame `frame`, its contents let go of, zero from now on (`zeroOf`). Under the
     * lock.
     *
     * @param {number} frame @param {'discarded' | 'lentEvicted'} [reason]
     */
    const setZero = (frame, reason = 'discarded')=>{
        setState(frame, zeroOf(stateOf(frame)));
        count1(reason);
    };
    /**
     * The frames of `[first, end)` let go of (`discard`) while the window is read by plain
     * accesses: zeros where they lie, but a source's, whose bytes are there again already. How
     * many. Under the lock; made once.
     *
     * @param {number} first @param {number} end
     */
    const clearInPlace = (first, end)=>{
        let cleared = 0;
        for (let frame = first; frame < end; frame++)
        {
            const state = stateOf(frame);
            if (state >= PIN)
            {
                count1('discardPinned');
            }
            else if ((state & KIND) === RESIDENT && (state & SOURCE) === 0)
            {
                const page = pageOf(frame);
                zero(bytesTo((page + 1) * FRAME_BYTES), page * FRAME_BYTES, FRAME_BYTES);
                count1('discarded');
                cleared++;
            }
        }
        return cleared;
    };
    /**
     * `beginEvict` under a lock of its own; not `write`, a frame busy or on the disk
     * is let go of too: a write going on is stale and drops what it wrote, a read
     * going on is stale, a copy on the disk is dropped (named in `dropped`).
     *
     * @param {number} frame @param {boolean} [write] @param {number[]} [dropped]
     */
    const evictOne = (frame, write = true, dropped = [])=>locked(()=>{
        let begun = beginEvict(frame, write);
        const state = stateOf(frame);
        const kind = state & KIND;
        if (kind === LENT && state < PIN)
        {
            // Clean: let go of with nothing written, lent or filled again on its next access.
            writeEntry(frame, -1,
                FRAME_OUT | (frameBits(table, frame) & FRAME_CLOSED));
            unlendFrame(frame);
            setZero(frame, write ? 'lentEvicted' : 'discarded');
            begun = true;
        }
        else if (!write && !begun)
        {
            if (kind === RESIDENT || kind === LENT)
            {
                count1('discardPinned');
            }
            else if (kind === EVICTING || kind === WRITING || kind === ON_DISK
                || kind === RESTORING)
            {
                const generation = advanceGeneration(frame);
                if (kind === EVICTING)
                {
                    giveWhenQuiet(pageOf(frame));
                }
                else if (kind === ON_DISK || (kind === RESTORING && !clean(state)))
                {
                    dropped.push(frame, generation);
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

    /** What `beginWrite` found last, read at once: a write may serve another in its wait. */
    let writeGeneration = 0;
    let writePage = 0;
    /**
     * Frame `frame`, its quiet come, taken to be written by this thread: its generation and
     * page in `writeGeneration` and `writePage`. Whether it was: not where another thread took
     * it first, or a cancel came. Under the lock; made once.
     *
     * @param {number} frame
     */
    const beginWrite = frame=>{
        writeGeneration = get(frame, F_GEN);
        writePage = pageOf(frame);
        // The eviction seen by settlePage may have been cancelled and replaced.
        if (flagless(frame) !== EVICTING || !quiet.passed(get(frame, F_TICKET)))
        {
            return false;
        }
        put(frame, F_TICKET, id);
        kindTo(frame, WRITING);
        // Discard or unmap can replace both F_TICKET and F_PAGE while
        // evict still reads this view. Keep the writer on the page too.
        Atomics.store(words, pw(writePage, P_GIVE), -id);
        return true;
    };
    /**
     * The write of frame `frame` on page `page` over: the frame on the disk and its page given
     * back where it was `written`, resident again where it was not. Whether a free came
     * meanwhile, its page given back and its copy, if any, stale. Under the lock; made once.
     *
     * @param {number} frame @param {number} page @param {number} generation
     * @param {boolean} written
     */
    const endWrite = (frame, page, generation, written)=>{
        const stale = get(frame, F_GEN) !== generation;
        Atomics.store(words, pw(page, P_GIVE), 0);
        if (stale || written)
        {
            retakeFrame(page);
            own(page, -1);
            pages.give(page);
            gave++;
        }
        if (!stale && written)
        {
            kindTo(frame, ON_DISK);
            // When it went: no thread's id there any more.
            put(frame, F_TICKET, wentNow());
            Atomics.store(words, REFUSED_AT, 0);
            count1('pagesOut');
        }
        else if (!stale)
        {
            remap(frame, 0);
            kindTo(frame, RESIDENT);
            Atomics.store(words, REFUSED_AT, Date.now() | 0 || 1);
            count1('evictFailed');
        }
        return stale;
    };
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
        if (!locked(beginWrite, frame))
        {
            return;
        }
        const generation = writeGeneration;
        const page = writePage;
        let written = false;
        try
        {
            written = evictToFile(frame, generation, page);
        }
        catch {
            // Said below: the frame stays in memory.
        }
        if (locked(endWrite, frame, page, generation, written))
        {
            count1('stale');
            if (written)
            {
                dropFromFile(frame, generation);
            }
        }
    };

    /**
     * The other spaces of the account this opening reached by their place (`otherAt`) to
     * put their frames out, opened on this thread with its page file, by place.
     *
     * @type {Map<number, Inner>}
     */
    const others = new Map();
    /** Those it put frames out of whose put-outs wait for quiet still. @type {Set<Inner>} */
    const othersOut = new Set();

    /** Set while this thread answers the demand: what it calls does not answer it again. */
    let answering = false;
    /**
     * The account's demand answered from this space, where any is and its frames
     * hold more than its share, or a taker that is no space waits: its own coldest
     * frames evicted through its clock - the normal path - and taken off the demand as
     * their pages are given; and a run asked (`pages.run`), made of its frames where they
     * can make it (`answerRun`). Two loads where neither is: every slow path of every
     * space reads them first. Never another space's words; a space whose threads all
     * sleep gives nothing.
     */
    const answerDemand = ()=>{
        if (answering)
        {
            return;
        }
        const run = pages.run();
        if (run === null && pages.demand() === 0)
        {
            return;
        }
        answering = true;
        try
        {
            let begun = run === null ? 0 : answerRun(run);
            if (begun > 0)
            {
                count1('gaveForRun', begun);
            }
            // A taker that is no space (a place, a reach) is given for past any share: the
            // run's own pages come before a frame's.
            const held = pages.heldBy(space);
            const over = Math.max(held - pages.share(), Math.min(held, pages.takersDemand()));
            // The want stands until the pages are given (`settleOut`), as a put-out may
            // fail: what any space has on its way already is not put out twice.
            const onWay = pages.coming();
            const due = Math.min(pages.demand() - onWay, over);
            if (due <= 0 && onWay > 0)
            {
                settleFor();
            }
            if (due > 0)
            {
                const forDemand = clock(due, 2 * ram, true);
                if (forDemand > 0)
                {
                    count1('gaveForDemand', forDemand);
                    begun += forDemand;
                }
            }
            if (begun > 0)
            {
                // Those waiting for the pages are woken by the settle that gives them.
                settle();
            }
        }
        finally
        {
            answering = false;
        }
    };
    /** The generation of the last run this space refused: each is refused once. */
    let runRefused = 0;
    /**
     * Run `run` asked of the spaces, made of the frames of every space that holds its
     * pages: where no space chose its pages yet, the lowest run from its floor this
     * space finds that can be made (`runFor`); then, once every space that holds a page
     * has looked at it and found nothing of its own in the way (`seeRun`), each frame of
     * this space in it put out, as the clock puts one out - every other space doing the
     * same with its own, so the run is made once all its pages are given back. A frame of
     * space pinned there, or with nowhere to go, has it chosen again past it
     * (`pages.unchooseRun`): no space reads another's pins, and this rule alone steers
     * the next choice. Where none can be made, it is refused, saying why
     * (`pages.refuseRun`). How many evictions began.
     *
     * @param {NonNullable<ReturnType<import('./pages.js').Pages['run']>>} run
     */
    const answerRun = run=>{
        pages.seeWaited();
        movesNow = pages.movesAside();
        if (!mayGo() && goingSoon())
        {
            // Its readers told: looked at again once those inside have left.
            return 0;
        }
        let page = run.page;
        if (page < 0)
        {
            if (run.generation === runRefused || run.toKeeper)
            {
                return 0;
            }
            page = runFor(pages, run.length, run.floor, runKindOf);
            // Only frames held up by takers that wait: its asker's to weigh (`answerRunAny`).
            if (page === -RUN_WAITED)
            {
                return 0;
            }
            if (page < 0)
            {
                runRefused = run.generation;
                pages.refuseRun(run.generation, -page);
                return 0;
            }
            page = pages.chooseRun(run.generation, page);
            if (page < 0)
            {
                return 0;
            }
        }
        // Looked at once a choice before any frame goes for it: one of this space's in
        // the way has it chosen again; else this space counts itself as having seen it.
        if (run.generation !== runSeenGen || page !== runSeenAt)
        {
            for (let next = page; next < page + run.length; next++)
            {
                const kind = runKindOf(next);
                if (kind > 0)
                {
                    pages.unchooseRun(run.generation, page, kind === RUN_WAITED ? pages.first
                        : next + 1);
                    return 0;
                }
            }
            runSeenGen = run.generation;
            runSeenAt = page;
            pages.seeRun(run.generation, page);
        }
        if (!pages.runSeen(run.generation))
        {
            return 0;
        }
        let begun = 0;
        runStuck = -1;
        for (let next = page; next < page + run.length; next++)
        {
            const frame = Atomics.load(words, pw(next, P_OWNER)) - 1;
            if (frame >= 0)
            {
                begun += locked(runLook, next, frame);
            }
        }
        if (runStuck >= 0)
        {
            pages.unchooseRun(run.generation, page, runStuck + 1);
        }
        return begun;
    };
    // The choice this space last looked at and counted itself as having seen.
    let runSeenGen = 0;
    let runSeenAt = -1;
    /** Set by `runLook`: the last page of the run whose frame could not leave, else -1. */
    let runStuck = -1;
    /**
     * A look at page `page` of a run chosen, under the lock: its frame `frame` put out
     * where it is resident on it still; one pinned, or with nowhere to go, is the page
     * the run is stuck at. 1 where an eviction began. Made once, so a run's look makes
     * no closure.
     *
     * @param {number} page @param {number} frame
     */
    const runLook = (page, frame)=>{
        const state = stateOf(frame);
        if ((state & KIND) !== RESIDENT || pageOf(frame) !== page)
        {
            return 0;
        }
        // One written is moved where there is a page for it: a copy, not a write and a read.
        if ((!clean(state) && movesNow && state < PIN && leaveForMove(frame)) || beginEvict(frame))
        {
            return 1;
        }
        runStuck = page;
        return 0;
    };
    /** A quiet ticket or a writer still holds this page, even if its frame moved.
     * @param {number} page */
    const returning = page=>Atomics.load(words, pw(page, P_GIVE)) !== 0;
    /**
     * What page `page` is to a run, as this space sees it: 0 free or on its way back;
     * -1 a frame that can leave - this space's resident and not pinned, or any other
     * space's (`pages.framed`: that space puts it out, or finds it cannot and steers the
     * choice past it); `RUN_PINNED` this space's frame pinned there; `RUN_APART` a page
     * that cannot leave; `RUN_WAITED` a frame or a page on its way that waits for a thread
     * that waits for pages itself (`Pages.waitedIn`). Read as it is: the run's
     * look checks again under the lock.
     *
     * @param {number} page
     */
    const runKindOf = page=>{
        if (!pages.taken(page))
        {
            return 0;
        }
        const waited = pages.waitedIn(place) ? RUN_WAITED : 0;
        if (returning(page))
        {
            return waited;
        }
        const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
        if (frame < 0)
        {
            return Atomics.load(words, pw(page, P_OWNER)) === 0 && pages.framed(page) ? -1
                : RUN_APART;
        }
        const state = stateOf(frame);
        const kind = state & KIND;
        if (kind === EVICTING || kind === WRITING)
        {
            return waited;
        }
        if (kind !== RESIDENT)
        {
            return RUN_APART;
        }
        if (state >= PIN)
        {
            return clean(state) || pages.filed() || movesNow ? RUN_PINNED : RUN_APART;
        }
        return pageFile === null && !clean(state) && !movesNow ? RUN_APART : waited || -1;
    };
    /** `Pages.movesAside` as the look at a run under way began: asked once, not a page. */
    let movesNow = false;
    /** The room bell's count when this space last answered `later` for want of pages. */
    let roomSeen = 0;

    // The pages `settlePage` gave in the walk under way: no closure a settle.
    let gave = 0;
    /** `quiet.oldestInside` at this opening's last whole walk of pages given back alone, or -1. */
    let oldestWalked = -1;
    let transferBusy = false;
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
        if (leaveDue(Atomics.load(words, pw(page, P_LENT))) && cacheIsTheSpaces())
        {
            locked(leaveQuiet, page);
        }
        const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
        if (frame >= 0 && flagless(frame) === EVICTING && !homeward.has(frame)
            && quiet.passed(get(frame, F_TICKET)) && !moveAside(frame))
        {
            // Left to a thread that has a page file, where one has.
            pageFile !== null ? writeOut(frame) : pages.filed() || locked(stayPut, frame);
        }
        refreshWait(page);
    };
    /** @param {number} page @param {boolean} [underGuard] */
    const refreshWait = (page, underGuard = false)=>{
        // Taken off first, looked at after: a page given back again or put out
        // meanwhile stored its wait before its mark, so the look sees it, or its
        // mark comes after this one went - and it is marked again here.
        if (!waitsForQuiet(page, underGuard))
        {
            waitsNoMore(page);
            if (waitsForQuiet(page, underGuard))
            {
                waiting(page);
            }
        }
    };
    /**
     * Return a page under the lock only if the ticket we saw pass still matches.
     * @param {number} page @param {number} ticket
     */
    const giveQuiet = (page, ticket)=>{
        if (Atomics.load(words, pw(page, P_GIVE)) === ticket)
        {
            retakeFrame(page);
            Atomics.store(words, pw(page, P_GIVE), 0);
            pages.give(page);
            Atomics.sub(words, H_GIVING, 1);
            gave++;
        }
    };
    /**
     * Lent page `page`, its leave waiting, its body's record left where quiet came for
     * its ticket. Under the lock; made once.
     *
     * @param {number} page
     */
    const leaveQuiet = page=>{
        // Recheck under the lock in case the page was lent again.
        const lent = Atomics.load(words, pw(page, P_LENT));
        if (holds && leaveDue(lent) && cacheIsTheSpaces())
        {
            const { index } = holds;
            const hold = Atomics.load(words, pw(page, P_STAMP));
            if (!startTransfer(index, hold))
            {
                transferBusy = true;
                return;
            }
            // Mark this existing reader. Before P_LENT clears a repair keeps it
            // for a retry. Afterwards the mark and reader go in the same step.
            Atomics.store(words, H_TRANSFER_PAGE, page);
            Atomics.or(index.cover(hold), index.at(hold) + R_STATE, TRANSFER);
            Atomics.store(words, pw(page, P_LENT), 0);
            index.finishTransfer(hold, transferOwner, false);
            Atomics.store(words, H_TRANSFER, 0);
            holds.unlent();
            Atomics.sub(words, H_LEAVING, 1);
        }
    };
    /** An ordinary settle must leave alias bits alone. Only a walk
     * under the binding guard can distinguish a stale bit from a wait
     * being published before its ticket or retry mark.
     * @param {number} page @param {boolean} underGuard */
    const waitsForQuiet = (page, underGuard)=>{
        const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
        return Atomics.load(words, pw(page, P_GIVE)) > 0
            || Atomics.load(words, pw(page, P_LENT)) < 0
            || (frame >= 0 && flagless(frame) === EVICTING)
            || (frame < GROUP && (!underGuard || references(page) < 0 || lostGroup(page)));
    };
    const pendingOut = ()=>Atomics.load(words, H_GIVING) + inState(EVICTING);
    /** @param {number} left */
    const pendingTotal = left=>left + Math.abs(Atomics.load(words, H_DRAIN))
        + Atomics.load(words, H_LEAVING);
    /**
     * Does the work that waited for quiet and may be done now, whichever thread asked
     * for it: pages given back, and - where this thread has a page file - frames
     * written out. Walks the RAM's pages, and only where such work waits. How much of
     * it still waits, of every thread's.
     */
    const settle = ()=>{
        answerDemand();
        if (windowed && (strays.size > 0 || homeward.size > 0
            || Atomics.load(words, WINDOW_AT + W_STRAYED) !== straysSeen))
        {
            goHome();
        }
        // What this thread put out of other spaces' frames, written out once quiet too.
        if (othersOut.size > 0)
        {
            settleOthers();
        }
        return settleOut();
    };
    /**
     * `settle`'s walk alone, the demand not answered: what the run's clock settles of a
     * space it put frames out of, as the space's own thread would.
     */
    const settleOut = ()=>{
        // The pages waiting for quiet walked, not the RAM's: an unmap of one frame
        // settles in what it gave.
        const leaves = Atomics.load(words, H_LEAVING) > 0 && cacheIsTheSpaces();
        if (Atomics.load(words, H_GIVING) > 0 || ((pageFile !== null || !pages.filed()
            || pages.movesAside()) && inState(EVICTING) > 0) || leaves)
        {
            gave = 0;
            // Read before the walk. Pages given back alone wait for nothing but their tickets: a
            // program that gives thousands back one by one inside one section had each settle
            // walk them all, 40 ms for 16 MiB.
            const oldest = leaves || inState(EVICTING) > 0 ? -1 : quiet.oldestInside();
            if (oldest < 0 || oldest !== oldestWalked)
            {
                oldestWalked = -1;
                eachWaiting(settlePage);
                oldestWalked = oldest;
            }
            // Those that wait for pages, or a run, are woken, not spun. A page given is off
            // the demand; a taker it did not reach wants it again.
            if (gave > 0)
            {
                pages.step();
                if (pages.demand() > 0 || pages.run() !== null)
                {
                    pages.met(gave);
                    pages.ringRoom();
                }
            }
        }
        const left = pendingOut();
        // An end under way, its gives and its leaves done: finished here, whichever
        // opening settles.
        if (left === 0 && (Atomics.load(words, H_ENDING) & END_STEP) === ENDING
            && Atomics.load(words, H_LEAVING) === 0 && unseen(ENDING))
        {
            endNow();
        }
        return left;
    };

    /** Whether page `page` is a state page of this space. @param {number} page */
    const isState = page=>{
        const owner = Atomics.load(words, pw(page, P_OWNER));
        return owner < 0 && owner > GROUP;
    };
    /**
     * State page `page` given back, where it is one still. Under the lock, all of it: two threads
     * may end a space at once, and one that read the record, then took the page again after the
     * other gave it, took it from whoever had it by then, and gave that away.
     *
     * @param {number} page
     */
    const giveState = page=>{
        // With no name where its placer ended first and another placed it for it.
        if (isState(page) && (pages.retake(page, STATES) || pages.retake(page)))
        {
            Atomics.store(words, pw(page, P_OWNER), 0);
            pages.give(page);
        }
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
        const from = Atomics.load(words, H_ENDING);
        pages.met(Atomics.exchange(words, H_WANT, 0));
        pages.endSpace(space);
        // The state pages found by their page words, each taken again, its word cleared,
        // then given: one stopped before its word is cleared is placed again by the
        // repair (the frames record it) and given by the next end; after, it is the
        // account's to give back, as a page its taker never placed.
        for (let page = pages.first; page < pages.first + ram; page++)
        {
            isState(page) && locked(giveState, page);
        }
        for (let chunk = 0; chunk < chunks; chunk++)
        {
            Atomics.store(words, DIR + chunk, 0);
        }
        Atomics.compareExchange(words, H_ENDING, from, ENDED);
        // The opening that ends it goes on till nobody looks (`close`).
        closing || leave();
    };
    /** Whether this opening's `close({ end })` runs. */
    let closing = false;
    /** `settle` for the close that ends the space: this opening stays till that is done. */
    const settleToEnd = ()=>{
        closing = true;
        try
        {
            return settle();
        }
        finally
        {
            closing = false;
        }
    };
    /**
     * Whether no other thread looks at this space from before its end came to `step`: a look
     * begun after sees that it ends, or finds no space there. The ticket is taken here, once the
     * step is said, by whoever asks first.
     *
     * @param {number} step
     */
    const unseen = step=>{
        if (Atomics.load(words, H_ENDING) === step)
        {
            Atomics.compareExchange(words, H_ENDING, step, pages.looksTicket() << 2 | step);
        }
        return pages.looksPassed(Atomics.load(words, H_ENDING) >>> 2);
    };
    /**
     * This opening closed: its repair off its identity's table, the openings it made of
     * other spaces and its quiet closed, and its way to put frames out for a take that is
     * no space's taken off its account where it is the one.
     */
    const leave = ()=>{
        unrepair();
        closed = true;
        pages.insideBy(frames, place, null);
        for (const other of others.values())
        {
            if (other.open())
            {
                other.frames.close();
            }
        }
        others.clear();
        othersOut.clear();
        opened?.close();
        if (givers.get(pages)?.frames === frames)
        {
            givers.delete(pages);
            pages.giveBy(null);
        }
    };

    /** The pages of the few frames resident, as `findFew` last found them, and the last looked at. */
    /** @type {number[]} */
    const fewPages = [];
    let fewHand = 0;
    /** Whether a frame of this space is resident on page `page`, pinned or not. @param {number} page */
    const residentOn = page=>{
        const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
        const its = frame < 0 ? -1 : fw(frame, 0);
        return its >= 0 && (Atomics.load(all, its + F_STATE) & KIND) === RESIDENT;
    };
    /**
     * Where the few frames resident lie (`fewPages`): those found before while they are all still
     * there and as many as the space counts, else found again by a walk of the RAM's pages, which
     * ends at the last of them. How many pages it looked at. So a space whose frames are nearly all
     * out, asked for room in a RAM others hold, does not walk it at each fault.
     */
    const findFew = ()=>{
        const resident = inState(RESIDENT);
        let looked = 0;
        if (fewPages.length === resident)
        {
            looked = resident;
            if (fewPages.every(residentOn))
            {
                return looked;
            }
        }
        fewPages.length = 0;
        for (let page = pages.first; fewPages.length < resident && page < pages.first + ram; page++)
        {
            looked++;
            if (residentOn(page))
            {
                fewPages.push(page);
            }
        }
        return looked;
    };
    /**
     * The clock: from its hand, `most` pages of the RAM looked at at most, each under
     * the lock alone. A resident frame not pinned is trimmed where it is not - a
     * second chance - and, where `wanted` > 0, evicted where it still is (or at once,
     * `force`: frames used again as fast as they are trimmed), until `wanted`
     * evictions began. How many began. `cleanOnly`: of frames with nothing to write alone.
     *
     * @param {number} wanted @param {number} looks @param {boolean} [force]
     * @param {boolean} [cleanOnly]
     */
    const clock = (wanted, looks, force = false, cleanOnly = false)=>{
        // A trim is for being idle, which nothing of a window goes for.
        if (homes() > 0 && !byTable && (wanted === 0 || !mayGo()))
        {
            return 0;
        }
        clockPass = Atomics.load(words, H_PASS);
        clockEvicts = wanted > 0;
        clockForce = force;
        clockClean = cleanOnly;
        let begun = 0;
        let looked = 0;
        // A trim looks at all it was given; room, until it is begun.
        const enough = wanted === 0 ? Infinity : wanted;
        // The few this space has resident looked at where they lie, as many times round.
        const few = wanted > 0 && inState(RESIDENT) * FEW_IN <= ram;
        if (few)
        {
            looked = findFew();
            for (let left = Math.ceil(looks / ram) * fewPages.length; left > 0 && begun < enough;
                left--)
            {
                fewHand = (fewHand + 1) % fewPages.length;
                const page = fewPages[fewHand];
                const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
                looked++;
                begun += frame < 0 ? 0 : locked(clockLook, page, frame, fw(frame, 0));
            }
        }
        for (const turns = few ? 0 : looks; looked < turns && begun < enough; looked++)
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
        // As far as the pages looked at, not the looks asked: a clock that found its room
        // early takes no more lent frames than it took pages to look at.
        if (inState(LENT) > 0)
        {
            sweepLent(few && begun < enough ? looks : looked);
        }
        return begun;
    };
    /**
     * The clock's look at the next `looks` frames for lent ones, from its own hand over
     * the frames: a lent frame lies on a page of the cache's that no frame of the space
     * owns, so the walk of the RAM's pages never meets it. Each one not pinned is trimmed,
     * or, trimmed at a look before and not used since, let go of - nothing written or
     * copied, its body's hold let go of once quiet - and lent again at its next access. A
     * walk as long as the clock's, a pass of the frames at most, made only while a frame
     * is lent; a chunk with no state page passed whole.
     *
     * @param {number} looks
     */
    const sweepLent = looks=>{
        // One pass of the frames at most, so a frame trimmed here is let go of at the next
        // pass, never at this one; the hand back to the first frame past the last.
        for (let n = 0, pass = Math.min(looks, count); n < pass && inState(LENT) > 0;)
        {
            const frame = (Atomics.load(words, H_LENT_HAND) >>> 0) % count;
            const index = fw(frame, F_STATE);
            const step = index >= 0 ? 1
                : Math.min(CHUNK_FRAMES - (frame & (CHUNK_FRAMES - 1)), count - frame);
            const next = frame + step < count ? frame + step : 0;
            // Another clock moved the hand meanwhile: looked at from where it is now.
            if (Atomics.compareExchange(words, H_LENT_HAND, frame, next) !== frame)
            {
                continue;
            }
            n += step;
            if (index >= 0 && (Atomics.load(all, index) & ~FLAGS) === LENT)
            {
                locked(lentLook, frame);
            }
        }
    };
    /**
     * The clock's look at lent frame `frame`, under the lock: trimmed, or let go of where
     * it was trimmed and not used since. Made once.
     *
     * @param {number} frame
     */
    const lentLook = frame=>{
        if ((stateOf(frame) & ~FLAGS) !== LENT)
        {
            return;
        }
        if ((frameBits(table, frame) & FRAME_TRIMMED) === 0)
        {
            remap(frame, FRAME_TRIMMED);
            count1('trimmed');
            return;
        }
        writeEntry(frame, -1, FRAME_OUT | (frameBits(table, frame) & FRAME_CLOSED));
        unlendFrame(frame);
        setZero(frame, 'lentEvicted');
    };
    /**
     * Whether a frame with something to write has nowhere to go, as far as is known: no page file
     * here, or one that refused a frame and took none since.
     */
    const stuck = ()=>pageFile === null || Atomics.load(words, REFUSED_AT) !== 0;
    /** Whether the page file is to be asked again: with one frame, not a lap over all. */
    const askFile = ()=>{
        const refusedAt = Atomics.load(words, REFUSED_AT);
        return pageFile !== null && refusedAt !== 0 && (Date.now() - refusedAt | 0) >= REFUSED_MS;
    };
    /**
     * The clock over the frames with nothing to write alone, by the pages that may hold one: what
     * it costs goes by how many there are, not by how many frames cannot leave. Trimmed at a first
     * round, put out at a second, at once at a third. How many began.
     *
     * @param {number} wanted
     */
    const cleanClock = wanted=>{
        if (homes() > 0 && !byTable && !mayGo())
        {
            return 0;
        }
        clockPass = Atomics.load(words, H_PASS);
        clockEvicts = true;
        clockClean = true;
        let begun = 0;
        let looked = 0;
        for (let round = 0; round < 3 && begun < wanted; round++)
        {
            clockForce = round === 2;
            const before = looked;
            // Once round, from the hand to the end and from the first to the hand.
            const hand = (Atomics.load(words, CLEAN_HAND) >>> 0) % ram;
            for (let half = 0, from = hand; half < 2; half++, from = 0)
            {
                const to = half === 0 ? ram : hand;
                for (let index = nextClean(from, to); index >= 0 && begun < wanted;
                    index = nextClean(index + 1, to))
                {
                    looked++;
                    Atomics.store(words, CLEAN_HAND, index + 1);
                    begun += locked(cleanLook, index);
                }
            }
            if (looked === before)
            {
                break;
            }
        }
        count1('looked', looked);
        inState(LENT) > 0 && begun < wanted && sweepLent(LENT_LOOKS);
        return begun;
    };
    /** The first page's index of `[from, to)` that may hold a clean frame, -1 for none. @param {number} from @param {number} to */
    const nextClean = (from, to)=>{
        const words32 = Math.ceil(to / 32);
        for (let index = from; index < to;)
        {
            const bits = Atomics.load(words, CLEAN_AT + (index >>> 5)) & -1 << (index & 31);
            if (bits !== 0)
            {
                const found = (index >>> 5 << 5) + 31 - Math.clz32(bits & -bits);
                return found < to ? found : -1;
            }
            // To the next word that has one, by the bits a word.
            let word = (index >>> 5) + 1;
            for (let marks = 0; word < words32 && marks === 0;)
            {
                marks = Atomics.load(words, CLEAN_ABOVE + (word >>> 5)) & -1 << (word & 31);
                word = (word >>> 5 << 5) + (marks === 0 ? 32 : 31 - Math.clz32(marks & -marks));
            }
            index = word << 5;
        }
        return -1;
    };
    /**
     * The look at the page at index `index` for a clean frame: `clockLook`'s, or its mark cleared
     * where it holds none. Under the lock; made once.
     *
     * @param {number} index
     */
    const cleanLook = index=>{
        const page = pages.first + index;
        const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
        const its = frame < 0 ? -1 : fw(frame, 0);
        const state = its < 0 ? 0 : Atomics.load(all, its + F_STATE);
        if (its < 0 || (state & KIND) !== RESIDENT || !clean(state)
            || (Atomics.load(all, its + F_PAGE) & PAGE_MASK) !== page)
        {
            const word = CLEAN_AT + (index >>> 5);
            const bit = 1 << (index & 31);
            if ((Atomics.and(words, word, ~bit) & ~bit) === 0)
            {
                Atomics.and(words, CLEAN_ABOVE + (index >>> 10), ~(1 << ((index >>> 5) & 31)));
            }
            return 0;
        }
        return clockLook(page, frame, its);
    };
    // The clock's pass, whether it evicts and whether at once, for `clockLook`: no
    // closure a page.
    let clockPass = 0;
    let clockEvicts = false;
    let clockForce = false;
    /** Only frames that go with nothing written: the page file took none of the others. */
    let clockClean = false;
    /**
     * The clock's look at page `page`, under the lock: its frame `frame` (words at
     * `its`), resident on it still, trimmed where it is not, else evicted where the
     * clock evicts: 1 where an eviction began.
     *
     * @param {number} page @param {number} frame @param {number} its
     */
    const clockLook = (page, frame, its)=>{
        if ((Atomics.load(all, its + F_STATE) & ~FLAGS) !== RESIDENT
            || (Atomics.load(all, its + F_PAGE) & PAGE_MASK) !== page
            || (clockClean && !clean(Atomics.load(all, its + F_STATE))))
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
     * The run's clock's look at page `page` of this space, whichever thread looks: its
     * frame trimmed where it is not, else put out (at once, `force`) by the clock's own
     * look under the space's lock (`clockLook`) - one put-out, whoever asks. What it found
     * (`LOOK_*`), 0 where nothing there can go now and nothing is on its way.
     *
     * @param {number} page @param {boolean} force @param {boolean} cleanOnly
     */
    const lookFromRun = (page, force, cleanOnly)=>{
        if (returning(page))
        {
            return LOOK_ON_WAY;
        }
        const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
        const its = frame < 0 ? -1 : fw(frame, 0);
        if (its < 0)
        {
            return 0;
        }
        const state = Atomics.load(all, its + F_STATE);
        const kind = state & KIND;
        if (kind === EVICTING || kind === WRITING)
        {
            return LOOK_ON_WAY;
        }
        if (kind !== RESIDENT || (Atomics.load(all, its + F_PAGE) & PAGE_MASK) !== page)
        {
            return 0;
        }
        if (state >= PIN)
        {
            // Let go of, it goes only where a clean one or one with a file does.
            return pageFile === null && !clean(state) ? LOOK_NO_FILE : LOOK_PINNED;
        }
        if (!mayGo())
        {
            return goingSoon() ? LOOK_ON_WAY : 0;
        }
        if (pageFile === null && !clean(state))
        {
            return LOOK_NO_FILE;
        }
        clockPass = Atomics.load(words, H_PASS);
        clockEvicts = true;
        clockForce = force;
        clockClean = cleanOnly;
        return locked(clockLook, page, frame, its) === 1 ? LOOK_BEGUN : 0;
    };
    /**
     * Page `page` of a run chosen, put out by the run's look (`runLook`) under the lock,
     * whichever thread chose it: 1 where an eviction began.
     *
     * @param {number} page
     */
    const runOut = page=>{
        const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
        movesNow = pages.movesAside();
        return frame < 0 || (!mayGo() && goingSoon()) ? 0 : locked(runLook, page, frame);
    };
    /** Whether the space `otherAt` looked at last ends: every page of it is on its way back. */
    let endsThere = false;
    /**
     * `work(a, b, c)` with the spaces of others looked at in it (`otherAt`).
     *
     * @template T @param {(a: any, b: any, c: any) => T} work
     * @param {any} [a] @param {any} [b] @param {any} [c] @returns {T}
     */
    const looking = (work, a, b, c)=>{
        const began = pages.lookIn();
        try
        {
            return work(a, b, c);
        }
        finally
        {
            began && pages.lookOut();
        }
    };
    /**
     * The space at place `there` as this opening reaches it: itself; an opening made here
     * by that place before, while the space there is still the one it opened; else one
     * made now by its place, with this thread's page file. Null where none is there.
     *
     * Null too where the space there ends (`endsThere`): its frames' words go with it, and it
     * settles itself. Asked, and what it answers used, only between `pages.lookIn` and `lookOut`:
     * the end waits for those, so the lock taken there is a space's still.
     *
     * @param {number} there @returns {Inner | null}
     */
    const otherAt = there=>{
        endsThere = false;
        if (there === place)
        {
            return /** @type {Inner} */ (inner.get(frames));
        }
        const found = pages.spaceAt(there);
        let known = others.get(there);
        if (known !== undefined && (found === null || found.space !== known.space
            || !known.open()))
        {
            others.delete(there);
            othersOut.delete(known);
            if (known.open())
            {
                known.frames.close();
            }
            known = undefined;
        }
        if (known === undefined && found !== null)
        {
            const opening = openByPlace({ pages, space: there, pageFile, debug });
            known = opening === null ? undefined : inner.get(opening);
            if (known !== undefined)
            {
                others.set(there, known);
            }
        }
        endsThere = known?.ending() ?? false;
        return known === undefined || endsThere ? null : known;
    };
    /** What the run's clock met beside the put-outs it began: a bit a `LOOK_*`. */
    let anyFound = 0;
    /** The put-outs of the run's clock the page file refused, as its settles found. */
    let anyRefused = 0;
    /**
     * The run's clock: from the account's hand (`Pages.hand`), cold frames of whichever
     * space holds the page (`Pages.framer`) put out through this thread's page file, each
     * by its space's own look under its lock (`lookFromRun`) - trimmed at a first lap and
     * put out at a second, at once at a third where all were used again meanwhile, as
     * `makeRoom` laps a space's own clock - until `wanted` began; space `skip`'s pages
     * passed over (its own clock looked). Then what is quiet already written out
     * (`settleOthers`). How many began; what else it met in `anyFound`.
     *
     * @param {number} wanted @param {number} skip
     * @param {boolean} [mine]  for a wait of this thread's: no frame of a space it is inside
     *     a section of, whose put-out would wait for this thread
     */
    const putOutAny = (wanted, skip, mine = false)=>looking(putOut, wanted, skip, mine);
    /** @param {number} wanted @param {number} skip @param {boolean} mine */
    const putOut = (wanted, skip, mine)=>{
        anyFound = 0;
        anyRefused = 0;
        passedOver = false;
        pages.seeWaited();
        const noLap = pageFile !== null && othersStuck(skip);
        let begun = noLap ? cleanAny(wanted, skip, mine)
            : lapAny(wanted, skip, 2 * ram, false, mine);
        if (begun < wanted && !noLap)
        {
            begun += lapAny(wanted - begun, skip, ram, true, mine);
        }
        if (begun > 0)
        {
            count1('othersPutOut', begun);
            settleOthers();
            // The page file took none: a frame with nothing to write may go all the same.
            const more = anyRefused >= begun && othersOut.size === 0
                ? cleanAny(wanted, skip, mine) : 0;
            if (more > 0)
            {
                count1('othersPutOut', more);
                begun += more;
                settleOthers();
            }
        }
        return begun;
    };
    /** Whether every space but `skip` is one whose written frames have nowhere to go. @param {number} skip */
    const othersStuck = skip=>{
        for (let there = 0; there < pages.spaces; there++)
        {
            const other = there === skip ? null : otherAt(there);
            if (other !== null && !other.stuck())
            {
                return false;
            }
        }
        return true;
    };
    /**
     * The frames with nothing to write of every space but `skip`, each by its own clock over them;
     * one that must be written where none can go (`makeRoom`'s).
     *
     * @param {number} wanted @param {number} skip @param {boolean} mine
     */
    const cleanAny = (wanted, skip, mine)=>{
        let begun = 0;
        for (let there = 0; there < pages.spaces && begun < wanted; there++)
        {
            const other = there === skip || (mine && passed(there)) ? null : otherAt(there);
            const its = other === null ? 0 : other.cleanOut(wanted - begun);
            its > 0 && othersOut.add(/** @type {Inner} */ (other));
            begun += its;
        }
        return begun > 0 ? begun : lapAny(1, skip, ram, true, mine);
    };
    /** Whether the run's clock passed over frames held up by another taker that waits. */
    let passedOver = false;
    /**
     * Whether the frames of the space at `there` wait for a taker (`Pages.waitedIn`).
     *
     * @param {number} there
     */
    const passed = there=>{
        const waited = pages.waitedIn(there);
        passedOver ||= waited && !pages.heldHere(there);
        return waited;
    };
    /**
     * One lap of the run's clock, `looks` pages at most (`putOutAny`).
     *
     * @param {number} wanted @param {number} skip @param {number} looks
     * @param {boolean} force @param {boolean} mine @param {boolean} [cleanOnly]
     */
    const lapAny = (wanted, skip, looks, force, mine, cleanOnly = false)=>{
        let begun = 0;
        for (let looked = 0; looked < looks && begun < wanted; looked++)
        {
            const page = pages.first + pages.hand() % ram;
            const there = pages.framer(page);
            const other = there < 0 || there === skip || (mine && passed(there)) ? null
                : otherAt(there);
            const found = other !== null ? other.look(page, force, cleanOnly)
                : there >= 0 && there !== skip && endsThere ? LOOK_ON_WAY : 0;
            if (found === LOOK_BEGUN)
            {
                begun++;
                othersOut.add(/** @type {Inner} */ (other));
            }
            else if (found !== 0)
            {
                anyFound |= 1 << found;
            }
        }
        return begun;
    };
    /**
     * The spaces this opening put frames out of settled as their own threads would
     * (`settleOut`): written out once quiet, through this thread's page file. One with
     * nothing left waiting is let go of; the page file's refusals counted.
     */
    const settleOthers = ()=>looking(settleEach);
    const settleEach = ()=>{
        for (const other of othersOut)
        {
            if (otherAt(other.place) !== other)
            {
                othersOut.delete(other);
                continue;
            }
            const refused = other.refusals();
            const left = other.settleOut();
            anyRefused += other.refusals() - refused;
            if (left === 0)
            {
                othersOut.delete(other);
            }
        }
    };
    /** The last run this thread refused for every space. */
    let runRefusedAny = 0;
    /**
     * What page `page` is to a run, read from the words of the space whose frame it holds
     * (`Pages.framer`, its `runKindOf`), or from this space's view where none's does.
     *
     * @param {number} page
     */
    const kindAny = page=>{
        const there = pages.framer(page);
        // One of a space a taker waits in, this thread too, would wait for that taker.
        const other = there < 0 || pages.waitedIn(there) ? null : otherAt(there);
        return there < 0 ? runKindOf(page) : other !== null ? other.runKind(page)
            : pages.waitedIn(there) ? RUN_WAITED : endsThere ? 0 : RUN_APART;
    };
    /**
     * Run `run` made by this thread from every space's frames at once: where none chose
     * it, the lowest run from its floor whose every page is free, on its way back or a
     * frame that can leave, read in every space's words (`kindAny`) - else refused for
     * every space, saying why; a page found in the way since raises the floor past it;
     * then each frame in it put out by its space's own look (`runOut`) and settled.
     *
     * @param {NonNullable<ReturnType<import('./pages.js').Pages['run']>>} run
     */
    const answerRunAny = run=>looking(makeRunAny, run);
    /** @param {NonNullable<ReturnType<import('./pages.js').Pages['run']>>} run */
    const makeRunAny = run=>{
        pages.seeWaited();
        movesNow = pages.movesAside();
        let first = run.page;
        // Without a page file of its own this thread sees dirty frames as ones that stay; one
        // that has a file may put them out, so the run is not refused here for them.
        const leftToFile = pageFile === null && pages.filed();
        if (first < 0)
        {
            // Refused once an ask, as a space's: a refusal rings the bell its asker sleeps on,
            // which refused at every look would never sleep, nor serve a keeper of its thread.
            if (run.generation === runRefusedAny || run.toKeeper)
            {
                return;
            }
            first = runFor(pages, run.length, run.floor, kindAny);
            // Held up by takers that wait, it is refused only of a circle, by its own asker.
            if (first === -RUN_WAITED ? !pages.runAsks(run.generation) || !pages.heldUp()
                : first < 0 && leftToFile)
            {
                return;
            }
            if (first < 0)
            {
                runRefusedAny = run.generation;
                pages.refuseRun(run.generation, -first, true);
                return;
            }
            first = pages.chooseRun(run.generation, first);
            if (first < 0)
            {
                return;
            }
        }
        for (let page = first; page < first + run.length; page++)
        {
            const kind = kindAny(page);
            if (kind > 0)
            {
                if (kind === RUN_WAITED || !leftToFile)
                {
                    pages.unchooseRun(run.generation, first, kind === RUN_WAITED ? pages.first
                        : page + 1);
                }
                return;
            }
        }
        let begun = 0;
        for (let page = first; page < first + run.length; page++)
        {
            const there = pages.framer(page);
            const other = there < 0 ? null : otherAt(there);
            if (other !== null && other.runOut(page) === 1)
            {
                begun++;
                othersOut.add(other);
            }
        }
        if (begun > 0)
        {
            count1('gaveForRun', begun);
            settleOthers();
        }
    };
    /**
     * The other spaces with put-outs on their way settled from this thread too, as far as it
     * can without a page file: whoever began them may be asleep.
     */
    const settleFor = ()=>looking(settleEveryOther);
    const settleEveryOther = ()=>{
        for (let there = 0; there < pages.spaces; there++)
        {
            const other = there !== place && pages.coming(there) > 0 ? otherAt(there) : null;
            if (other !== null)
            {
                othersOut.add(other);
            }
        }
    };
    /**
     * One look of a wait for room at what this thread is to settle, its own space's put-outs
     * and those of others': whether any waits for quiet still, to be looked at again in
     * `SETTLE_MS`. The one way of `waitRoom` and of a take that is no space's.
     */
    const settleMine = ()=>{
        if (othersOut.size > 0)
        {
            settleOthers();
        }
        return (pendingOut() > 0 && settleOut() > 0) || othersOut.size > 0;
    };
    /**
     * This thread's way to put out frames for a take that is no space's (`Pages.giveBy`,
     * `withRoom`): the run asked made of every space's frames, or a page's worth put out
     * by the run's clock, its own frames among them. Whether room is on its way by put-outs
     * this thread settles (`ROOM_COMING`), was refused by the page file (`ROOM_AGAIN`), waits
     * for a pin alone (`ROOM_PINNED`), or neither (`ROOM_ASKED`); where nothing of any space
     * can go and no giver that is no space said it may give (the keeper's spare), why, in words.
     *
     * @param {number} wanted @param {ReturnType<import('./pages.js').Pages['run']>} run
     */
    const giveForTake = (wanted, run)=>{
        if (run !== null)
        {
            settleMine();
            answerRunAny(run);
            return othersOut.size > 0 ? ROOM_COMING : ROOM_ASKED;
        }
        settleMine();
        // Settled now, and there to take.
        if (pages.free() >= wanted)
        {
            return ROOM_ASKED;
        }
        // As many on their way, of any space, as are wanted: none more put out for it.
        const onWay = pages.coming(-1, true);
        if (onWay > 0 && onWay >= Math.max(wanted, pages.demand()))
        {
            settleFor();
            return ROOM_COMING;
        }
        const begun = putOutAny(wanted, -1, true);
        if (begun > 0)
        {
            return pages.coming(-1, true) > 0 ? ROOM_COMING
                : anyRefused >= begun && pages.spare() === 0 ? ROOM_AGAIN : ROOM_ASKED;
        }
        if ((anyFound & 1 << LOOK_ON_WAY) !== 0)
        {
            settleFor();
            return ROOM_COMING;
        }
        if (pages.spare() > 0)
        {
            return ROOM_ASKED;
        }
        // Dirty frames, and no page file here: another thread's may take them.
        const pinned = (anyFound & 1 << LOOK_PINNED) !== 0;
        if ((anyFound & 1 << LOOK_NO_FILE) !== 0 && (pages.filed() || !pinned))
        {
            return pages.filed() ? ROOM_ASKED : 'every frame that could be put out must be written,'
                + ' and the run has no page file';
        }
        // Held up by takers that wait: one that is not has its pages, and lets them go.
        if (passedOver && !pages.heldUp())
        {
            return ROOM_ASKED;
        }
        if (pinned)
        {
            return ROOM_PINNED;
        }
        return 'no frame of any space can be put out (every one busy or of a space this'
            + ' thread, or another that waits for pages, is inside a section of) and no giver'
            + ' that is no space said it may give';
    };

    /**
     * Whether the page file refused every one of `begun` put-outs, since `refusedWas` of them,
     * and nothing is on its way.
     *
     * @param {number} begun @param {number} refusedWas
     */
    const refusedAll = (begun, refusedWas)=>begun > 0
        && Atomics.load(words, C('evictFailed')) - refusedWas >= begun
        && inState(EVICTING) === 0 && inState(WRITING) === 0
        && Atomics.load(words, H_GIVING) === 0;

    /**
     * Room for `wanted` pages more: evictions begun and the work quiet allows done.
     * `ok` where the pages may be there now, `later` where room is on its way and this
     * thread can finish it (an eviction waiting for quiet, a page waiting to be given
     * back, a frame written or read by a thread at work), `failed` where none is.
     *
     * @param {number} wanted @returns {FrameAnswer}
     */
    const makeRoom = wanted=>{
        // The page file's refusals before this call: one that takes none of the frames
        // this call puts out is no room on its way.
        const refusedWas = Atomics.load(words, C('evictFailed'));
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
        /** The readers of its window told only now that its frames go: they do once those inside left. */
        let toldNow = false;
        /** Pages on their way as this looked: come since, another thread may have them already. */
        let onWay = 0;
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
        let begunAny = free < wanted && inState(RESIDENT) <= OWN_LEAST
            && pages.heldByOthers(space) > inState(RESIDENT) ? putOutAny(wanted - free, place) : 0;
        free = begunAny > 0 ? roomNow() : free;
        if (free < wanted && begunAny === 0)
        {
            // Twice round the RAM at most, the first lap trimming what the second evicts;
            // a third takes any frame not pinned, where all were used again meanwhile.
            // What is on its way for this want or another's is not put out again: asked
            // each time a wait looks, it would put the whole space out while one waits.
            onWay = Atomics.load(words, H_GIVING)
                + (pageFile === null ? 0 : inState(EVICTING));
            const due = Math.min(wanted - free, Math.max(wanted, pages.demand()) - free - onWay);
            toldNow = homes() > 0 && !mayGo() && goingSoon();
            if (due > 0 && stuck())
            {
                // What must be written has nowhere to go: no lap over it. One is offered now and
                // then, and where nothing else can go, so that a disk with room again is found.
                begun += askFile() ? clock(1, ram, true) : 0;
                begun += begun < due ? cleanClock(due - begun) : 0;
                begun += begun === 0 && pageFile !== null ? clock(1, ram, true) : 0;
            }
            else if (due > 0)
            {
                const laps = clock(due, 2 * ram);
                begun += laps < due ? laps + clock(due - laps, ram, true) : laps;
            }
            settle();
            free = roomNow();
            // The page file took none of them: a frame with nothing to write, a file's, goes
            // all the same, whichever the clock met first.
            if (due > 0 && free < wanted && refusedAll(begun, refusedWas))
            {
                const more = cleanClock(due);
                if (more > 0)
                {
                    begun += more;
                    settle();
                    free = roomNow();
                }
            }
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
        // Every frame put out here refused by the page file, and nothing more on its way:
        // nowhere to put a frame out (a keeper with no disk, one full), so no room of
        // this space's comes of asking again - said as the page file's refusal, and
        // never `later` for it: only another space's frames may still give.
        const putOutRefused = refusedAll(begun, refusedWas);
        if (putOutRefused)
        {
            count1('putOutRefused');
        }
        // Room made here, or on its way, and taken meanwhile by another thread is room to ask
        // for again; a page given is counted given before its eviction leaves the
        // frame's state.
        else if (begun > 0 || onWay > 0 || Atomics.load(words, H_GIVING) > 0
            || (pageFile !== null && inState(EVICTING) > 0)
            || inState(WRITING) > 0 || inState(RESTORING) > 0 || toldNow)
        {
            pages.apart();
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
        // None of its own to evict: the run's clock puts out other spaces' cold frames
        // itself, whichever holds them, as a system trims any process's working set -
        // no space waited for that may be asleep.
        if (begunAny === 0)
        {
            anyFound = 0;
            begunAny = pages.heldByOthers(space) > 0 ? putOutAny(wanted - free, place) : 0;
            free = roomNow();
        }
        if (free >= wanted)
        {
            const want = Atomics.exchange(words, H_WANT, 0);
            if (want > 0)
            {
                pages.met(want);
            }
            return 'ok';
        }
        // Every one the page file refused, and none waiting: no room of them on its way.
        const refusedThem = begunAny > 0 && anyRefused >= begunAny && othersOut.size === 0;
        if (refusedThem)
        {
            count1('putOutRefused');
        }
        // Put-outs on their way, of this thread or another's, or a giver that is no space
        // (the keeper's cold bodies) said it may give: what the account lacks added to the
        // demand, which the settle that gives rings for. The bell's count is read before
        // the want is said, so a ring that answers the want before `waitRoom` is not lost.
        if ((begunAny > 0 && !refusedThem) || (anyFound & 1 << LOOK_ON_WAY) !== 0
            || pages.spare() > 0)
        {
            roomSeen = pages.roomSeen();
            pages.apart();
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
        // Nothing of any space can go: said at once, never a wait. Frames another space
        // could put out to a page file, which this thread has none of.
        if ((anyFound & 1 << LOOK_NO_FILE) !== 0)
        {
            count1('noPageFile');
            return 'failed';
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
        // A wait hook can fault a frame this very call still has to publish.
        if (!mayBlock() || ((state & KIND) === RESTORING && get(frame, F_TICKET) === id))
        {
            count1('later');
            return 'later';
        }
        if (waitFor(all, fw(frame, F_STATE), state, HEAD + H_SLEEPS,
            deadlineOf(BUSY_WAIT_MS)) === 'timed-out')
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
     * Install or remove this opening's sources and invalidate outstanding reads
     * in the same critical section. A private disk copy remains the active
     * backing until restored, discarded or unmapped.
     *
     * @param {number} first @param {number} end @param {FrameSource | null} source
     * @param {number[]} dropped
     */
    const changeSources = (first, end, source, dropped)=>{
        for (let frame = first; frame < end; frame++)
        {
            const state = stateOf(frame);
            const kind = state & KIND;
            if (source)
            {
                // Only a live page file copy needs the old name. The new
                // source becomes active on discard, which advances it then.
                if (kind === WRITING || kind === ON_DISK || (kind === RESTORING && !clean(state)))
                {
                    continue;
                }
                if (kind === RESTORING)
                {
                    // A stopped replacement must not leave a busy frame
                    // whose reader can no longer roll it back.
                    unread(frame);
                }
                advanceGeneration(frame);
                continue;
            }
            if (kind === FREE)
            {
                continue;
            }
            const generation = advanceGeneration(frame);
            writeEntry(frame, -1);
            if (kind === RESIDENT || kind === EVICTING)
            {
                giveWhenQuiet(pageOf(frame));
            }
            else if (kind === LENT)
            {
                unlendFrame(frame);
            }
            else if (kind === ON_DISK || (kind === RESTORING && !clean(state)))
            {
                dropped.push(frame, generation);
            }
            // WRITING: its writer gives the page back and drops what it wrote.
            setState(frame, FREE);
            count1('freed');
        }
        sources = sources.filter(one=>one.first < first || one.end > end);
        if (source)
        {
            sources.push({ first, end, source });
        }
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
     * `own`'s work under the lock, from frame `first` (the first found to change with
     * none held) to `end`: each frame to change looked at again. How many it made so.
     * A function of its own, not `own`'s closure: one would make `own`'s bindings a
     * context of their own, a cost every `own` with nothing to do would pay.
     *
     * @param {number} first @param {number} end @param {boolean} past @param {number} refused
     *     the answer where the commit limit has no room
     */
    const ownFrames = (first, end, past, refused)=>{
        let owning = 0;
        for (let frame = toOwn(first, end); frame < end; frame = toOwn(frame + 1, end))
        {
            owning += ownable(stateOf(frame)) ? 1 : 0;
        }
        // Each one charged from now: its program's bytes alone.
        if (!chargeFor(owning, past))
        {
            return refused;
        }
        let owned = 0;
        for (let frame = toOwn(first, end); frame < end; frame = toOwn(frame + 1, end))
        {
            const state = stateOf(frame);
            if (!ownable(state))
            {
                continue;
            }
            if ((state & KIND) === LENT)
            {
                // A copy of its own on its next access, filled from its source: the
                // body of the cache is never written.
                writeEntry(frame, -1,
                    FRAME_OUT | (frameBits(table, frame) & FRAME_CLOSED));
                unlendFrame(frame);
                setState(frame, zeroOf(state) | OWN);
                count1('copiedOnWrite');
            }
            else
            {
                setState(frame, state | OWN | ((state & KIND) === RESIDENT ? DIRTY : 0));
            }
            owned++;
        }
        return owned;
    };
    /**
     * Whether `own` makes a frame in state `state`, found clean and not its own, its
     * own: not a lent one pinned, whose page a holder reads where it lies.
     *
     * @param {number} state
     */
    const ownable = state=>(state & KIND) !== LENT || state < PIN;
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
     * Try to publish or run a pending rollback without waiting. Return the
     * work's result or the live holder's id (0 to retry after a race).
     * @param {() => boolean | 'later'} work
     * @returns {boolean | 'later' | number}
     */
    const tryPublish = work=>{
        const result = locked(work, undefined, undefined, undefined, undefined, null);
        if (result !== null)
        {
            return result;
        }
        const owner = Atomics.load(words, H_LOCK);
        if (owner && identity.identities.live(owner))
        {
            return owner;
        }
        if (owner)
        {
            goneOf(owner);
        }
        return locked(work, undefined, undefined, undefined, undefined, null) ?? 0;
    };
    const stillBusy = ()=>rollback !== null && !mayBlock() && tryPublish(()=>true) !== true;

    /** @param {number} frame @param {number} generation */
    const sameGeneration = (frame, generation)=>get(frame, F_GEN) === generation;

    /**
     * A candidate, null to fill or false for a failed writable check.
     * Always called with the frame already claimed.
     * @param {number} frame @param {number} generation
     * @returns {Parameters<typeof mapPrepared>[2] | null | false}
     */
    const prepareOne = (frame, generation)=>{
        // Lookup can raise a cold body. Check before lookup and
        // again under the lock in case another first lend won.
        if (!cache?.prepareLend || !cacheIsTheSpaces(true) || homes() > 0)
        {
            return null;
        }
        if (!sameGeneration(frame, generation))
        {
            return null;
        }
        const source = sourcedAt(frame)?.source;
        if (!source?.body || !sameGeneration(frame, generation))
        {
            return null;
        }
        let writable;
        try
        {
            writable = source.writable(frame);
        }
        catch {
            // Account only for a current read. Rollback rechecks under the lock.
            if (!restoreState(frame, generation))
            {
                return null;
            }
            count1('fillFailed');
            return false;
        }
        if (writable || !sameGeneration(frame, generation))
        {
            return null;
        }
        const body = source.body(frame);
        if (!body)
        {
            return null;
        }
        // A cold raise can serve another lookup using the same descriptor.
        const { name, offset } = body;
        if (!sameGeneration(frame, generation))
        {
            return null;
        }
        let found;
        try
        {
            found = cache.prepareLend(name);
        }
        catch (e){
            if (!(e instanceof NoRoom))
            {
                throw e;
            }
            count1('lendNoRoom');
            return null;
        }
        if (!found)
        {
            return null;
        }
        return { found, name, offset };
    };

    /**
     * Under the lock, only this reader may publish or release its claim.
     * A replacement can stop after unread but before advancing the generation.
     * @param {number} frame @param {number} generation
     */
    const restoreState = (frame, generation)=>{
        const state = stateOf(frame);
        return (state & ~FLAGS) === RESTORING
            && sameGeneration(frame, generation) && get(frame, F_TICKET) === id ? state : 0;
    };

    /** The second it is, as a frame that goes out says it: below 0, where no id or ticket is. */
    const wentNow = ()=>-1 - (Math.floor(Date.now() / 1000) & SECONDS);
    /** The second the stretch under way began, by the first that came back soon; how many did in
     * it; how many such in a row. */
    let stretch = 0;
    let soon = 0;
    let short = 0;
    /**
     * A frame that went at `went` is wanted again. Many of them soon after they went were no cold
     * ones: what the program uses is more than may lie in memory, and pages held back are let out,
     * once a stretch however many come, as a load goes by and leaves no use for what it was let
     * have. A want that lasts is let have more each time. With none let out before the third
     * stretch, waits were twice as many and the memory ended no smaller.
     *
     * @param {number} went
     */
    const cameBack = went=>{
        // Claimed before and left unread for want of a page: counted then.
        if (went >= 0)
        {
            return;
        }
        const second = wentNow();
        const age = went - second;
        if (age < 0 || age > SOON_S)
        {
            return;
        }
        const now = -1 - second;
        const past = now - stretch;
        if (past < 0 || past >= SOON_S)
        {
            short = past >= 0 && past < 2 * SOON_S && soon >= SOON_MOST ? short : 0;
            stretch = now;
            soon = 0;
        }
        if (++soon === SOON_MOST)
        {
            const doubled = Math.max(0, ++short - SOON_STRETCHES + 1);
            pages.more(SOON_PAGES << Math.min(doubled, SOON_DOUBLED), 'soon');
        }
    };

    /** @param {number} frame @param {number} state */
    const claimRead = (frame, state)=>{
        (state & KIND) === ON_DISK && !clean(state) && cameBack(get(frame, F_TICKET));
        put(frame, F_TICKET, id);
        setPage(frame, NO_PAGE);
        setState(frame, (state & ~KIND) | RESTORING);
    };

    /** @param {number} frame @param {number} generation */
    const claimOne = (frame, generation)=>{
        const state = stateOf(frame);
        if ((state & (KIND | SOURCE | DIRTY | OWN)) !== (ZERO | SOURCE)
            || !sameGeneration(frame, generation))
        {
            return false;
        }
        claimRead(frame, state);
        return true;
    };

    /**
     * A frame its program wrote claimed to be read back from the page file, where it is there
     * still. Under the lock; made once.
     *
     * @param {number} frame @param {number} generation
     */
    const claimDisk = (frame, generation)=>{
        const state = stateOf(frame);
        if ((state & KIND) !== ON_DISK || clean(state) || pageFile === null || rollback !== null
            || !sameGeneration(frame, generation))
        {
            return false;
        }
        claimRead(frame, state);
        return true;
    };
    /** What `publishRead` answers; 0 is the lock not had. */
    const READ_STALE = 1;
    const READ_LATER = 2;
    const READ_FAILED = 3;
    const READ_DONE = 4;
    const READ_THREW = 5;
    /** What it is told of the read, or-ed: it came; its bytes are on their way; its program may write it. */
    const HOW_READ = 1;
    const HOW_LATER = 2;
    const HOW_DIRTY = 4;
    /** A read that did not come, counted: whether its bytes are on their way or it failed.
     * @param {boolean} filling @param {number} how */
    const notRead = (filling, how)=>{
        const later = filling && (how & HOW_LATER) !== 0;
        count1(later ? 'fillLater' : filling ? 'fillFailed' : 'restoreFailed');
        return later ? READ_LATER : READ_FAILED;
    };
    /** What a charge threw in `publishRead` (the account's lock held), for its caller. @type {unknown} */
    let chargeThrew = NOT_THROWN;
    /**
     * Frame `frame`, claimed to be read, resident on `page` where it was, else where its
     * contents are kept still, its page given back: the publication of `restoreRun` for one
     * frame. Under the lock; made once.
     *
     * @param {number} frame @param {number} generation @param {number} page @param {number} how
     */
    const publishRead = (frame, generation, page, how)=>{
        const state = restoreState(frame, generation);
        if (!state)
        {
            pages.give(page);
            count1('stale');
            return READ_STALE;
        }
        const filling = clean(state);
        // Its program's own from its first fill where it may write it, or made its own while
        // it was filled; charged in the step that makes it so.
        const filledAs = (state & ~KIND) | RESIDENT
            | ((how & HOW_DIRTY) !== 0 || (state & OWN) !== 0 ? DIRTY : 0);
        const full = (how & HOW_READ) !== 0 && !fits(1);
        let threw = false;
        let read = (how & HOW_READ) !== 0 && !full;
        if (read && charged(filledAs) && !charged(state))
        {
            try
            {
                read = chargeFor(1, false, 1);
            }
            catch (e){
                chargeThrew = e;
                threw = true;
            }
        }
        if (!read || threw)
        {
            pages.give(page);
            unread(frame);
            if (threw)
            {
                return READ_THREW;
            }
            return full ? READ_LATER : notRead(filling, how);
        }
        setPage(frame, page);
        own(page, frame);
        pages.placed(page, 1, framed);
        mapTo(frame, page, frameBits(table, frame) & FRAME_CLOSED);
        setState(frame, filledAs);
        // A generation of its own: the next eviction's copy is not the one
        // this thread drops below, after the lock is let go.
        advanceGeneration(frame);
        count1(filling ? 'filled' : 'pagesIn');
        filling || straightBack(frame);
        return READ_DONE;
    };
    /**
     * The bytes of frame `frame`, claimed to be read, put on `page`: from the page file, or by
     * its source. What came of it, `HOW_READ` and the rest; a frame stale meanwhile is left
     * unread, as `publishRead` says. A read that throws is one that did not come.
     *
     * @param {number} frame @param {number} generation @param {number} page
     */
    const readInto = (frame, generation, page)=>{
        // Its flags do not change while it is read.
        const filling = clean(stateOf(frame));
        /** @type {boolean | 'later'} */
        let read = false;
        let dirty = false;
        try
        {
            if (!sameGeneration(frame, generation))
            {
                return 0;
            }
            if (!filling)
            {
                read = restoreFromFile(frame, generation, page);
            }
            else
            {
                // Asked before the fill: a `writable` that throws leaves the frame
                // unfilled, never a frame the program may write taken as clean.
                const source = sourcedAt(frame)?.source ?? null;
                dirty = source !== null && source.writable(frame);
                if (source !== null && sameGeneration(frame, generation))
                {
                    read = source.fill(frame, bytesOfPage(page));
                }
            }
        }
        catch {
            // Said by what it answers.
        }
        return (read === true ? HOW_READ : read === 'later' ? HOW_LATER : 0)
            | (dirty ? HOW_DIRTY : 0);
    };
    /**
     * Frame `frame`, claimed (`claimDisk`, `claimOne`), read back from the page file or filled
     * by its source: what a machine short of memory does at each fault, so made with no closure
     * or list. Where no page is at hand or the lock is not, `restoreRun` goes on from the
     * claim, with what was read.
     *
     * @param {number} frame @param {number} generation
     * @param {{ waited: number }} [budget] @returns {FrameAnswer}
     */
    const readBack = (frame, generation, budget)=>{
        const filling = clean(stateOf(frame));
        /** @type {{ page: number, given: boolean }[]} */
        let got = [];
        /** @type {unknown} */
        let threw = NOT_THROWN;
        try
        {
            got = takeFor(frame, 1);
        }
        catch (e){
            threw = e;
        }
        if (got.length === 0)
        {
            return restoreRun(frame, { expected: [generation], budget: budget ?? { waited: 0 },
                countedRefusal: false }, { candidate: null, error: NOT_THROWN, threw, got,
                how: 0 });
        }
        const page = got[0].page;
        const how = readInto(frame, generation, page);
        const done = rollback !== null ? 0
            : locked(publishRead, frame, generation, page, how, 0);
        if (done === 0)
        {
            return restoreRun(frame, { expected: [generation], budget: budget ?? { waited: 0 },
                countedRefusal: false }, { candidate: null, error: NOT_THROWN, threw, got, how });
        }
        if (done === READ_THREW)
        {
            throw chargeThrew;
        }
        if (done !== READ_DONE)
        {
            return done === READ_FAILED ? 'failed' : 'later';
        }
        if (!filling)
        {
            // The copy on the disk is of no use now: the frame is in memory.
            dropFromFile(frame, generation);
        }
        return 'ok';
    };

    /**
     * Frames read back and mapped, those of the `length` from `first` whose contents
     * are kept elsewhere (`elsewhere`): read from the page file, or filled by this
     * opening's source - the one way a frame's page comes from outside the memory.
     * Pages taken as one run where they can be.
     *
     * @param {number} first @param {number} length
     * @param {{ waited: number }} [budget] @returns {FrameAnswer}
     */
    const restore = (first, length, budget)=>{
        // Each at its own home: a run of pages serves frames that follow one another alone.
        if (length > 1 && first < homes())
        {
            /** @type {FrameAnswer} */
            let answer = 'ok';
            for (let k = 0; k < length && answer !== 'failed'; k++)
            {
                const one = elsewhere(stateOf(first + k)) ? restore(first + k, 1, budget) : 'ok';
                answer = one === 'ok' ? answer : one;
            }
            return answer;
        }
        if (length === 1 && rollback === null)
        {
            const generation = get(first, F_GEN);
            // A source's frame a cache may lend is looked up there first, below.
            const claim = !clean(stateOf(first)) ? claimDisk : cache === null ? claimOne : null;
            // The lock taken where it is free: contended, the way below waits for it.
            if (claim !== null && locked(claim, first, generation, undefined, undefined, false))
            {
                return readBack(first, generation, budget);
            }
        }
        // Keep the ticket from lookup through a fallback fill. Only a
        // miss, contention or an exception needs the full restore run.
        if (length === 1 && cache !== null)
        {
            const generation = get(first, F_GEN);
            if (locked(claimOne, first, generation))
            {
                let candidate = null;
                /** @type {unknown} */
                let error = NOT_THROWN;
                try
                {
                    candidate = prepareOne(first, generation);
                    if (candidate)
                    {
                        const mapped = locked(mapPrepared, first, generation, candidate,
                            undefined, null);
                        if (mapped === 'later')
                        {
                            return 'later';
                        }
                        if (mapped)
                        {
                            return 'ok';
                        }
                        if (mapped === false)
                        {
                            candidate = null;
                        }
                    }
                }
                catch (e){
                    error = e;
                }
                // Nothing of the cache's to lend: filled.
                if (candidate === null && error === NOT_THROWN)
                {
                    return readBack(first, generation, budget);
                }
                return restoreRun(first, { expected: [generation], budget: budget ?? { waited: 0 },
                    countedRefusal: false }, { candidate, error, threw: NOT_THROWN, got: null,
                    how: 0 });
            }
            return restoreRun(first, { expected: [generation], budget: budget ?? { waited: 0 },
                countedRefusal: false });
        }
        // Any lookup or eviction can replace any source in the run. Keep the
        // original generations across retries, even for an opening without a cache.
        /** @type {number[]} */
        const expected = new Array(length);
        for (let k = 0; k < length; k++)
        {
            expected[k] = get(first + k, F_GEN);
        }
        return restoreRun(first, { expected, budget: budget ?? { waited: 0 },
            countedRefusal: false });
    };

    /**
     * A restore only handles backed frames. A failure anywhere in the run
     * survives a retry, a generation change or a deferred rollback.
     * @param {FrameAnswer} answer @param {FrameAnswer} step
     * @returns {FrameAnswer}
     */
    const combine = (answer, step)=>answer === 'failed' || step === 'failed' ? 'failed'
        : answer === 'later' || step === 'later' ? 'later' : 'ok';

    /** @param {number} first
     * @param {{ expected: number[], budget: { waited: number }, countedRefusal: boolean,
     *     said?: FrameAnswer }} run
     * @param {{ candidate: ReturnType<typeof prepareOne>, error: unknown,
     *     threw: unknown, got: { page: number, given: boolean }[] | null, how: number }} [resume]
     *     a frame claimed already: what a lookup found for it, or what taking its page `threw`,
     *     or the page taken for it (`got`, empty where none was at hand) and `how` it was read
     * @returns {FrameAnswer} */
    const restoreRun = (first, run, resume)=>{
        let answer = restoreOnce(first, run, resume);
        // Room was made: taken anew. Where others have it each time, who asked waits for it in
        // its turn (`withRoom`), and does not run round here.
        for (let turn = 0; answer === 'again'; turn++)
        {
            answer = turn < ROOM_TURNS ? restoreOnce(first, run) : 'later';
        }
        return combine(run.said ?? 'ok', answer);
    };
    /**
     * `restoreRun` once: `'again'` where no page was had and room is made now, what it came to
     * beside that in `run.said`.
     *
     * @param {number} first @param {Parameters<typeof restoreRun>[1]} run
     * @param {Parameters<typeof restoreRun>[2]} [resume] @returns {FrameAnswer | 'again'}
     */
    const restoreOnce = (first, run, resume)=>{
        const { expected, budget } = run;
        const length = expected.length;
        // Only this attempt's unfinished reads belong to its rollback.
        /** @type {number[]} */
        const generations = new Array(length);
        let refused = false;
        let remapped = false;
        const claimAll = ()=>{
            for (let k = 0; k < length; k++)
            {
                const frame = first + k;
                const state = stateOf(frame);
                const generation = expected[k];
                generations[k] = NOT_READ;
                if (!sameGeneration(frame, generation))
                {
                    remapped = true;
                    continue;
                }
                if (!elsewhere(state))
                {
                    continue;
                }
                if (!clean(state) && pageFile === null)
                {
                    refused = true;
                    continue;
                }
                // Name the reader before marking the frame busy. Only a
                // successful read publishes a page on the frame.
                claimRead(frame, state);
                generations[k] = generation;
            }
        };
        if (resume)
        {
            generations[0] = expected[0];
        }
        else
        {
            locked(claimAll);
        }
        /** @type {FrameAnswer} */
        let answer = remapped ? 'later' : 'ok';
        if (refused)
        {
            if (!run.countedRefusal)
            {
                count1('restoreFailed');
                run.countedRefusal = true;
            }
            answer = combine(answer, 'failed');
        }
        /** @type {{ page: number, given: boolean }[]} */
        let got = [];
        let next = 0;
        // Only the unread suffix is private. A published or returned page
        // may already have been taken again, even by this opening.
        // One that throws midway is made again from where it stopped (`rollback`): the frames
        // first, as one left being read is waited for by every thread that wants it.
        const undo = ()=>{
            unreadAll(first, generations);
            for (; next < got.length; next++)
            {
                pages.takerOf(got[next].page) === id && pages.give(got[next].page);
            }
            return false;
        };
        let rollingBack = false;
        /** @param {() => boolean | 'later'} work */
        const finish = work=>{
            let entered = false;
            const publish = ()=>{
                const result = work();
                if (result === 'later')
                {
                    // A lost claim ends the attempt while we still hold the lock.
                    rollingBack = true;
                    undo();
                }
                // Not before: what threw in there is undone by the next lock taken.
                entered = true;
                return result;
            };
            try
            {
                let owner = tryPublish(publish);
                if (typeof owner !== 'number')
                {
                    return owner;
                }
                const block = mayBlock();
                let firstTurn = true;
                while (!owner || budget.waited < GONE_BOUND_MS)
                {
                    if (owner)
                    {
                        try
                        {
                            // Serve once before a sleep can time out. Charge only
                            // the turn or wait, even when it releases the lock.
                            const now = block ? performance.now() : 0;
                            const served = firstTurn && serveTurn();
                            firstTurn = false;
                            if (!block && !served)
                            {
                                return null;
                            }
                            if (block)
                            {
                                if (!served)
                                {
                                    waitFor(words, H_LOCK, owner, -1,
                                        now + Math.min(GONE_BOUND_MS - budget.waited, 5), 0);
                                }
                                budget.waited += performance.now() - now;
                            }
                        }
                        catch (e){
                            // The hook may have released the lock before throwing.
                            // Try only rollback, or queue it in finally.
                            rollingBack = true;
                            entered = typeof tryPublish(undo) === 'boolean';
                            throw e;
                        }
                    }
                    owner = tryPublish(publish);
                    if (typeof owner !== 'number')
                    {
                        return owner;
                    }
                    if (!block)
                    {
                        return null;
                    }
                }
                const error = new LockHeld('frames', owner, budget.waited);
                error.message = `frames: waited ${Math.round(budget.waited)} ms total for the lock`
                    + `, now held by identity ${owner}, live: fence it if its thread ended`;
                throw error;
            }
            finally
            {
                if (!entered)
                {
                    rollingBack = true;
                    const previous = rollback;
                    rollback = ()=>{
                        previous?.();
                        undo();
                    };
                }
            }
        };
        // A lookup can serve a nested fault. Keep the same ticket from
        // before the first callback through a lend or its fallback fill.
        if (cache !== null && !resume?.got)
        {
            let lent;
            try
            {
                if (resume && resume.error !== NOT_THROWN)
                {
                    throw resume.error;
                }
                lent = lendAll(first, generations, expected, finish, resume?.candidate);
            }
            catch (e){
                if (!rollingBack)
                {
                    finish(undo);
                }
                throw e;
            }
            if (lent !== 'ok')
            {
                if (!rollingBack)
                {
                    finish(undo);
                }
                return combine(answer, lent);
            }
        }
        const wanted = generations.filter(one=>one !== NOT_READ).length;
        if (wanted === 0)
        {
            return answer;
        }
        try
        {
            if (resume && resume.threw !== NOT_THROWN)
            {
                throw resume.threw;
            }
            got = resume?.got ?? takeFor(first, wanted);
        }
        catch (e){
            // A take that throws (the account's lock held) gave back what it took.
            if (finish(undo) === null && e instanceof LockHeld)
            {
                return combine(answer, 'later');
            }
            throw e;
        }
        if (got.length < wanted)
        {
            if (finish(undo) === null)
            {
                return combine(answer, 'later');
            }
            if (remapped)
            {
                return answer;
            }
            homeBusy && pages.apart();
            const room = homeBusy ? 'later' : makeRoom(wanted);
            run.said = combine(run.said ?? 'ok', answer);
            return room === 'ok' ? 'again' : room;
        }
        // Until publication the account names this reader as taker. A stale
        // fill has no frame page record to clear, even after an immediate reuse.
        for (let k = 0; k < length; k++)
        {
            if (generations[k] === NOT_READ)
            {
                continue;
            }
            const frame = first + k;
            const generation = generations[k];
            const page = got[next].page;
            const filling = clean(stateOf(frame));
            const how = resume?.got ? resume.how : readInto(frame, generation, page);
            let done = 0;
            // cold loop: a page read back from disk or filled by the source
            const result = finish(()=>{
                done = publishRead(frame, generation, page, how);
                // The page is the frame's or given back: only those after it are to undo.
                next++;
                generations[k] = NOT_READ;
                return done === READ_STALE ? 'later' : done === READ_THREW && undo();
            });
            if (done === READ_THREW)
            {
                throw chargeThrew;
            }
            if (result === null)
            {
                // Given up for the lock, and what the read came to is said all the same.
                return combine((how & HOW_READ) === 0 && restoreState(frame, generation)
                    && notRead(filling, how) === READ_FAILED ? 'failed' : answer, 'later');
            }
            if (result === 'later')
            {
                return combine(answer, 'later');
            }
            if (done !== READ_DONE)
            {
                answer = combine(answer, done === READ_FAILED ? 'failed' : 'later');
            }
            else if (!filling)
            {
                // The copy on the disk is of no use now: the frame is in memory.
                try
                {
                    dropFromFile(frame, generation);
                }
                catch (e){
                    if (next < got.length)
                    {
                        finish(undo);
                    }
                    throw e;
                }
            }
        }
        return answer;
    };

    /**
     * Each frame of `generations` (from `first`) taken to read back and not read, where
     * it was. Under the lock; made once.
     *
     * @param {number} first @param {number[]} generations
     */
    const unreadAll = (first, generations)=>{
        for (let k = 0; k < generations.length; k++)
        {
            if (generations[k] !== NOT_READ
                && restoreState(first + k, generations[k]))
            {
                unread(first + k);
            }
        }
    };
    /**
     * Each frame of `[first, first + length)` kept elsewhere, clean and not made its own,
     * whose source names a body of the cache holding all 64 KiB of it at a page of the
     * account (`FrameSource.body`), mapped onto that page. Lookup and cold raises run
     * outside the lock. A reader enters and publishes under it with a transfer mark.
     *
     * @param {number} first @param {number[]} generations @param {number[]} expected
     * @param {(work: () => boolean | 'later') => boolean | 'later' | null} finish
     * @param {ReturnType<typeof prepareOne>} [prepared]
     * @returns {'ok' | 'failed' | 'later'}
     */
    const lendAll = (first, generations, expected, finish, prepared)=>{
        if (prepared !== undefined && !prepared)
        {
            return prepared === false ? 'failed' : 'ok';
        }
        const length = generations.length;
        // finish runs the publication synchronously or queues only its rollback.
        let k = 0;
        /** @type {Parameters<typeof mapPrepared>[2]} */
        let candidate;
        const publish = ()=>mapPrepared(first + k, generations[k], candidate);
        for (; k < length; k++)
        {
            const frame = first + k;
            const generation = generations[k];
            const state = stateOf(frame);
            if (generation === NOT_READ || !sameGeneration(frame, generation)
                || !clean(state) || (state & OWN) !== 0)
            {
                continue;
            }
            const result = prepared ?? prepareOne(frame, generation);
            if (result === false)
            {
                return 'failed';
            }
            if (!result)
            {
                continue;
            }
            candidate = result;
            const mapped = finish(publish);
            if (mapped === null || mapped === 'later')
            {
                return 'later';
            }
            if (mapped)
            {
                generations[k] = NOT_READ;
                // Only account for our publication, never a later replacement.
                expected[k] = (generation + 1) | 0;
            }
        }
        return 'ok';
    };
    /**
     * Enter the record with a mark in the same atomic step. Only a new page takes
     * this hold. An existing page already has one, so even a stopped duplicate
     * lend must return the extra reader.
     * @param {number} frame @param {number} generation
     * @param {{ found: { id: number, nameAt: number, epoch: number },
     *     name: string, offset: number }} candidate
     * @returns {boolean | 'later'}
     */
    const mapPrepared = (frame, generation, { found, name, offset })=>{
        const state = restoreState(frame, generation);
        if (!state)
        {
            return 'later';
        }
        if (!holds || !clean(state) || (state & OWN) !== 0 || !cacheIsTheSpaces(true))
        {
            return false;
        }
        const { index } = holds;
        const hold = found.id;
        if (!startTransfer(index, hold))
        {
            return false;
        }
        let keep = false;
        try
        {
            if (!index.enter(hold, TRANSFER)
                || !index.holds(hold, found.nameAt, name.length, found.epoch))
            {
                return false;
            }
            const record = index.at(hold);
            const its = index.cover(hold);
            const page = (wordPlace(its[record + R_OFFSET]) + offset) / FRAME_BYTES;
            if (!Number.isInteger(page) || !(offset >= 0)
                || offset + FRAME_BYTES > its[record + R_LENGTH]
                || page < pages.first || page >= pages.first + ram)
            {
                return false;
            }
            const extra = lendTo(frame, page, hold);
            keep = extra === false;
            if (keep)
            {
                holds.lent();
            }
            return extra !== null;
        }
        finally
        {
            index.finishTransfer(hold, transferOwner, keep);
            Atomics.store(words, H_TRANSFER, 0);
            finishFirstLend(false);
        }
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
            advanceGeneration(frame);
            kindTo(frame, RESIDENT);
            count1('cancelled');
        }
        else if ((now === RESIDENT || now === LENT) && (entry & FRAME_TRIMMED) !== 0)
        {
            remap(frame, 0);
            count1('touched');
        }
        else if ((now === RESIDENT || now === ALIAS || now === LENT) && (entry & FRAME_CHECK) !== 0)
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
                advanceGeneration(to);
                writeEntry(to, -1);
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
        // Lent frames pinned: on pages no frame of the space owns, found by their frames.
        for (let frame = 0; frame < count && left > 0; frame++)
        {
            const index = fw(frame, F_STATE);
            if (index < 0)
            {
                frame = ((frame >>> CHUNK_SHIFT) + 1) * CHUNK_FRAMES - 1;
                continue;
            }
            const state = Atomics.load(all, index);
            if (state >= PIN && (state & KIND) === LENT)
            {
                left--;
                pins += state >>> PIN_SHIFT;
                setState(frame, state & (PIN - 1));
            }
        }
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
                advanceGeneration(to);
                writeEntry(to, -1);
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
            // A lent frame's page is the cache's: it moves to no frame.
            if ((stateOf(to + k) & KIND) !== FREE || (stateOf(first + k) & KIND) === LENT)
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
            advanceGeneration(there);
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
            writeEntry(frame, -1, FRAME_OUT | (frameBits(table, frame)
                & FRAME_CLOSED));
            advanceGeneration(frame);
            own(page, there);
            setState(frame, zeroOf(state & (PIN - 1)));
        }
        count1('detached', pinned);
        return 'ok';
    };
    /** The crate, where this opening pins by it, and the word its space is told of at.
     * @type {import('./kernel.js').Kernel | null} */
    let crate = null;
    let toldWord = 0;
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
                advanceGeneration(frame);
                kindTo(frame, RESIDENT);
                count1('cancelled');
            }
            else if ((state & KIND) !== RESIDENT && (state & KIND) !== LENT)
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
    /** Throws where `[first, first + length)` are no frames of the space.
     * @param {number} first @param {number} length */
    const inSpace = (first, length)=>{
        live();
        if (!(Number.isInteger(first) && Number.isInteger(length) && first >= 0 && length > 0
            && first + length <= count))
        {
            throw new RangeError(`frames: ${length} frames from ${first} in a space of ${count}`);
        }
    };
    /**
     * `release` of the `length` frames from `first`.
     *
     * @param {number} first @param {number} length @param {number} [epoch]
     */
    const releaseFrames = (first, length, epoch)=>{
        const end = first + length;
        if (crate !== null && !debug && crate.space_unpin(toldWord, first, length,
            epoch ?? Atomics.load(words, EPOCH_AT)) === 1)
        {
            return true;
        }
        movedFreed = 0;
        const released = epoch === undefined || epoch === Atomics.load(words, EPOCH_AT)
            ? locked(unpin, first, end) : locked(unpinSince, first, end, epoch);
        if (movedFreed > 0)
        {
            count1('freed', movedFreed);
            settle();
        }
        count1(released ? 'releases' : 'badReleases', released ? length : 1);
        return released;
    };
    /**
     * Pins the frames of `[first, first + length)`, each read back first where it is
     * on the disk: `ok` with every one pinned and resident, else none pinned. A
     * frame answered `later` is passed and the rest looked at, so a range answers
     * `later` only where no frame of it failed. A resident range makes nothing. `NOT_TOGETHER`
     * where as many looks as twice its frames found one of them away.
     *
     * @param {number} first @param {number} length @returns {FrameAnswer | typeof NOT_TOGETHER}
     */
    const pinTogether = (first, length)=>{
        /** @type {{ waited: number } | undefined} */
        let budget;
        /** Where the look goes on from: the frames before it are resident, or `later`. */
        let from = first;
        let later = false;
        for (let steps = 0; steps <= 2 * length; steps++)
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
            // Another space can write an alias at any time. It cannot be
            // offered as a stable private loan.
            if (kind === ALIAS)
            {
                return 'failed';
            }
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
                got = restore(blocked, end - blocked, budget ??= { waited: 0 });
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
                if (rollback !== null)
                {
                    return 'later';
                }
                later = true;
                from = end;
            }
            else if (got !== 'ok')
            {
                return got;
            }
        }
        return NOT_TOGETHER;
    };
    /**
     * `pinTogether`, and where short of room each frame brought back had another of them go, which
     * could go on for ever: one after another then, each held from there on, all let go of where
     * one cannot be had.
     *
     * @param {number} first @param {number} length @returns {FrameAnswer}
     */
    const pinFrames = (first, length)=>{
        const together = pinTogether(first, length);
        if (together !== NOT_TOGETHER)
        {
            return together;
        }
        count1('pinsApart');
        let held = 0;
        try
        {
            while (held < length)
            {
                const one = pinTogether(first + held, 1);
                if (one !== 'ok')
                {
                    return one === NOT_TOGETHER ? 'later' : one;
                }
                held++;
            }
            held = 0;
            return 'ok';
        }
        finally
        {
            held > 0 && releaseFrames(first, held);
        }
    };
    /** `pinFrames` by the crate where they are on their pages, as nearly always; all else is for
     * the look here. @param {number} first @param {number} length */
    const pinHere = (first, length)=>(crate !== null
        && crate.space_pin(toldWord, first, length) === 1 ? 'ok' : pinFrames(first, length));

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
        /** @param {number} ticket */
        const consider = ticket=>{
            if (ticket > 0)
            {
                oldest = oldest === 0 ? ticket : quiet.older(oldest, ticket);
            }
        };
        if (Atomics.load(words, H_GIVING) + Atomics.load(words, H_LEAVING) + inState(EVICTING) > 0)
        {
            eachWaiting(page=>{
                consider(Atomics.load(words, pw(page, P_GIVE)));
                consider(-Atomics.load(words, pw(page, P_LENT)));
                const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
                if (frame >= 0 && flagless(frame) === EVICTING)
                {
                    consider(get(frame, F_TICKET));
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
        changing();
        repairTransfer();
        repairJoin(dead);
        // P_OWNER can be newer than the account's held count. Clear owners
        // directly and rebuild the count once from the surviving words below.
        let changed = 0;
        for (let page = pages.first; page < pages.first + ram; page++)
        {
            if (references(page) > 0)
            {
                Atomics.store(words, pw(page, P_STAMP), RECOUNT);
            }
            const ticket = Atomics.load(words, pw(page, P_GIVE));
            if (ticket === -dead)
            {
                // Recover a current write as resident, or release a stale
                // write in the orphan pass below.
                Atomics.store(words, pw(page, P_GIVE), 0);
            }
            else if (ticket > 0)
            {
                // A stopped return may already have retaken the page. The
                // account reclaims that take. Never touch a new placement.
                if (pages.framer(page) !== place)
                {
                    Atomics.store(words, pw(page, P_GIVE), 0);
                }
                Atomics.store(words, pw(page, P_OWNER), 0);
            }
        }
        /**
         * Frame `frame` lets go of page `page` where it records it: given back once
         * quiet, where it is still taken as the frame's and not on its way already.
         *
         * @param {number} frame @param {number} page
         */
        const letGo = (frame, page)=>{
            if (!owns(page, frame) || Atomics.load(words, pw(page, P_GIVE)) < 0)
            {
                return;
            }
            if (pages.framer(page) === place && Atomics.load(words, pw(page, P_GIVE)) === 0)
            {
                queueGive(page);
            }
            Atomics.store(words, pw(page, P_OWNER), 0);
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
            const itsOwn = owns(page, frame) && pages.framer(page) === place
                && Atomics.load(words, pw(page, P_GIVE)) === 0;
            const deads = (kind === WRITING || kind === RESTORING)
                && get(frame, F_TICKET) === dead;
            let now = state;
            if (kind === ALIAS)
            {
                if (get(frame, F_TICKET) === dead)
                {
                    // The view ended. Never install a fresh zero page in
                    // its place. Any surviving mappings keep the bytes.
                    const size = groupSize(page);
                    Atomics.store(words, pw(page, P_OWNER), GROUP - LOST_GROUP - size);
                    writeEntry(frame, -1);
                    advanceGeneration(frame);
                    put(frame, F_STATE, FREE);
                    count1('aliasesLost');
                    setPage(frame, 0);
                    changed++;
                    wake(all, fw(frame, F_STATE), HEAD + H_SLEEPS);
                }
                else
                {
                    Atomics.add(words, pw(page, P_STAMP), 1);
                }
                return;
            }
            if (kind === LENT)
            {
                // An unmap, a discard or an `own` cut short after its entry went: finished
                // as its entry says - unmapped, or let go of to its source. Else its
                // entry made whole on the body's page.
                if ((entry & FRAME_OUT) !== 0 || isUnmapped(table, frame, nullFrame))
                {
                    advanceGeneration(frame);
                    now = (entry & FRAME_OUT) === 0 ? FREE : zeroOf(state);
                }
                else if (frameAt(table, frame) !== physicalOf(page))
                {
                    remap(frame, 0);
                }
            }
            else if (kind === RESIDENT || kind === EVICTING)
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
                    writeEntry(frame, -1, FRAME_OUT | (entry & FRAME_CLOSED));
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
                writeEntry(frame, -1);
            }
            else if (((now & KIND) === ON_DISK || (now & KIND) === RESTORING
                || (now & KIND) === ZERO) && (frameBits(table, frame) & FRAME_OUT) === 0)
            {
                writeEntry(frame, -1, outBits);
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
        // A stopped detach, private copy or chunk creation can leave a
        // record with no corresponding frame or directory entry.
        for (let page = pages.first; page < pages.first + ram; page++)
        {
            const owner = Atomics.load(words, pw(page, P_OWNER));
            if (owner > 0 && pageOf(owner - 1) !== page
                || owner < 0 && owner > GROUP && Atomics.load(words, DIR - owner - 1) !== page)
            {
                letGo(owner - 1, page);
            }
        }
        // A pending page already has a ticket and no mapping. Restore its wait
        // even if the previous holder stopped before publishing the bit or count.
        let leaving = 0;
        for (let page = pages.first; page < pages.first + ram; page++)
        {
            const lent = Atomics.load(words, pw(page, P_LENT));
            if (lent < 0)
            {
                leaving++;
                waiting(page);
            }
            else if (lent !== 0)
            {
                Atomics.store(words, pw(page, P_LENT), LEAVE_RECOUNT);
            }
        }
        Atomics.store(words, H_LEAVING, leaving);
        everyFrame(frame=>{
            if ((stateOf(frame) & KIND) === LENT)
            {
                Atomics.add(words, pw(pageOf(frame), P_LENT), 1);
            }
        });
        // Only a page newly left without a frame needs a fresh ticket.
        for (let page = pages.first; page < pages.first + ram; page++)
        {
            const lent = Atomics.load(words, pw(page, P_LENT));
            if (lent === LEAVE_RECOUNT)
            {
                queueLeave(page);
            }
            else if (lent > LEAVE_RECOUNT)
            {
                Atomics.store(words, pw(page, P_LENT), lent & ~LEAVE_RECOUNT);
            }
        }
        // The pages this space holds made again from the words: its word on the account.
        let mine = 0;
        Atomics.store(words, H_DRAIN, 0);
        for (let page = pages.first; page < pages.first + ram; page++)
        {
            const refs = references(page);
            if (refs === RECOUNT || refs < 0)
            {
                waitAlias(page);
            }
            if (refs === RECOUNT)
            {
                // A reference was the last local one. A quiet ticket also
                // covers anyone still reading a mapping cut short by death.
                Atomics.store(words, pw(page, P_STAMP), -quiet.ticket());
            }
            else if (refs > RECOUNT)
            {
                Atomics.store(words, pw(page, P_STAMP), refs - RECOUNT);
            }
            mine += Atomics.load(words, pw(page, P_OWNER)) > 0 ? 1 : 0;
        }
        pages.holdNow(space, mine);
        // The counts made again from the words.
        const kinds = new Array(LENT + 1).fill(0);
        let charges = 0;
        let pinned = 0;
        let pins = 0;
        let offered = 0;
        let takeable = 0;
        let walked = 0;
        everyFrame(frame=>{
            const state = stateOf(frame);
            if ((state & KIND) !== ALIAS)
            {
                kinds[state & KIND]++;
            }
            charges += charged(state) ? 1 : 0;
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
        pages.commitNow(space, charges);
        Atomics.store(words, H_UNCHARGED, walked - kinds[FREE] - charges);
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
            if (lostGroup(page) && references(page) > 0)
            {
                const size = groupSize(page);
                if (size && references(page) === 1)
                {
                    // Drain after releasing this space's frame lock.
                    waitAlias(page);
                }
                else
                {
                    Atomics.store(words, pw(page, P_OWNER), GROUP - size);
                }
            }
            const given = Atomics.load(words, pw(page, P_GIVE)) > 0;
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

    /** The frames of the charge the commit limit refused since a call that asks again began. */
    let pastLimit = 0;
    /**
     * Whether what was `refused` is to be asked once more: the commit limit refused its charge,
     * and the keeper, asked now, said what it may give anew (`Pages.weighedAnew`) - pages let go
     * of in its segments since it last looked count as the run's own till then. Out of the frames'
     * lock, as it may wait: a map, a frame of a file made its program's own, one filled as such.
     *
     * @param {boolean} refused
     */
    const chargedAnew = refused=>{
        return refused && pastLimit > 0 && pages.weighedAnew(pastLimit);
    };
    /**
     * `frames` frames more charged (`Pages.commit`), or none and counted (`overCommit`)
     * where the charge would pass the commit limit; with `past` charged all the same,
     * and counted. Under the lock.
     *
     * @param {number} frames @param {boolean} [past]
     * @param {number} [taking]  pages this thread took for them, not placed yet
     */
    const chargeFor = (frames, past = false, taking = 0)=>{
        if (frames > 0 && !pages.commit(space, frames, false, taking))
        {
            count1('overCommit');
            pastLimit = past ? 0 : frames;
            return past && pages.commit(space, frames, true);
        }
        return true;
    };

    /**
     * Whether a frame in `state` is one `map` gives a page: backed with no page and no
     * source (`ZERO`) - the one way a frame comes to a zeroed page.
     *
     * @param {number} state
     */
    const backableIn = state=>(state & ~(OFFERED | LOST)) === ZERO;
    /** @param {number} frame */
    const backable = frame=>backableIn(stateOf(frame));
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
     * @param {number} [taking]  pages taken for them already
     * @returns {FrameAnswer}
     */
    const backFrames = (first, end, state, taking = 0)=>{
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
        if (!chargeFor(charged(state) ? charge : 0, false, taking))
        {
            return 'failed';
        }
        for (let frame = first; frame < end; frame++)
        {
            if (stateOf(frame) === FREE)
            {
                writeEntry(frame, -1, FRAME_OUT);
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
            locked(placeChunk, chunk, page);
        }
        return 'ok';
    };
    /**
     * Page `page`, zeroed, made chunk `chunk`'s state page under the lock, or given
     * back where another thread made one first (`stateFor`). Apart from `stateFor`'s
     * walk: a closure there would make each chunk's bindings a context of their own,
     * a cost every chunk with its page already would pay.
     *
     * @param {number} chunk @param {number} page
     */
    const placeChunk = (chunk, page)=>{
        if (Atomics.load(words, DIR + chunk) === 0)
        {
            Atomics.store(words, pw(page, P_OWNER), -(chunk + 1));
            Atomics.store(words, DIR + chunk, page);
            pages.placed(page, 1, STATES);
        }
        else
        {
            pages.give(page);
        }
    };

    /**
     * Whether frame `frame` is one a `map` gives a page: backable, or, where the map
     * backs its range still (`backing`), not backed yet - by one read of its state, as
     * a map over frames mapped already reads each once.
     *
     * @param {number} frame @param {boolean} backing
     */
    const toPlace = (frame, backing)=>{
        const state = stateOf(frame);
        return backableIn(state) || backing && state === FREE;
    };
    const faultPage = -2;
    /**
     * `mapRange`'s run under the lock: the pages `got` placed in the frames from `frame`
     * on, each still backable; first, where `first` is not negative, frames
     * `[first, end)` backed (`backFrames`), its answer where that is not `ok`. Apart
     * from `mapRange`'s walk: a closure there would make each frame's bindings a
     * context of their own, a cost every frame it passes would pay.
     *
     * @param {number} frame @param {{ page: number, given: boolean }[]} got
     * @param {number} first @param {number} end @returns {FrameAnswer}
     */
    const placeTaken = (frame, got, first, end)=>{
        if (got.length && (!fits(got.length) || !mayLie(frame, got)))
        {
            return 'later';
        }
        if (first >= 0)
        {
            const answer = backFrames(first, end, ZERO, got.length);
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
                zero(bytesTo((page + 1) * FRAME_BYTES), page * FRAME_BYTES, FRAME_BYTES);
            }
            setPage(placed, page);
            own(page, placed);
            pages.placed(page, 1, framed);
            advanceGeneration(placed);
            mapTo(placed, page, frameBits(table, placed) & FRAME_CLOSED);
            kindTo(placed, RESIDENT);
            count1('mapped');
            if (first === faultPage)
            {
                count1('zeroFaults');
            }
        }
        return 'ok';
    };
    /**
     * The frames of `[first, end)` a refused map backed and gave no page, not backed again: a
     * frame of a window read by plain accesses has its page or is not there. Under the lock;
     * made once.
     *
     * @param {number} first @param {number} end
     */
    const unbackEmpty = (first, end)=>{
        for (let frame = first; frame < end; frame++)
        {
            if (flagless(frame) === ZERO && (stateOf(frame) & SOURCE) === 0)
            {
                changeSources(frame, frame + 1, null, []);
            }
        }
    };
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
        if (backing && first < homes() && !topOver(Math.min(end, homes())))
        {
            return 'failed';
        }
        const placed = backing ? -1 : faultPage;
        let turns = 0;
        for (let frame = first; frame < end;)
        {
            if (!toPlace(frame, backing))
            {
                frame++;
                continue;
            }
            let last = frame + 1;
            const edge = homes();
            while (last < end && last !== edge && toPlace(last, backing))
            {
                last++;
            }
            const got = takeFor(frame, last - frame);
            const busy = homeBusy;
            /** @type {FrameAnswer} */
            let backed;
            // The pages handed to no frame go back, the frames' lock let go of, however
            // the section ends: a charge refused, or a lock of the account held.
            try
            {
                backed = locked(placeTaken, frame, got, backing ? first : placed, end);
                backing = false;
            }
            finally
            {
                giveUnplaced(got);
            }
            if (backed !== 'ok')
            {
                return backed;
            }
            if (got.length > 0 && busy)
            {
                // As far as homes were to be had: the one that was not is looked at for itself.
                frame += got.length;
                continue;
            }
            if (got.length < last - frame && busy)
            {
                // Homes, each its own: no run is to be asked for whoever waits.
                pages.apart();
                settle();
                count1('later');
                return 'later';
            }
            if (got.length < last - frame)
            {
                const room = makeRoom(last - frame - got.length);
                if (room !== 'ok')
                {
                    return room;
                }
                // Room made and had by others each time: waited for in turn, not run round for.
                turns = got.length > 0 ? 0 : turns + 1;
                if (turns > ROOM_TURNS)
                {
                    count1('later');
                    return 'later';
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
        // A stopped repairer can hold the account guard itself. Fence
        // before taking either lock so lockOwned can break both.
        identity.identities.fence(opening);
        return coordinated(recoverOpening, opening);
    };
    /** @param {number} opening */
    const recoverOpening = opening=>{
        const recovered = lockedFor(opening, repair, opening);
        if (aliases() || Atomics.load(words, H_DRAIN))
        {
            for (let there = 0; there < pages.spaces; there++)
            {
                if (there !== place)
                {
                    otherAt(there)?.repairAliases(opening);
                }
            }
            drainAliases(true);
        }
        // Whose a pin is, nothing says: what is left pinned is the host's to let go
        // of, as it keeps the loans its threads made, and shown here.
        Atomics.store(words, C('pinsAtGone'), Atomics.load(words, H_PINS));
        // The frames' records first, then the account: a page the frames record (or
        // give back once quiet) is theirs, its taker cleared; the rest go back.
        // A frame's page placed as this space's frame's (`framedBy`), so any thread finds it.
        pages.gone(opening, page=>(Atomics.load(words, pw(page, P_OWNER)) > 0 ? framed
            : Atomics.load(words, pw(page, P_OWNER)) !== 0
                || Atomics.load(words, pw(page, P_GIVE)) !== 0));
        count1('recovered', recovered);
        return recovered;
    };

    const aliases = ()=>0 - inState(FREE) - inState(RESIDENT) - inState(EVICTING)
        - inState(WRITING) - inState(ON_DISK) - inState(RESTORING) - inState(ZERO)
        - inState(LENT);

    // During share a negative ticket holds the original page. Neither
    // the old destination nor the source is given back before commit.
    /** @param {number} dead */
    const repairJoin = dead=>{
        const joining = Atomics.load(words, H_JOIN);
        if (Math.abs(joining) !== dead)
        {
            return;
        }
        const first = Atomics.load(words, H_FIRST);
        const size = Atomics.load(words, H_LENGTH);
        if (size < 0)
        {
            finishTakeBack(first, -size, joining < 0);
            return;
        }
        for (let frame = first; frame < first + size; frame++)
        {
            const old = -get(frame, F_TICKET);
            if (joining < 0)
            {
                put(frame, F_TICKET, dead);
                const page = pageOf(frame);
                if (references(page) <= 0)
                {
                    nameGroup(page, frame === first ? size : 0, 1);
                }
            }
            else if (old > 0)
            {
                const page = old - 1;
                if (pages.framer(page) !== place && !pages.frameShared(page, place))
                {
                    throw new Error('frames: a stopped share lost its resident page');
                }
                own(page, frame);
                setPage(frame, page);
                setState(frame, RESIDENT);
                remap(frame, 0);
                put(frame, F_TICKET, 0);
            }
        }
        Atomics.store(words, H_JOIN, 0);
    };

    /** @param {number} page */
    const references = page=>Atomics.load(words, pw(page, P_OWNER)) <= GROUP
        ? Atomics.load(words, pw(page, P_STAMP)) : 0;
    /** @param {number} page */
    const groupSize = page=>(GROUP - Atomics.load(words, pw(page, P_OWNER))) & (LOST_GROUP - 1);
    /** @param {number} page */
    const lostGroup = page=>Atomics.load(words, pw(page, P_OWNER)) <= GROUP - LOST_GROUP;
    /** @param {number} page @param {number} size @param {number} refs */
    const nameGroup = (page, size, refs)=>{
        cancelRestore(page);
        Atomics.store(words, pw(page, P_STAMP), refs);
        Atomics.store(words, pw(page, P_OWNER), GROUP - size);
    };
    /** A passed ticket still records a page until its last owner reaps it.
     * @param {number} page */
    const alias = page=>{
        const refs = references(page);
        return refs < 0 && quiet.passed(-refs) ? 0 : refs;
    };
    // All changes are serialized by the binding guard. Invalidate the
    // hint first so a stopped publisher cannot hide a new ticket.
    const wakeRestores = ()=>{
        const pending = Atomics.load(words, H_DRAIN);
        if (pending < 0)
        {
            Atomics.store(words, H_DRAIN, -pending);
        }
    };
    /** Publish the wait set and count before making a ticket or
     * retry visible. A walk under the guard reaps an unused bit.
     * @param {number} page */
    const waitAlias = page=>{
        wakeRestores();
        waiting(page);
        Atomics.add(words, H_DRAIN, 1);
    };
    /** Record both endpoints before changing the wait set. A stopped
     * publisher can leave either the bit or the marker incomplete.
     * @param {number} page @param {boolean} retire */
    const publishWait = (page, retire)=>{
        Atomics.store(all, journalAt + 1, retire ? -place - 1 : place + 1);
        Atomics.store(all, journalAt, pages.first - page - 1);
        waitAlias(page);
        markWait(page, retire);
        Atomics.store(all, journalAt, 0);
    };
    /** @param {number} page @param {boolean} retire */
    const markWait = (page, retire)=>{
        if (retire)
        {
            if (references(page) > 0)
            {
                Atomics.store(words, pw(page, P_STAMP), -quiet.ticket());
            }
        }
        else
        {
            Atomics.store(words, pw(page, P_OWNER), GROUP - LOST_GROUP - groupSize(page));
        }
    };
    /** Replay can itself stop. Recount instead of adding a second
     * time if the original publisher already counted the page.
     * @param {number} page @param {boolean} retire */
    const resumeWait = (page, retire)=>{
        waiting(page);
        markWait(page, retire);
        remainingAliases = 0;
        eachWaiting(countAliasWait);
        Atomics.store(words, H_DRAIN, remainingAliases);
    };
    /** @param {number} page */
    const clearAlias = page=>{
        if (references(page) < 0)
        {
            Atomics.store(words, pw(page, P_OWNER), 0);
            waitsNoMore(page);
            Atomics.sub(words, H_DRAIN, 1);
        }
    };
    /** @param {number} page */
    const sole = page=>{
        if (alias(page) !== 1)
        {
            return false;
        }
        for (let there = 0; there < pages.spaces; there++)
        {
            if (there !== place && otherAt(there)?.alias(page))
            {
                return false;
            }
        }
        return true;
    };
    /** @param {number} page */
    const forgetTickets = page=>{
        for (let there = 0; there < pages.spaces; there++)
        {
            otherAt(there)?.clearAlias(page);
        }
    };
    /** @param {number} first @param {number} size */
    const takeBack = (first, size)=>{
        if (!fits(size))
        {
            return false;
        }
        for (let frame = first; frame < first + size; frame++)
        {
            if (stateOf(frame) !== ALIAS || !sole(pageOf(frame)))
            {
                return false;
            }
        }
        // A stopped claimant must never leave a live page recorded
        // as a private take that an unrelated space's gone can free.
        Atomics.store(words, H_FIRST, first);
        Atomics.store(words, H_LENGTH, -size);
        Atomics.store(words, H_JOIN, id);
        let claimed = 0;
        try
        {
            while (claimed < size)
            {
                if (!pages.frameShared(pageOf(first + claimed), place))
                {
                    return false;
                }
                claimed++;
            }
        }
        finally
        {
            if (claimed < size)
            {
                finishTakeBack(first, claimed, false);
            }
        }
        Atomics.store(words, H_JOIN, -id);
        finishTakeBack(first, size, true);
        return true;
    };
    /** Replayable under both locks. Before commit the frame records
     * are unchanged. After commit every page already names the space.
     * @param {number} first @param {number} size @param {boolean} commit */
    const finishTakeBack = (first, size, commit)=>{
        for (let frame = first; frame < first + size; frame++)
        {
            const page = pageOf(frame);
            if (!commit)
            {
                pages.unframe(page, place);
                continue;
            }
            forgetTickets(page);
            cancelRestore(page);
            own(page, frame);
            if (stateOf(frame) === ALIAS)
            {
                advanceGeneration(frame);
                setState(frame, RESIDENT);
            }
            Atomics.store(words, pw(page, P_STAMP), 0);
        }
        Atomics.store(words, H_JOIN, 0);
    };
    /** A positive lost-group head counts as one deferred restoration.
     * @param {number} page */
    const cancelRestore = page=>{
        if (lostGroup(page) && references(page) > 0)
        {
            wakeRestores();
            Atomics.store(words, pw(page, P_OWNER), GROUP - groupSize(page));
            waitsNoMore(page);
            Atomics.sub(words, H_DRAIN, 1);
        }
    };
    /** Record the retry in the survivor before dropping a peer's ticket.
     * Never enter with a frame lock held. Never split a surviving binding.
     * @param {number} page */
    const restoreSole = page=>{
        const size = groupSize(page);
        if (!size || references(page) !== 1)
        {
            return;
        }
        if (!lostGroup(page))
        {
            publishWait(page, false);
        }
        if (!fits(size) || !sole(page))
        {
            return;
        }
        for (let frame = 0; frame <= count - size; frame++)
        {
            if (stateOf(frame) === ALIAS && pageOf(frame) === page)
            {
                // A public settle may run on the main thread. A busy
                // frame lock leaves the retry on this page as well.
                locked(takeBack, frame, size, undefined, undefined, false);
                return;
            }
        }
    };
    /** @param {number} page @param {boolean} recover @param {boolean} ending */
    const drainPage = (page, recover, ending)=>{
        let delayed = false;
        let liveCount = 0;
        /** @type {Inner | null} */
        let last = null;
        for (let there = 0; there < pages.spaces; there++)
        {
            const peer = otherAt(there);
            const refs = peer?.alias(page) ?? 0;
            if (refs > 0)
            {
                liveCount += refs;
                last = peer;
            }
            delayed ||= refs < 0;
        }
        if (liveCount)
        {
            // Never take a second space lock from separate(). Restoration
            // is requested only by drainAliases, outside all frame locks.
            if (recover && liveCount === 1)
            {
                last?.restoreSole(page);
            }
            else if (liveCount > 1)
            {
                // A new binding may have joined during the retry.
                cancelRestore(page);
            }
            if (!alias(page))
            {
                clearAlias(page);
            }
            return !ending || !alias(page);
        }
        if (delayed)
        {
            return false;
        }
        // Retiring placements remain marked until all tickets have
        // been cleared, even if the worker returning one is stopped.
        return references(page) >= 0 || pages.returnShared(page, forgetTickets);
    };
    // A worker can stop after removing a ticket but before decrementing
    // H_DRAIN in another space. Recount during the existing sparse walk.
    // The binding guard serializes walks and changes to these records.
    let remainingAliases = 0;
    let onlyRestores = true;
    /** @param {number} page @param {boolean} recover @param {boolean} ending */
    const drainWaiting = (page, recover, ending)=>{
        const refs = references(page);
        let done = true;
        if (refs < 0)
        {
            done = drainPage(page, recover || lostGroup(page), ending);
        }
        else if (refs > 0 && lostGroup(page))
        {
            drainPage(page, true, false);
        }
        else
        {
            refreshWait(page, true);
            return true;
        }
        countAliasWait(page);
        return done;
    };
    /** @param {number} page */
    const countAliasWait = page=>{
        if (references(page) < 0)
        {
            onlyRestores = false;
            remainingAliases++;
        }
        else if (lostGroup(page))
        {
            remainingAliases++;
        }
    };
    /** @param {boolean} recover @param {boolean} [ending] */
    const drainAliases = (recover, ending = false)=>{
        if (!Atomics.load(words, H_DRAIN))
        {
            return true;
        }
        remainingAliases = 0;
        onlyRestores = true;
        const done = eachWaiting(drainWaiting, recover, ending);
        const pending = onlyRestores && Atomics.load(words, H_MOST)
            ? -remainingAliases : remainingAliases;
        if (pending !== Atomics.load(words, H_DRAIN))
        {
            Atomics.store(words, H_DRAIN, pending);
        }
        return done;
    };
    /** A sibling may have been opened only by the coordinator that died.
     * Repair it through the account without recursively visiting siblings.
     * @param {number} dead */
    const repairAliases = dead=>{
        if (aliases() || Atomics.load(words, H_DRAIN) || Atomics.load(words, H_JOIN))
        {
            lockedFor(dead, repair, dead);
            drainAliases(true);
        }
    };

    /**
     * @param {BoundRange} range
     * @param {{page: number}[] | null} copy @param {number} offset
     */
    const separate = (range, copy, offset)=>{
        // Acquiring this frame lock can itself finish a stopped takeBack.
        // The old handle then owns no mapping to detach.
        if (!range.active())
        {
            range.done = true;
            return;
        }
        const { first, size } = range;
        let done = true;
        for (let i = 0; i < size; i++)
        {
            const frame = first + i;
            const old = pageOf(frame);
            advanceGeneration(frame);
            if (copy)
            {
                const page = copy[offset + i].page;
                own(page, frame);
                pages.placed(page, 1, framed);
                setPage(frame, page);
                remap(frame, 0);
                setState(frame, RESIDENT);
            }
            else
            {
                writeEntry(frame, -1,
                    FRAME_OUT | (frameBits(table, frame) & FRAME_CLOSED));
                setState(frame, ZERO);
                setPage(frame, 0);
            }
            const entry = pw(old, P_STAMP);
            if (Atomics.load(words, entry) === 1)
            {
                cancelRestore(old);
                publishWait(old, true);
                if (!drainPage(old, false, false))
                {
                    done = false;
                }
            }
            else
            {
                Atomics.sub(words, entry, 1);
            }
        }
        range.done = done;
    };

    /**
     * Writers are paused by the host. Reserve and copy the entire selection
     * before switching any frame. Ranges must be in ascending address order
     * in this opening. Only the last departing binding can return a group.
     * @param {FrameBinding[]} bindings
     */
    const makePrivateTogether = bindings=>{
        /** @type {BoundRange[]} */
        const ranges = [];
        let total = 0;
        let first = 0;
        let end = 0;
        for (const binding of bindings)
        {
            const range = handles.get(binding);
            if (!range?.active() || range.owner !== takeFor || range.first < end)
            {
                return false;
            }
            if (!total)
            {
                first = range.first;
            }
            ranges.push(range);
            total += range.size;
            end = range.first + range.size;
        }
        if (!total)
        {
            return false;
        }
        return privatize(ranges, first, total);
    };

    /** @param {BoundRange[]} ranges @param {number} first @param {number} total */
    const privatize = (ranges, first, total)=>{
        live();
        const got = takeFor(first, total);
        try
        {
            // Homes and other pages in turn, where some are another's.
            for (let more = got; homes() > 0 && more.length > 0 && got.length < total;)
            {
                more = takeFor(first + got.length, total - got.length);
                got.push(...more);
            }
            if (got.length !== total)
            {
                return false;
            }
            let nextPage = 0;
            for (const range of ranges)
            {
                for (let i = 0; i < range.size; i++)
                {
                    const page = range.page(i);
                    bytesOfPage(got[nextPage++].page).set(bytesOfPage(page));
                }
            }
            return coordinated(()=>locked(()=>{
                if (!fits(total) || ranges.some(range=>!range.active()))
                {
                    return false;
                }
                let laid = 0;
                for (const range of ranges)
                {
                    if (!mayLie(range.first, got.slice(laid, laid + range.size)))
                    {
                        return false;
                    }
                    laid += range.size;
                }
                let offset = 0;
                for (const range of ranges)
                {
                    separate(range, got, offset);
                    offset += range.size;
                }
                return true;
            }));
        }
        finally
        {
            giveUnplaced(got);
        }
    };

    const frames = {
        // Not among the others: an accessor there makes every call of the space's slower.
        __proto__: {
            /**
             * This thread's views of a window read by a constant, each begun at its first byte:
             * element `address` of `u8` is the byte at guest address `address`, `i32` and the
             * others by their width. As long as the window's top (`windowTopAt`): the same ones
             * till that rises, then made anew as they are next asked for. Null where `window` is,
             * and for readers of the table. What `windowStateAt` says holds for them.
             *
             * @type {import('./frames.js').WindowViews | null}
             */
            get windowViews(){
                const none = byTable || Atomics.load(words, WINDOW_AT + W_FRAMES) === 0;
                const top = none ? 0 : Atomics.load(words, WINDOW_AT + W_TOP);
                if (top > viewsTop || (viewsMade === null && !none))
                {
                    viewsMade = viewsOf(memory, homeOf(0) * PAGE_BYTES, top * FRAME_BYTES);
                    viewsTop = top;
                }
                return viewsMade;
            },
        },
        /**
         * The frames whose entry disagrees with their state, under the lock: a frame
         * of its own mapped anywhere but its page, or on a page another owns; one
         * away (evicting, written, on the disk, restoring, zero) mapped at all, or
         * read with no check. Such an entry reads another frame's bytes, or a page
         * given back. The first `named` of them, and how many in all.
         *
         * @param {number} [named]
         * @returns {{ checked: number, wrong: number, first: { frame: number,
         *     kind: number, bits: number, place: number, page: number, owner: number }[] }}
         */
        audit(named = 8){
            validate();
            return locked(()=>{
                const found = { checked: 0, wrong: 0,
                    first: /** @type {{ frame: number, kind: number, bits: number,
                        place: number, page: number, owner: number }[]} */ ([]) };
                for (let frame = 0; frame < count; frame++)
                {
                    const kind = flagless(frame) & KIND;
                    if (kind === FREE || kind === ALIAS || kind === LENT)
                    {
                        continue;
                    }
                    found.checked++;
                    const bits = frameBits(table, frame) & 0xffff;
                    const unmapped = isUnmapped(table, frame, nullFrame);
                    const page = pageOf(frame);
                    // Only a resident frame has a page (a ZERO one has none): its owner is
                    // read where the page lies in the RAM, and one past it is wrong.
                    const inRam = page >= pages.first && page < pages.first + ram;
                    const owner = inRam ? Atomics.load(words, pw(page, P_OWNER)) - 1 : -1;
                    const right = kind === RESIDENT
                        ? inRam && !unmapped && (bits & FRAME_OUT) === 0
                            && frameAt(table, frame) === physicalOf(page) && owner === frame
                        : unmapped || ((bits & FRAME_OUT) !== 0 && (bits & FRAME_CHECK) !== 0);
                    if (!right && found.wrong++ < named)
                    {
                        found.first.push({ frame, kind, bits,
                            place: unmapped ? -1 : frameAt(table, frame), page, owner });
                    }
                }
                return found;
            });
        },
        /**
         * A diagnostic sample only. The page can move before the next read.
         * @param {number} frame
         * @returns {'own' | 'shared' | 'lent' | 'unknown'}
         */
        kindOf(frame){
            validate();
            if (!(Number.isInteger(frame) && frame >= 0 && frame < count))
            {
                throw new RangeError(`frames: frame ${frame}`);
            }
            const kind = stateOf(frame) & KIND;
            return kind === RESIDENT ? 'own' : kind === ALIAS ? 'shared'
                : kind === LENT ? 'lent' : 'unknown';
        },
        /**
         * Borrow a complete live binding through another opening. The
         * source grants no control over the original mapping. Revalidate
         * the owner and generation under the guard when share consumes it.
         * @param {number} from @param {number} length
         * @returns {SharedFrameSource | null}
         */
        sharedAt(from, length){
            rangeOf(from, length);
            const first = rangeFirst;
            const size = rangeCount;
            if (from % FRAME_BYTES || length % FRAME_BYTES)
            {
                return null;
            }
            return coordinated(()=>{
                // A third thread can acquire the account guard before
                // the source's frame lock has been repaired. A committed
                // takeBack still looks like an alias until its replay.
                if (stateOf(first) !== ALIAS || groupSize(pageOf(first)) !== size
                    || pages.framer(pageOf(first)) >= 0)
                {
                    return null;
                }
                const owner = get(first, F_TICKET);
                const generation = get(first, F_GEN);
                if (!identity.identities.live(owner))
                {
                    return null;
                }
                const source = { from, length };
                handles.set(source, { first, size, owner: frames, done: false, cancelRestore,
                    memory, at: pages.at, start: pages.first, count: pages.count,
                    page: i=>pageOf(first + i),
                    active: ()=>!closed && stateOf(first) === ALIAS
                        && get(first, F_GEN) === generation && get(first, F_TICKET) === owner
                        && identity.identities.live(owner) });
                return source;
            });
        },

        /**
         * Share whole, already resident anonymous frames. The first call
         * transfers the physical pages in place. A subsequent call with a live
         * binding replaces a fresh destination of equal size in the same RAM.
         * A source from sharedAt works across openings. Readers in any
         * executor use the ordinary frame table.
         *
         * @param {number} from @param {number} length
         * @param {FrameBinding | SharedFrameSource} [other]
         * @returns {FrameBinding | null} null leaves the range unchanged
         */
        share(from, length, other){
            rangeOf(from, length);
            const first = rangeFirst;
            const size = rangeCount;
            const existing = other && handles.get(other);
            if (from % FRAME_BYTES || length % FRAME_BYTES || (other && !existing)
                || (existing && (!existing.active() || existing.memory !== memory
                    || existing.at !== pages.at || existing.start !== pages.first
                    || existing.count !== pages.count || existing.size !== size)))
            {
                return null;
            }
            // A page at a second address lies at one home at most: the frames are joined once
            // the window's readers know that some lie elsewhere.
            if (existing && first < homes() && !byTable)
            {
                mayStray();
            }
            if (existing && !byTable && !readersKnow())
            {
                return null;
            }
            const bound = coordinated(()=>locked(()=>{
                if (existing && (!existing.active()
                    || (first < homes() && !byTable && !mayStrayNow())))
                {
                    return false;
                }
                for (let frame = first; frame < first + size; frame++)
                {
                    // Validate every incoming page under the guard, even
                    // for handles issued before a worker stopped. Recovery
                    // of the source stays with its own frame lock.
                    if (stateOf(frame) !== RESIDENT || (get(frame, F_PAGE) & MOVED)
                        || pages.framer(pageOf(frame)) !== place
                        || (existing && pages.framer(existing.page(frame - first)) >= 0))
                    {
                        return false;
                    }
                }
                Atomics.store(words, H_FIRST, first);
                Atomics.store(words, H_LENGTH, size);
                Atomics.store(words, H_JOIN, id);
                try
                {
                    for (let i = 0; i < size; i++)
                    {
                        const frame = first + i;
                        const page = pageOf(frame);
                        put(frame, F_TICKET, -page - 1);
                        if (!existing)
                        {
                            if (!pages.unframe(page, place))
                            {
                                throw new Error('frames: a section lost its resident page');
                            }
                            own(page, -1);
                        }
                        setPage(frame, existing ? existing.page(i) : page);
                        advanceGeneration(frame);
                        remap(frame, 0);
                        setState(frame, ALIAS);
                    }
                }
                catch (e){
                    repairJoin(id);
                    throw e;
                }
                Atomics.store(words, H_JOIN, -id);
                for (let i = 0; i < size; i++)
                {
                    const frame = first + i;
                    const page = pageOf(frame);
                    const refs = references(page);
                    if (refs < 0)
                    {
                        clearAlias(page);
                    }
                    nameGroup(page, i ? 0 : size, refs > 0 ? refs + 1 : 1);
                    const old = -get(frame, F_TICKET) - 1;
                    put(frame, F_TICKET, id);
                    if (existing)
                    {
                        giveWhenQuiet(old);
                    }
                }
                // A new mapping cancels the source's pending restoration
                // even if its own settle is skipping a full ceiling.
                if (existing)
                {
                    existing.cancelRestore(existing.page(0));
                }
                Atomics.store(words, H_JOIN, 0);
                return true;
            }));
            if (!bound)
            {
                return null;
            }
            const generation = get(first, F_GEN);
            /** @type {BoundRange} */
            const range = { first, size, owner: takeFor, done: false, cancelRestore,
                memory, at: pages.at, start: pages.first, count: pages.count,
                page: i=>pageOf(first + i),
                active: ()=>!range.done && stateOf(first) === ALIAS
                    && get(first, F_GEN) === generation && get(first, F_TICKET) === id };
            /** @type {FrameBinding} */
            const binding = {
                makePrivateTogether,
                takeBack(){
                    if (!range.active())
                    {
                        return false;
                    }
                    live();
                    range.done = coordinated(()=>range.active() && locked(takeBack, first, size));
                    return range.done;
                },
                makePrivate: ()=>range.active() && privatize([range], first, size),
                release(){
                    if (!range.done)
                    {
                        coordinated(()=>{
                            if (range.active())
                            {
                                live();
                                locked(separate, range, null, 0);
                            }
                            else
                            {
                                range.done = drainAliases(false);
                            }
                        });
                    }
                    return range.done;
                },
            };
            handles.set(binding, range);
            if (existing)
            {
                settle();
            }
            return binding;
        },

        /**
         * Backs the frames of `[from, from + length)` not backed yet with pages of
         * the memory, zeroed, a range one run where it can be (a stack read across
         * its frames' edges lies as it does in the space). `later` or `failed` where
         * the pages are not there: those mapped meanwhile stay, and a call again
         * maps the rest. A frame mapped otherwise (not by these frames) is `failed`.
         * `deferred`: backed and charged now, each frame given its zeroed page at its
         * first access - the fault a frame with no page takes (`ZERO`), as a discard
         * leaves one - as a system commits a reserve and gives its pages as they are
         * touched: a thread's stack whose reserve is mostly never touched holds the
         * pages it touched.
         * `row`: its pages in a row come before pages given back in pieces, as they are taken
         * first where the RAM has no window: for what is read across its frames' edges. Where
         * there was none it is `ok` all the same, and `inRow` says which.
         *
         * @param {number} from @param {number} length
         * @param {{ deferred?: boolean, row?: boolean }} [options]
         * @returns {FrameAnswer}
         */
        map(from, length, options){
            const deferred = options?.deferred ?? false;
            if (typeof deferred !== 'boolean')
            {
                throw new TypeError(`frames: a map's deferred of ${String(deferred)}: a boolean`);
            }
            rangeOf(from, length);
            const first = rangeFirst;
            const end = first + rangeCount;
            const made = stateFor(first, end);
            if (made !== 'ok')
            {
                return made;
            }
            // A plain access to a home finds its page: none is left for its first access.
            if (deferred && (byTable || first >= homes()))
            {
                pastLimit = 0;
                const backed = locked(backFrames, first, end, ZERO);
                return chargedAnew(backed === 'failed')
                    ? locked(backFrames, first, end, ZERO) : backed;
            }
            pastLimit = 0;
            rowWanted = options?.row === true;
            let mapped;
            try
            {
                mapped = mapRange(first, end);
                mapped = chargedAnew(mapped === 'failed') ? mapRange(first, end) : mapped;
            }
            finally
            {
                rowWanted = false;
            }
            if (mapped === 'failed' && windowWhole())
            {
                locked(unbackEmpty, first, Math.min(end, homes()));
            }
            return mapped;
        },

        /**
         * Whether the frames of `[from, from + bytes)` lie in the memory in a row as they do in
         * the space, each with its page now: a view over them all is theirs, for as long as
         * they are pinned.
         *
         * @param {number} from @param {number} bytes
         */
        inRow(from, bytes){
            rangeOf(from, bytes);
            const first = rangeFirst;
            const length = rangeCount;
            for (let k = 0; k < length; k++)
            {
                if ((stateOf(first + k) & KIND) !== RESIDENT
                    || pageOf(first + k) !== pageOf(first) + k)
                {
                    return false;
                }
            }
            return true;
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
         * In a window read by plain accesses the frames are filled before it answers.
         * `late`: not there either, where its readers have flags: the state word rises to 1
         * first, `later` while one who does not know is inside a section (this thread too: ask
         * again once it left), and the frames are flagged until their first access.
         *
         * @param {number} from @param {number} length @param {FrameSource} source
         * @param {{ late?: boolean }} [options]
         * @returns {FrameAnswer}
         */
        source(from, length, source, options){
            rangeOf(from, length);
            const first = rangeFirst;
            const end = first + rangeCount;
            if (options?.late === true && first < homes() && pageFlags !== null)
            {
                mayStray();
                if (!readersKnow())
                {
                    return 'later';
                }
            }
            let fresh = true;
            let backed = true;
            const made = stateFor(first, end);
            if (made !== 'ok')
            {
                return made;
            }
            if (first < homes() && !topOver(Math.min(end, homes())))
            {
                return 'failed';
            }
            // The range looked at and backed under one lock, let go of whatever throws.
            const given = locked(()=>{
                for (let frame = first; frame < end; frame++)
                {
                    const state = stateOf(frame);
                    fresh &&= state === FREE
                        && isUnmapped(table, frame, nullFrame);
                    backed &&= (state & SOURCE) !== 0;
                }
                if (!fresh && !backed)
                {
                    count1('refused');
                    return 'failed';
                }
                if (fresh && backFrames(first, end, ZERO | SOURCE) !== 'ok')
                {
                    return 'failed';
                }
                changeSources(first, end, source, []);
                count1('sourced', fresh ? end - first : 0);
                return 'ok';
            });
            // Filled now, those with a home: a plain access finds the bytes there.
            return given === 'ok' && first < homes() && windowWhole()
                ? restore(first, Math.min(end, homes()) - first) : given;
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
         * Move complete anonymous frames to this opening's account. A null
         * result leaves every mapping in place. Otherwise the frames become
         * zero-backed and each page is a take for the caller to give.
         *
         * @param {number} from @param {number} length
         * @param {import('./pages.js').Pages} [into]
         * @param {(reason: string) => void} [refused] Called only after leaving the lock.
         * @returns {number[] | null}
         */
        takeResident(from, length, into = pages, refused){
            rangeOf(from, length);
            const kept = homes() > 0 && !byTable;
            if (from % FRAME_BYTES || length % FRAME_BYTES || into !== pages || kept)
            {
                refused?.(into !== pages ? 'account' : kept ? 'window' : 'alignment');
                return null;
            }
            const first = rangeFirst;
            const size = rangeCount;
            const taken = new Array(size);
            let reason = 'state';
            const result = locked(()=>{
                for (let i = 0; i < size; i++)
                {
                    const frame = first + i;
                    const page = pageOf(frame);
                    const state = stateOf(frame);
                    if (state !== RESIDENT || (get(frame, F_PAGE) & MOVED)
                        || !owns(page, frame) || pages.framer(page) !== place)
                    {
                        reason = (state & KIND) === ALIAS ? 'shared'
                            : state >= PIN ? 'pinned' : 'state';
                        return null;
                    }
                    // Keep the trim bit for a rollback without a second array.
                    taken[i] = frameBits(table, frame) & FRAME_TRIMMED ? ~page : page;
                }
                for (let frame = first; frame < first + size; frame++)
                {
                    writeEntry(frame, -1,
                        FRAME_OUT | (frameBits(table, frame) & FRAME_CLOSED));
                }
                if (!quiet.passed(quiet.ticket()))
                {
                    reason = 'quiet';
                    for (let i = 0; i < size; i++)
                    {
                        remap(first + i, taken[i] < 0 ? FRAME_TRIMMED : 0);
                    }
                    return null;
                }
                for (let i = 0; i < size; i++)
                {
                    const frame = first + i;
                    const page = pageOf(frame);
                    advanceGeneration(frame);
                    setState(frame, ZERO);
                    retakeFrame(page);
                    own(page, -1);
                    setPage(frame, 0);
                    taken[i] = page;
                }
                return taken;
            });
            if (result === null)
            {
                refused?.(reason);
            }
            return result;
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
            /** @type {number[]} */
            const dropped = [];
            const done = locked(()=>{
                let pinned = false;
                for (let frame = first; frame < end && !pinned; frame++)
                {
                    const state = stateOf(frame);
                    pinned = state >= PIN || (state & KIND) === ALIAS;
                }
                if (!pinned)
                {
                    changeSources(first, end, null, dropped);
                }
                return !pinned;
            });
            if (!done)
            {
                count1('refused');
                return false;
            }
            // Given back now where no thread is inside a section.
            settle();
            dropAll(dropped);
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
            if (stillBusy())
            {
                return 'later';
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
                pastLimit = 0;
                const answer = restore(frame, 1);
                return chargedAnew(answer === 'failed') ? restore(frame, 1) : answer;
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
            if (stillBusy())
            {
                return 'later';
            }
            rangeOf(from, length);
            return pinHere(rangeFirst, rangeCount);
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
            const released = releaseFrames(rangeFirst, rangeCount, epoch);
            released && debug && revokeOldest(from, length);
            return released;
        },

        /**
         * `pin` of `length` frames from frame `first`: by number, as an address past 2^30 is no
         * small integer to V8, and each call that is handed one makes it a number on the heap.
         *
         * @param {number} first @param {number} length @returns {FrameAnswer}
         */
        pinFrames(first, length){
            if (stillBusy())
            {
                return 'later';
            }
            inSpace(first, length);
            return pinHere(first, length);
        },

        /**
         * `release` of `length` frames from frame `first`, by number as `pinFrames`.
         *
         * @param {number} first @param {number} length @param {number} [epoch]
         */
        releaseFrames(first, length, epoch){
            inSpace(first, length);
            const released = releaseFrames(first, length, epoch);
            released && debug && revokeOldest(first * FRAME_BYTES, length * FRAME_BYTES);
            return released;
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
                // cold loop: every pin let go of at once, at a process's exit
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
        /**
         * Says at byte `to` of the memory, `TOLD_BYTES` from a multiple of 4, where this
         * space's words lie and whose opening this is: what a module of Rust that links the crate
         * holds a program's bytes by (`rust/src/space.rs`), on this thread, with no call out, and
         * says a trimmed frame used. Holds are pins, as `pin`'s are; what it is refused is `pin`'s
         * to do, or `fault`'s.
         *
         * @param {number} to
         */
        tell(to){
            check();
            const first = whole('frames', 'a place to tell', to) / 4;
            whole('frames', 'a place to tell, in words,', first);
            const told = bufferTo(memory, to + TOLD_BYTES);
            const fence = fenceOf(identity);
            new Int32Array(told, to, TOLD_BYTES / 4).set([HEAD, table.byteOffset / 4,
                entryBytes / 4, count, HEAD + DIR, HEAD + EPOCH_AT, HEAD + C('pins'),
                HEAD + C('releases'), id, fence.word, fence.mine, HEAD + C('touched'),
                HEAD + LAYOUT,
                HEAD + WINDOW_AT, (pageFlags?.byteOffset ?? 0) / 4, Math.imul(awayBit, 0x01010101),
                pages.homesAt, quiet.at / 4, (quiet.ownAt ?? 0) / 4]);
        },
        /**
         * `tell`, and this opening's pins are the crate's from then on (`pin`, `release`), where it
         * reaches: the frames that are on their pages, as nearly all are. The place is this
         * opening's for as long as it lives.
         *
         * @param {number} to
         */
        pinByCrate(to){
            this.tell(to);
            toldWord = to / 4;
            crate = kernelOver(memory);
        },
        /** The detaches made so far: what a pin's holder reads as it pins, for `where` and `release`. */
        epoch: ()=>Atomics.load(words, EPOCH_AT),
        /** Odd while editing the table. Compare even values inside quiet. */
        layoutEpoch: ()=>Atomics.load(words, LAYOUT),
        /** Byte address of the shared layout word for generated readers. */
        layoutEpochAt: at + LAYOUT * 4,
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
            // A frame with a home has no other page to go on to.
            const answer = !byTable && Math.min(first, there) < homes() ? 'failed'
                : locked(detachRange, first, spanned, there);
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
            if (windowWhole())
            {
                return write ? 0 : locked(clearInPlace, rangeFirst, rangeFirst + rangeCount);
            }
            /** @type {number[]} */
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
            dropAll(dropped);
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
                    if ((state & KIND) !== FREE && (state & KIND) !== ALIAS
                        && (state & OFFERED) === 0)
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
         * is. How many were made so (`owned`): none where the commit limit has no room
         * for their charge (`overCommit`) - -1 then with `refusal`, told apart from
         * nothing to do - but with `past`, for a write that is made whatever is
         * answered, charged past it.
         *
         * @param {number} from @param {number} length @param {{ past?: boolean,
         *     refusal?: boolean }} [options]
         */
        own(from, length, options){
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
            // The option read only here: with nothing to do it costs nothing.
            const past = options?.past === true;
            const refused = options?.refusal === true ? -1 : 0;
            pastLimit = 0;
            let owned = locked(ownFrames, first, end, past, refused);
            owned = chargedAnew(owned === refused) ? locked(ownFrames, first, end, past, refused)
                : owned;
            count1('owned', Math.max(0, owned));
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
            if (homes() > 0 && !byTable)
            {
                return 0;
            }
            Atomics.add(words, H_PASS, 1);
            const before = Atomics.load(words, C('trimmed'));
            clock(0, Math.min(limit, ram));
            return Atomics.load(words, C('trimmed')) - before;
        },

        /** The frames of the space, mapped or not: their numbers are below it. */
        count,

        /**
         * Every frame on its page marked as a trim marks it, for `usedSince` to say which the
         * program used from now on: the mark it is asked by, or 0 where the program reads no
         * table and so would clear none. Each marked frame's next access is a `fault`, so this is
         * for an instrument, asked seldom. Frames pinned are marked too.
         *
         * @returns {number}
         */
        markUse(){
            check();
            if (homes() > 0 && !byTable)
            {
                return 0;
            }
            const mark = Atomics.add(words, H_PASS, 1) + 1;
            clock(0, ram);
            // What the clock trims after is not of this mark.
            Atomics.add(words, H_PASS, 1);
            return mark;
        },

        /**
         * What became of frame `frame` since `markUse` answered `mark`: `'unused'` - on its page,
         * not read or written; `'used'`, or come since; `'out'` of memory; `'pinned'`, which a
         * host may use and nothing shows; `'none'` with nothing there.
         *
         * @param {number} frame @param {number} mark
         * @returns {'unused' | 'used' | 'out' | 'pinned' | 'none'}
         */
        usedSince(frame, mark){
            const state = stateOf(frame);
            const kind = state & KIND;
            if (kind === FREE || kind === ZERO)
            {
                return 'none';
            }
            if (elsewhere(state) || kind === WRITING || kind === RESTORING)
            {
                return 'out';
            }
            if (state >= PIN)
            {
                return 'pinned';
            }
            // A lent frame's page is the cache's and says no pass.
            return (frameBits(table, frame) & FRAME_TRIMMED) !== 0 && (kind !== RESIDENT
                || (Atomics.load(words, pw(pageOf(frame), P_STAMP)) - mark | 0) <= 0)
                ? 'unused' : 'used';
        },

        /**
         * Up to `limit` frames trimmed at an earlier pass and not used since evicted,
         * oldest first: how many began (written out once quiet). Looks at the RAM's
         * pages once, not the space's frames, under no lock.
         *
         * @param {number} limit
         */
        evictCold(limit){
            if (homes() > 0 && !byTable)
            {
                return 0;
            }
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

        settle(){
            // A live holder can also block the walks below. Count the queued
            // rollback once and leave all work for the next turn.
            if (stillBusy())
            {
                return pendingTotal(1 + pendingOut());
            }
            if (rollback !== null)
            {
                check();
            }
            const pending = Atomics.load(words, H_DRAIN);
            if (pending)
            {
                check();
                if ((pending > 0 || pages.heldBy(space) < Atomics.load(words, H_MOST))
                    && Atomics.compareExchange(all, guard, 0, id) === 0)
                {
                    guarded(drainAliases, false);
                }
            }
            // The leaves of bodies too: work still to do, though no room comes of it.
            return pendingTotal(settle());
        },

        /** This opening's id: what the host keeps for `gone`, and the lock says (`lockedBy`). */
        id,
        /** The space's place on the account: what opens it from any thread (`{ pages, space }`). */
        place,
        /**
         * The space's window, null where it has none, asked for or not: a guest address below
         * `bytes` lies at `at` plus the address, or is not backed. How it may be read is
         * `windowStateAt`'s to say.
         *
         * @type {{ at: number, bytes: number } | null}
         */
        window: Atomics.load(words, WINDOW_AT + W_FRAMES) === 0 ? null
            : { at: homeOf(0) * PAGE_BYTES,
                bytes: Atomics.load(words, WINDOW_AT + W_FRAMES) * FRAME_BYTES },
        /**
         * The byte of the memory's word that says how much of the window is there, an int32 that
         * only rises: the frames from 0 on whose homes the memory reaches, all of the window but
         * where its space asked for a `step`. An access past them may trap. Read as
         * `windowStateAt` is; nobody waits for its readers, as what was there stays.
         */
        windowTopAt: at + (WINDOW_AT + W_TOP) * 4,
        /**
         * The first `bytes` of the space the program's from now on, before anything is mapped
         * there: what a host calls as its program reserves addresses. Others keep out of their
         * homes, and the cache moves out as far as there is room; the memory and its top grow as
         * frames are mapped. Whether the space has a window.
         *
         * @param {number} bytes
         */
        raiseTop(bytes){
            live();
            const wanted = framesHolding('window\'s top', bytes);
            homes() > 0 && pages.homesFor(Math.min(wanted, homes()));
            return homes() > 0;
        },
        /**
         * The byte of the memory's word that says how the window may be read, an int32 that only
         * rises: 0, a plain access to a home is right; 1, a frame may be away, and an access tests
         * its page's flag first (`flags`); 2, the window is given up, for good, and
         * the frame table alone says where a frame lies. Read it after entering `quiet`, once a
         * section: what it says holds until that section is left.
         */
        windowStateAt: at + (WINDOW_AT + W_STATE) * 4,
        /**
         * The window read by plain accesses from now on, the state word 0 again: true where every
         * frame of it that is mapped lies on its page, none out, unfilled or on its way. False,
         * and nothing changed, where one does not; false for good where it is given up, or its
         * readers read the table. After it the word rises at the first want of RAM, as it does.
         * With `bring`, frames paged out are read back first where they are all that is away, so
         * many at the most, and the RAM has room to spare: one cold page kept a program that had
         * 13,000 frames at home on tested reads to its end.
         *
         * @param {{ bring?: number }} [options]
         * @returns {boolean}
         */
        becomeWhole({ bring = 0 } = {}){
            live();
            whole('frames', 'how many to bring back', bring);
            if (homes() === 0 || byTable)
            {
                return false;
            }
            if (windowWhole())
            {
                return !goingSoon();
            }
            if (locked(gatherWindow))
            {
                return true;
            }
            const out = bring === 0 ? null : locked(outAlone, bring);
            let back = out !== null && out.length > 0;
            for (let k = 0; back && k < /** @type {number[]} */ (out).length; k++)
            {
                back = frames.fault(/** @type {number[]} */ (out)[k]) === 'ok';
            }
            return back && locked(gatherWindow);
        },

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
            // Fence the holder before lockedFor takes the lock for rollback.
            validate();
            if (opening === id || !(Number.isInteger(opening) && opening > 0))
            {
                throw new RangeError(`frames: opening ${opening} is not another's`);
            }
            return goneOf(opening);
        },

        /**
         * Waits, `timeoutMs` at most, for the pages this space was answered `later`
         * for while others' frames held them: until a space gives pages for the
         * demand (a bell, not a spin), serving meanwhile. Whether pages were given:
         * then the call that was answered `later` is made again. None given in the
         * time, this space's want is taken off the demand (`wantsWithdrawn`), so a host
         * that gives up leaves no space putting out frames for nothing; a call made
         * again says it anew.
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
            // Put-outs of this thread's that wait for quiet are written out as it passes, a
            // slice of the wait at a time: no other thread does them for it.
            const until = performance.now() + timeoutMs;
            for (let left = timeoutMs; left >= 0; left = until - performance.now())
            {
                if (pages.waitRoom(roomSeen, settleMine() ? Math.min(left, SETTLE_MS) : left))
                {
                    return true;
                }
            }
            const want = Atomics.exchange(words, H_WANT, 0);
            if (want > 0)
            {
                pages.met(want);
                count1('wantsWithdrawn');
            }
            return false;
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
         * frames' state and table lie in given back.
         * After repair, mapped bodies and pending leaves require a matching
         * cache reader. Release any pins before ending the space.
         * Inside this thread's own section, with frames that wait for quiet, it throws, the
         * end under way: leave the section and close again.
         * If a nonblocking thread still needs quiet, a transfer blocks a leave
         * or the reader becomes unavailable with leaves pending, close returns
         * false with the end under way. The next settle or close that finishes
         * the work ends the space. Until then a call that would back or move
         * a frame is refused (`figures().ending`).
         * A shared ticket can also return false before the end starts.
         * With ending still false, retry close after the last reader leaves.
         * True where it closed, and ended with `end`.
         * `left`: every thread of the space has ended, what they held - a section they were
         * inside, their pins - let go of first (`run.endSpace`).
         *
         * @param {{ end?: boolean, left?: boolean }} [options] @returns {boolean}
         */
        close({ end = false, left = false } = {}){
            check();
            if (!end)
            {
                leave();
                return true;
            }
            // Every frame let go of with nothing written, its page given back and its
            // copy in the page file dropped; then the end recorded, so whichever
            // settle finds the gives done finishes it - this one at once where none
            // waits. A second close of an end under way lets go of nothing more.
            // Taking the lock can repair a first lend and queue its orphaned page
            // before any frame was counted as lent. Check the cache after repair.
            if (left && Atomics.load(words, H_ENDING) === 0)
            {
                quiet.partAll();
                frames.releaseAll();
            }
            const bindings = locked(aliases);
            // Bodies of the cache mapped or their leaves waiting: only an opening given the
            // cache ends them, an end begun elsewhere and left to finish as well.
            if (inState(LENT) + Atomics.load(words, H_LEAVING) > 0 && !cacheIsTheSpaces())
            {
                throw new Error('frames: the space maps bodies of the cache: end it on an'
                    + ' opening given the cache (`openFrames`\'s `cache`)');
            }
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
                if (bindings > 0)
                {
                    // There may have been no opening left to observe gone.
                    for (let frame = 0; frame < count; frame++)
                    {
                        if (stateOf(frame) === ALIAS)
                        {
                            const owner = get(frame, F_TICKET);
                            if (identity.identities.freed(owner))
                            {
                                goneOf(owner);
                            }
                        }
                    }
                }
                if (locked(aliases) > 0)
                {
                    throw new Error('frames: release shared bindings before ending the space');
                }
                // Before the end is said: from then on the other spaces ask this one for no
                // binding (`otherAt`), so a page it shared, still read here by a mapping from
                // before its release, would go back under that reader.
                if (!coordinated(drainAliases, false, true))
                {
                    return false;
                }
                // Nobody reads it any more: its frames may go.
                homes() > 0 && locked(raiseWindow, WINDOW_LEFT);
                frames.discard(0, count * FRAME_BYTES);
                Atomics.compareExchange(words, H_ENDING, 0, ENDING);
            }
            // The gives that wait for quiet waited out, serving meanwhile; on a thread
            // that may not block, left to the next settle or close: the end under way.
            transferBusy = false;
            let looksUntil = 0;
            for (;;)
            {
                const waits = settleToEnd() + Atomics.load(words, H_LEAVING);
                if (waits === 0 && (Atomics.load(words, H_ENDING) & END_STEP) === ENDED
                    && unseen(ENDED))
                {
                    break;
                }
                // It would wait for itself. Thrown, not `false`, where the thread may block and
                // so expects the end done; one that may not asks again anyway.
                if (quiet.mine() && mayBlock())
                {
                    throw new Error('frames: the end of the space waits for this thread\'s own'
                        + ' section of it: leave the section, then close again');
                }
                // Another space may need its own gone before its stripe clears.
                if (transferBusy || !mayBlock()
                    || (Atomics.load(words, H_LEAVING) > 0 && !cacheIsTheSpaces()))
                {
                    return false;
                }
                // Another thread looks: a moment, or it is dead, and this one may be told of that
                // only by its event loop, which an end from outside goes back to at once.
                if (waits === 0)
                {
                    looksUntil ||= deadlineOf(GONE_BOUND_MS);
                    if (left || performance.now() > looksUntil)
                    {
                        return false;
                    }
                }
                waitFor(words, H_GIVING, Atomics.load(words, H_GIVING), H_SLEEPS,
                    deadlineOf(waits === 0 ? 1 : 5));
            }
            // Ended by another opening's settle: this one only closes.
            if (!closed)
            {
                leave();
            }
            return true;
        },

        /**
         * Runs `work` under the frames' lock: a caller that maps a frame itself
         * (`mapFrame`, a body of the cache mapped into the space) writes the table
         * under it, as these frames do.
         *
         * @template T @param {(a: any, b: any, c: any, d: any) => T} work
         * @param {any} [a] @param {any} [b] @param {any} [c] @param {any} [d]
         * @returns {T}
         */
        locked: (work, a, b, c, d)=>locked(work, a, b, c, d, undefined, undefined, true),

        /**
         * The frames backed and not charged, a source's still clean (`figures().uncharged`):
         * one word read, for a caller that asks as it maps and unmaps.
         */
        uncharged: ()=>Atomics.load(words, H_UNCHARGED),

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
                restoring: inState(RESTORING), zero: inState(ZERO), lentNow: inState(LENT),
                leaving: Atomics.load(words, H_LEAVING),
                offeredNow: Atomics.load(words, H_OFFERED),
                takeableNow: Atomics.load(words, H_TAKEABLE), pinned: Atomics.load(words, H_PINNED),
                pinsNow: Atomics.load(words, H_PINS), giving: Atomics.load(words, H_GIVING),
                pass: Atomics.load(words, H_PASS), lockedBy: Atomics.load(words, H_LOCK),
                backed: 0 - inState(FREE), uncharged: frames.uncharged(),
                shared: aliases(),
                statePages, ending: (Atomics.load(words, H_ENDING) & END_STEP) === ENDING,
                heldBy: heldBy(), held: pages.heldBy(space),
                wanted: Atomics.load(words, H_WANT), most: Atomics.load(words, H_MOST) || Infinity,
                away: homes() > 0 ? awayBy() : null, pages: pages.figures() };
        },
    };
    // Said gone through the thread's table: the frames' repair runs before the
    // account's, as the frames record pages the account would give back.
    const unrepair = identity.identities.onGone(id, opening=>{
        if (opening === id)
        {
            return;
        }
        // One made by its place alone may outlive the space: there, it mends nothing.
        const began = pages.lookIn();
        try
        {
            if (opened === null)
            {
                frames.gone(opening);
            }
            else if (pages.spaceAt(place)?.space === space)
            {
                frames.gone(opening);
                opened.gone(opening);
            }
        }
        finally
        {
            began && pages.lookOut();
        }
    }, true, 'a space of frames');
    inner.set(frames, { space, place, frames, look: lookFromRun, runKind: runKindOf, runOut,
        settleOut, alias, clearAlias, restoreSole, resumeWait, repairAliases,
        refusals: ()=>Atomics.load(words, C('evictFailed')), stuck, cleanOut: cleanClock,
        open: ()=>!closed,
        ending: ()=>Atomics.load(words, H_ENDING) !== 0, give: giveForTake });
    // Told apart from others' sections in a wait of this thread's (`Pages.coming`).
    pages.insideBy(frames, place, ()=>quiet.mine(), ()=>heldBy().map(one=>one.slot + 1));
    // The thread's way to put out frames for a take that is no space's (a place, a reach):
    // the first opening on that opening of the account, one given a page file before it.
    if (pageFile !== null)
    {
        pages.haveFile();
    }
    if (opened === null && (givers.get(pages) === undefined
        || (pageFile !== null && givers.get(pages)?.filed === false)))
    {
        givers.set(pages, { frames, filed: pageFile !== null });
        pages.giveBy(giveForTake);
    }
    return /** @type {typeof frames & { readonly windowViews: WindowViews | null }} */ (frames);
}

/** @typedef {ReturnType<typeof framesOf>} Frames */
