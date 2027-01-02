/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The cache's keeper: the one thread that places, moves and drops bodies.
 * Every thread reads the index and the hot bodies by itself (`shared.js`); it
 * comes here only for room to write a body into (`reserve`), for a cold body
 * to be brought back (`raise`) and to drop a name.
 *
 * The hot part is segments of shared memory, as many as the budget holds:
 * the account's (`account.js`), the program's one, where the segments are
 * one kind beside the memory others hold, and a take of theirs that does not
 * fit has the keeper let cold bodies go for it (`makeRoom`). A
 * segment of `segmentBytes` is shared by bodies, each placed in a block of a
 * power of two and taking its length rounded to a grain of it (`buddy.js`); a
 * body over a quarter of that (`large`) has a segment of its own instead, of
 * its length rounded to a page, made for it and let go of when it goes: a
 * block of half a segment or more is a half no other body can share, and a
 * body past a segment has no block at all. Held memory, which never leaves,
 * is placed apart from bodies, in shared segments of its own. A shared
 * segment costs the budget only as far as its blocks reach. Every segment
 * is a range of the one memory every thread maps (`arena.js`), so a thread
 * reads a body placed after it joined with nothing more handed over.
 *
 * The cold part is packs on the disk, `packBytes` each, bodies appended; a
 * body written once stays valid there until its name is written anew, so a
 * body going cold again writes nothing. A pack mostly dead is compacted, what
 * is left of it appended anew, and the file let go. What the disk holds
 * survives the run: the index of it is saved (`save`, `index-file.js`) and
 * read back when the keeper opens.
 *
 * Bodies are of two kinds. One the cache can make again from its source (a
 * block of a bundle, a translation) goes cold when idle and away when idle
 * long, or at once where there is no disk. One that is the only copy of its
 * data (what a program wrote) goes to the disk, never away, and leaves memory
 * only once the disk holds it.
 *
 * The keeper's calls are of three classes. Admission (`reserve`, `raise`,
 * `drop`, `under`, `release`) is latency-sensitive: it does the work the body
 * it admits needs and no other, cooling past a sweep's bound only for room
 * that body itself is placed by. Maintenance (`sweep`) is bounded and
 * resumable: a pass looks at `SWEEP_PASS_RECORDS` records from where the last
 * stopped and cools `COOL_PASS_BYTES` of idle bodies, the rest at the sweeps
 * after. `save` and `close` are explicit and blocking: they write every hot
 * body the disk lacks and the index, and answer once the disk has taken them.
 */

import { accountBytes, createAccountMemory, openAccount, openCharge } from './account.js';
import { UNIT, blockOf, buddyBytes, checkSegmentBytes, createBuddy, grainsOf, watchSegments }
    from './buddy.js';
import { RANGE_UNIT, createArena } from './arena.js';
import { bufferReaching, bufferTo, drawNumber, viewReaching, viewsTo, zero } from './bytes.js';
import { addToSum, beginSum, bodySum, endSum, newSum, SUM_STEP } from './body-sum.js';
import { BASE, DELTA, DOUBT, chunkWriter, readIndexFile } from './index-file.js';
import { isShared } from './memory64.js';
import { serveWhileWaiting } from './bell.js';
import { enteredBytes, openEntries } from './entered.js';
import { openBodyCounts } from './body-counts.js';
import { hotBoundsOf, openHotCount } from './hot-bounds.js';
import { openLeftRooms } from './left-rooms.js';
import { placeOfId } from './identity.js';
import { PAGE_FILE, createPageFile } from './page-file.js';
import { INDEX_FILES, MAX_PACKS, newerIndex, packFile } from './saved-index.js';
import {
    CLAIMED, COLD, F_DOUBT, F_DROP, F_FOR_ROOM, F_HELD, F_NO_DISK, F_ONLY_COPY, F_ON_DISK,
    F_OWNED, F_ZERO,
    F_THIS_RUN, GONE,
    HOT, CACHE_LAYOUT, H_COUNT, H_ENTRIES, H_ENTRY_PLACES, H_ENTRY_SLOTS, H_LAYOUT, H_LET_GO,
    H_KEEPER, H_NAMES, H_NAMES_AT, H_NAMES_EPOCH, H_TABLE,
    H_TABLE_GENERATION, H_TABLE_SLOTS, H_TAKEN_BACK, H_TICK, MAX_NAME_UNITS, MAX_RECORDS,
    RECORD_CHUNK, RECORD_CHUNK_WORDS, ROOT_BYTES, ROOT_RECORDS,
    MOVING, RECORD_WORDS, RETIRED, RETIRED_WRITING, R_FLAGS, R_HASH_A, R_HASH_B,
    R_LENGTH, R_NAME, R_NAME_LENGTH, R_OFFSET, R_OWNER, R_PACK, R_PACK_OFFSET, R_SEGMENT, R_STATE,
    R_TICK, TRANSFER, WRITING,
    P_ID, P_MARK, P_OFFSET, P_SEGMENT, REFUSED_BUSY, REFUSED_DISK, REFUSED_LARGE, REFUSED_MAKING,
    REFUSED_GONE, REFUSED_HELD, REFUSED_NOTHING, REFUSED_NOT_READY, REFUSED_RECORD, REFUSED_THERE,
    checkFlags,
    checkName,
    checkReserve, TABLE_LEFT, hashName, placeWord, readersOf, stateOf, stateWord, viewIndex,
    wordPlace,
} from './shared.js';

const MIB = 1024 * 1024;

/**
 * A reserve refused, why (`REFUSED_*`) written negated into its asker's place.
 *
 * @param {Int32Array} place @param {number} why @returns {false}
 */
const refusal = (place, why)=>{
    place[P_ID] = -why;
    return false;
};

/**
 * Throws where `owner` is no identity's id nor 0 (none): what a record names
 * as whose a claim or a reservation is (`R_OWNER`).
 *
 * @param {number} owner
 */
const checkOwner = owner=>{
    if (!(Number.isInteger(owner) && owner >= 0 && owner <= 0x7fffffff))
    {
        throw new RangeError(`cache: an owner ${String(owner)}, not an identity's id or 0`);
    }
};

/**
 * What the keeper's own ranges of its memory take at most beside the bodies:
 * every chunk of records and of names, the largest table, the root and the
 * disk's piece. A memory of the keeper's own is made as large as the budget
 * and this, and grows into it only as they are taken.
 */
const CONTROL_MOST = (MAX_RECORDS / RECORD_CHUNK) * RECORD_CHUNK_WORDS * 4 + MAX_NAME_UNITS * 2
    + MAX_RECORDS * 4 * 4 + ROOT_BYTES + 2 * MIB;
/** The largest memory a wasm memory of 32-bit addresses is. */
const MEMORY_MOST = 2 ** 32 - 65536;
/** The reservations' marks run from 1 to this, then round again (`WRITING`). */
const MAX_MARK = 0xffffff;
const FIRST_TABLE = 1024;
/** The names' room at first, in units: 64 KiB. */
const FIRST_NAMES = 1 << 15;
/**
 * The part of the names' room the index keeps ahead: the next range is asked for once less than a
 * quarter is left (`nameRoom`), as the table's is at half its slots.
 */
const AHEAD = 4;
/**
 * How many records it keeps ahead (`newRecord`), half a chunk: theirs never moves, and asked for
 * later, once memory held had filled what lies below a program's homes, it lay on homes the
 * program came to.
 */
const RECORDS_AHEAD = RECORD_CHUNK / 2;
/**
 * Units of names no record names any more past which the keeper packs the
 * names together, where they are as many as the names held too: a pack
 * costs a copy of the names held, done once the dead ones are as many.
 */
const PACK_NAMES_UNITS = 1 << 16;
/** @typedef {import('./shared.js').DiskPolicy} DiskPolicy */

/**
 * A pack whose bodies fill less than this share of its file is compacted:
 * what is left of it is written anew, and the file goes. Moving a quarter to
 * free the rest writes at most a third of a byte for each byte given back.
 */
const COMPACT_LIVE = 1 / 4;
/**
 * Bytes a pass moves from one pack to another at most, past its first body:
 * the pass is the keeper's thread's, between its other work, and a pack of
 * 64 MiB a quarter live is 16 MiB moved. The rest moves at the next sweep.
 */
const COMPACT_PASS_BYTES = 1 << 20;
/**
 * The bytes of idle bodies a sweep cools: a sweep is the keeper's thread's,
 * between the calls it answers, and cooling costs about 2 ms a MiB of small
 * bodies (20000 bodies of 4 KiB held it 112 ms). The rest cool at the sweeps
 * after, each started and finished in its own sweep, so none is left moving
 * between them; a body larger than this goes to the disk this much a sweep
 * while it stays hot (`outgoing`), a 256 MiB one having held a sweep 339 ms.
 * Room a reserve wants now (`room`) cools what it needs, past this.
 */
const COOL_PASS_BYTES = 4 << 20;
/** The lengths by which slow calls of the disk are counted (`slowCalls`), in ms. */
const CALL_MS = [8, 50, 200];
/** How often room below a program's homes is made for one body of held memory. */
const LOW_TRIES = 3;
/** How long a page there that stayed as it was cleared is passed over, ms. */
const STAYED_MS = 1000;
/** The homes frames wait for (`placeWanted`) cleared in one answer at most: 8 ms each may wait. */
const PLACES_AT_ONCE = 8;
/**
 * What one part of a sweep or a save does (`sweepPart`, `savePart`): bytes written and records
 * looked at, each well under a millisecond on a disk of its own, about one where a write crosses
 * to another process (a browser's private window). A flush is a part of its own.
 */
const PART_BYTES = 1 << 18;
const PART_RECORDS = 1 << 12;
/** Records a part of a save enters in the index: each its name copied, half a microsecond and more. */
const PART_ENTRIES = 1 << 10;
/**
 * Where what is written is flushed (a store with an only copy kept for the next run), the bytes a
 * prefix's bound or a save in parts leaves unflushed at most: a flush takes one to four
 * milliseconds a MiB, and all of a load's at once took a sweep 20.
 */
const FLUSH_BYTES = 1 << 19;
/**
 * An index file no flush made sure, past which one is made as a save finds nothing else to do, so
 * that the next whole index may begin the other file; and past which it waits for that no more.
 */
const SETTLE_BYTES = 64 << 20;
const SETTLE_NOW_BYTES = 128 << 20;
/** Longest the packs a run before left unflushed are flushed for within the open, in ms. */
const OPEN_FLUSH_MS = 20;
/** Bodies up to this many bytes are gathered by a save and written many at once. */
const GATHERED_MOST = 1 << 14;
/**
 * The bytes a put or a raise writes for its prefix's bound (`hotMost`) at most: about a
 * millisecond of the keeper's thread. The rest at the next ones and at the sweeps.
 */
const BOUND_WRITE_BYTES = 1 << 20;
/** The bytes of a pack read at once where small bodies of it are raised one after another. */
const READ_AHEAD_BYTES = 1 << 16;
/** The least between two times bodies leave for a range of the index the memory refused. */
const INDEX_MAKE_MS = 100;
/**
 * Records a sweep looks at: its scan resumes after the last one it saw, so
 * that a sweep holds the keeper's thread for a part of the index whatever
 * its size. 16k records are about 1 ms of looks and loads (a sweep of
 * 120,000 records took 7.0 ms, of 16k 1.0 ms; Windows 11 on Apple Silicon,
 * Node 26), a part of a frame's 16 ms; the rest at the sweeps after.
 */
const SWEEP_PASS_RECORDS = 1 << 14;

/** The most bytes a pack holds, its offsets an int32: past `packBytes` only while the next opens. */
const MOST_PACK_BYTES = 2 ** 31 - 1;
/**
 * The part of the disk's room the packs leave to what else the origin keeps there: chosen, a
 * fifth, as a quota is one for all its pages and its estimate is not exact.
 */
const ORIGIN_SHARE = 1 / 5;
/** The kinds of packs: for bodies that can go, and for those that stay (`mustStay`). */
const TOGETHER = 0;
const APART = 1;
/** What `append` answers where it wrote nothing: no pack open yet, or the disk refused. */
const NOT_YET = -1;
const REFUSED = -2;
/** What `append` answers where the pack it copied from held less than asked, or threw. */
const SOURCE_SHORT = -3;
const SOURCE_FAILED = -4;
/**
 * The most a disk read or write through the keeper's own piece takes at
 * once: a view of memory that may grow (a page a caller puts out from such
 * memory), as a host's disk refuses one, and a body moved from pack to pack -
 * one bound, however large the body.
 */
const IO_PIECE = 1 << 20;

/**
 * A file on the disk as the keeper uses it: the shape of a
 * `FileSystemSyncAccessHandle`. Its methods are called on the keeper's thread
 * in the middle of its work and call none of the keeper's methods; one that
 * throws, or writes less than asked, is a failure of the disk, counted
 * (`diskFailures`), and the body stays where it was. A body read back short
 * says its pack holds less than the index: one that can be made again is
 * gone (`lostOnDisk`); an only copy stays cold, the read counted a failure,
 * for the keeper never lets an only copy go on its own judgement, and a run
 * reading its pack afresh skips it there if the pack is short (counted).
 * The host implements it: a minor version adds to it only members that are optional.
 *
 * @typedef {Object} DiskFile
 * @property {(view: Uint8Array, options: { at: number }) => number} read
 * @property {(view: Uint8Array, options: { at: number }) => number} write
 * @property {() => void} flush
 * @property {() => number} getSize
 * @property {(size: number) => void} truncate
 * @property {() => void} close
 */

/**
 * The disk a keeper's idle bodies go to (`openKeeper({ disk })`).
 * The host implements it: a minor version adds to it only members that are optional.
 *
 * @typedef {Object} Disk
 * @property {(name: string) => DiskFile | Promise<DiskFile>} open  made where missing
 * @property {(name: string) => void | Promise<void>} [remove]
 * @property {() => Iterable<string> | Promise<Iterable<string>>} [names]  the files it holds:
 *     where given, a pack file no index names is let go of as the keeper opens
 */

/**
 * A body on the homes of a program's frames (`Keeper.onHomes`).
 *
 * @typedef {{ name: string, at: number, length: number, readers: number,
 *     by: 'held' | 'read' | 'written' | 'alone' | 'free' }} BodyOnHomes
 */
/**
 * @typedef {Object} KeeperOptions
 * @property {number} [budget]  bytes of segments at most, in an account of the
 *     keeper's own; with `account`, the account's bound on its kind
 * @property {import('./account.js').AccountMemory} [account]  the account the
 *     segments are taken from, as `kind`, beside what else it counts
 * @property {string} [kind]  the segments' kind in it: `cache` unless said
 * @property {string} [controlKind]  the kind the keeper's own memory beside its
 *     segments is charged as (its index, the segments' room lists, the disk's
 *     piece): `control` unless said, a kind of no ceiling in an account of the
 *     keeper's own; a host's account names one it has
 * @property {number} [segmentBytes]
 * @property {number} [segmentAlign]  what every segment's start in the memory
 *     is a multiple of (a power of two, 4 KiB at the least, the default): a
 *     host mapping bodies into a program's pages names its frame, and every
 *     body of a frame or more then starts on one
 * @property {Disk | null} [disk]
 * @property {number} [diskBytes]  the packs' bytes on the disk at most: a write past it is
 *     refused as one the disk refused (`diskFull`). A memory's keeper has its commit limit's
 *     room past its RAM (`memory.js`); none, no bound but the disk's own
 * @property {() => number} [diskCharged]  bytes of `diskBytes` that the run's frames may yet
 *     need (a run's memory says its commit): once the page file is open (`openPageFile`) the
 *     packs keep to what is left
 * @property {number} [diskPromised]  bytes of the disk the run's frames were promised (a
 *     memory's keeper: its commit limit past its RAM). Given, and the disk's room said
 *     (`openPageFile`), the packs may hold what that room is past the promise and the share
 *     left to the origin's others (`ORIGIN_SHARE`), past `diskBytes` too
 * @property {number} [packBytes]
 * @property {number} [coldAfterMs]  idle so long, a hot body goes to the disk
 * @property {number} [goneAfterMs]  idle so long, a cold body that can be made again goes
 * @property {Record<string, number>} [hotMost]  bytes in memory at most of the bodies whose
 *     names begin with each prefix, no prefix within another: past it the least recently read
 *     of them go cold as one is put or raised
 * @property {number} [releaseAfterMs]  empty so long, a segment is let go
 * @property {number} [abandonAfterMs]  reserved so long and not committed, a reservation is
 *     taken back: its writer is taken for gone, its room given back, and its commit fails.
 *     Never by default: a writer slow past the span would write on into the next body's
 *     room, so a reservation is taken back when its writer is said gone (`writerGone`)
 * @property {() => number} [now]
 * @property {{ count: number, live: (id: number) => boolean }} [identities]  the table the
 *     readers' identities are of (`openIdentities`), opened on the keeper's thread: a claim
 *     or a reservation granted to an
 *     identity said gone by then (its request answered after its thread ended) is taken back
 *     at once and refused (`REFUSED_GONE`). None: such a grant waits for a lookup of its name
 *     that finds its owner gone, `writerGone` or `abandonAfterMs`
 * @property {{ places: number, slots: number }} [readers]  entries for readers opened with an
 *     identity (`createReader({ identity })`): `places` as many as the identities' table has,
 *     `slots` the records a reader is inside at most at once; a thread said gone is taken out
 *     of the records it read (`entered.js`). None: no reader takes an identity
 * @property {(write: import('./left-rooms.js').LateWrite) => void} [watchLeft]  told of each write
 *     into room a body gave back, by the name whose it was: for a test or a hunt, as each room is
 *     filled and read once more (`left-rooms.js`). It sees what is written while the keeper has
 *     the room, not once its pages went back to the memory
 * @property {import('./arena.js').Arena} [memory]  the memory everything the keeper holds lies
 *     in, a range of it taken and given back by the host's own `take` and `give` (a
 *     machine's RAM); without one, a memory of the keeper's own of the budget and the
 *     index's room
 */

/**
 * @param {KeeperOptions} options
 */
export async function openKeeper(options){
    /**
     * What the open takes of its memory - the account, the root, the tables, the
     * names, the readers' entries - from its first take: all given back where it
     * fails, so a host's memory keeps nothing for a keeper that never opened.
     */
    const taking = { arena: /** @type {import('./arena.js').Arena | null} */ (null),
        ranges: /** @type {Map<number, number> | null} */ (new Map()) };
    try
    {
        const keeper = await keeperOf(options, taking);
        taking.ranges = null;
        return keeper;
    }
    catch (e){
        const failed = [e];
        for (const [at, bytes] of taking.ranges ?? [])
        {
            try
            {
                taking.arena?.give(at, bytes);
            }
            catch (_e){
                failed.push(_e);
            }
        }
        throw failed.length === 1 ? e : new AggregateError(failed, 'cache: the keeper did not'
            + ` open, and ${failed.length - 1} of the ranges it took were not given back`);
    }
}

/**
 * The bytes of bodies moved together in one answer to who wants pages (`packPages`), and what a
 * body counts as at least: the move of a small one is its records, not its bytes.
 */
const PACK_STEP = 1 << 20;
const PACK_BODY = 1024;
/**
 * What a sweep does for room nobody asked for, once no more than `QUIET_BYTES` of bodies came since
 * the last: the pages no body lies in given back, but for an eighth of what the bodies take and
 * `SLACK_BYTES` at least, which the next bodies grow into; and where more than half of the rest is
 * holes, bodies moved together, `IDLE_STEP` of them a sweep, till a quarter is.
 */
const QUIET_BYTES = 1 << 20;
const SLACK_BYTES = 1 << 20;
const IDLE_GIVES = 1 << 24;
const IDLE_STEP = 1 << 18;

/**
 * `openKeeper`'s work, each range it takes recorded in `taking` while it opens.
 *
 * @param {KeeperOptions} options
 * @param {{ arena: import('./arena.js').Arena | null, ranges: Map<number, number> | null }} taking
 */
async function keeperOf(options, taking){
    const {
        segmentBytes = 16 * MIB, segmentAlign = RANGE_UNIT, packBytes = 64 * MIB, kind = 'cache',
        controlKind = 'control',
        coldAfterMs = 30_000, goneAfterMs = 7 * 24 * 3600_000, releaseAfterMs = 10_000,
        abandonAfterMs = Infinity, now = ()=>performance.now(), diskBytes = Infinity,
        diskCharged = ()=>0, diskPromised = Infinity,
    } = options;
    if (!(diskBytes >= 0))
    {
        throw new RangeError(`cache: a disk of ${diskBytes} bytes at most`);
    }
    if (!(diskPromised >= 0))
    {
        throw new RangeError(`cache: ${diskPromised} bytes of the disk promised to frames`);
    }
    /** The disk, null once closed: from then on the keeper is memory's only. */
    let disk = options.disk ?? null;
    // Ages are told on a 32-bit clock that wraps (`age`): a span past half of
    // it would read as a fresh one.
    for (const [name, ms] of Object.entries({ coldAfterMs, goneAfterMs, releaseAfterMs,
        abandonAfterMs }))
    {
        if (!(ms >= 0 && ms < 2 ** 31) && !(name === 'abandonAfterMs' && ms === Infinity))
        {
            throw new RangeError(`cache: ${name} ${ms} is not a span of 0 to 24.8 days`);
        }
    }
    const hotBounds = hotBoundsOf(options.hotMost, MAX_RECORDS);
    /** The bodies counted in those bounds, null for a keeper of none. */
    const hotCount = hotBounds.length === 0 ? null : openHotCount(hotBounds);
    checkSegmentBytes(segmentBytes);
    if (!(Number.isInteger(segmentAlign) && segmentAlign >= RANGE_UNIT && segmentAlign <= 2 ** 30
        && (segmentAlign & (segmentAlign - 1)) === 0))
    {
        throw new RangeError(`cache: segments aligned to ${segmentAlign} bytes,`
            + ' not a power of two from 4 KiB to 1 GiB');
    }
    // NaN compares false to every sum: no limit at all.
    const own = options.account === undefined;
    if (own && (typeof options.budget !== 'number' || !(options.budget >= 0)
        || !Number.isFinite(options.budget)))
    {
        throw new RangeError(`cache: a budget of ${options.budget} bytes`);
    }
    /** The most the segments may hold: their kind's ceiling, or the account's limit. */
    const budget = own ? /** @type {number} */ (options.budget)
        : openAccount(/** @type {import('./account.js').AccountMemory} */ (options.account))
            .bound(kind);
    if (!Number.isFinite(budget))
    {
        throw new RangeError(
            `cache: the account bounds ${kind} by nothing: a keeper needs a bound`);
    }
    // A body's place in a segment and in a pack is a 32-bit word of its record.
    if (!(packBytes > 0 && packBytes < 2 ** 31))
    {
        throw new RangeError(`cache: packs of ${packBytes} bytes: a pack holds under 2 GiB`);
    }
    /** The memory everything the keeper holds lies in. */
    const under = options.memory?.forCache?.() ?? options.memory ?? createArena({ bytes: 0,
        most: Math.min(MEMORY_MOST, Math.ceil((budget + CONTROL_MOST) / 65536) * 65536) });
    /** The room bodies left, where it is watched (`watchLeft`). @type {ReturnType<typeof openLeftRooms> | null} */
    const leftRooms = options.watchLeft === undefined ? null : openLeftRooms({ now,
        bytesTo: end=>(memoryBytes = viewReaching(memoryBytes, under.memory, end)),
        told: options.watchLeft });
    /** @type {import('./arena.js').Arena} */
    const arena = leftRooms === null ? under : Object.create(under, { give: {
        value: (/** @type {number} */ at, /** @type {number} */ bytes)=>{
            leftRooms.gone(at, at + bytes);
            under.give(at, bytes);
        } } });
    taking.arena = arena;
    const holds = arena.holds ?? 0;
    if (!(holds === 0 || (Number.isInteger(holds) && holds >= UNIT && holds <= 2 ** 30
        && (holds & (holds - 1)) === 0)))
    {
        throw new RangeError(`cache: an arena that holds ranges in units of ${holds} bytes`);
    }
    /**
     * The unit the keeper counts each range in: the arena's (`Arena.holds`), so that
     * what it counts is what the memory holds for it - a page of a machine's memory
     * for a 4 KiB range - and a page of its own where the arena holds as written.
     */
    const holdUnit = Math.max(UNIT, holds);
    /**
     * Whether a shared segment holds the arena's pages as its bodies reach them
     * (`Arena.extend`), not the whole of it from its take: a 512-byte body then
     * holds a page, not 16 MiB of a machine's memory. A segment no longer than a
     * page of it holds that page from its take, as any range does.
     */
    const reaching = holds > 0 && typeof arena.extend === 'function' && segmentBytes > holds;
    if (reaching && segmentAlign > holdUnit)
    {
        throw new RangeError(`cache: segments aligned to ${segmentAlign} bytes on pages of`
            + ` ${holdUnit}: a shared segment's room lists lie in the page before it`);
    }
    /** What a range of `bytes` holds of the memory from its take. @param {number} bytes */
    const heldOf = bytes=>Math.ceil(bytes / holdUnit) * holdUnit;
    /** Bytes of the memory the keeper's own ranges take: charged as its control kind. */
    let controlTaken = 0;
    /**
     * What the segments are taken from: the keeper takes no room of its own,
     * it cools for it. One of its own lies in its memory, its range counted as the
     * keeper's others are.
     */
    const account = openAccount(options.account ?? ownAccount());
    /**
     * The keeper's own account, where none is given: placed in a range of its
     * memory, counted as its other ranges, where that memory is shared; else a
     * buffer of its own (a memory of one thread's gives a new buffer as it
     * grows, no place for words other views hold).
     */
    function ownAccount(){
        const shape = { limit: Infinity, kinds: { [kind]: budget, [controlKind]: Infinity } };
        if (!(typeof SharedArrayBuffer === 'function'
            && isShared(arena.memory.buffer)))
        {
            return createAccountMemory(shape);
        }
        const at = arena.take(accountBytes(), undefined, undefined, true);
        if (at < 0)
        {
            throw new RangeError('cache: the memory has no room for the account\'s words');
        }
        taking.ranges?.set(at, accountBytes());
        controlTaken += heldOf(accountBytes());
        return createAccountMemory({ ...shape, memory: arena.memory, at });
    }
    /**
     * The keeper's views made again after a range is taken, once there are
     * views: a memory of one thread's detaches them as it grows.
     */
    let afterTake = ()=>{};
    /** Where the furthest range the keeper took for itself ends. */
    let rangesEnd = 0;
    /** The memory's bytes, as far as the keeper last needed them (`viewReaching`). */
    let memoryBytes = new Uint8Array(bufferTo(arena.memory, 0));
    /**
     * The ranges the memory refused the keeper - a segment, a segment's growth, a range
     * of its own words (the index grown) - and the bytes of the last: a reserve refused
     * for one says so (`REFUSED_HELD`) with what it lacked, for an urgent reserve to ask
     * of the spaces of frames.
     */
    let rangesRefused = 0;
    /** The ranges taken for the keeper's own words, ever. */
    let rangesTaken = 0;
    /** Negative where they lie apart, in ranges of their own (`newShared`): no run of pages. */
    let refusedBytes = 0;
    /**
     * Why the index last could not grow, the spaces of frames asked for its range and
     * refusing it (`Arena.ask`); null since a range was taken.
     *
     * @type {string | null}
     */
    let indexRefused = null;
    /** The memory refused a range of `bytes`. @param {number} bytes */
    const memoryRefused = bytes=>{
        rangesRefused++;
        refusedBytes = bytes;
    };
    /**
     * A range of `bytes` of the memory for the keeper's own words, zeroed, as
     * a range given back may hold anything: its offset, or -1 where the
     * memory has no room.
     *
     * @param {number} bytes
     */
    const takeRange = bytes=>{
        // On a unit of ranges whatever the arena: the root names each by its place word.
        let at = arena.take(bytes, RANGE_UNIT, bytes, true);
        if (at < 0 && arena.more?.(bytes) === true)
        {
            at = arena.take(bytes, RANGE_UNIT, bytes, true);
        }
        if (at < 0)
        {
            memoryRefused(bytes);
            // The index cannot wait for room - its thread serves the page file the
            // frames put out to - so the range is asked of them, not waited for: the
            // part it keeps ahead serves meanwhile, and the next take finds it made.
            const said = arena.ask?.(bytes) ?? null;
            if (said !== null)
            {
                indexRefused = `the memory refused the index ${bytes} bytes; ${said}`;
            }
            return -1;
        }
        indexRefused = null;
        taking.ranges?.set(at, bytes);
        memoryBytes = viewReaching(memoryBytes, arena.memory, at + bytes);
        // One that clears the pages somebody had: the others are zeros nobody has written yet, and
        // clearing them would have the process hold them all, used or not.
        arena.takesZero === true || zero(memoryBytes, at, bytes);
        controlTaken += heldOf(bytes);
        rangesEnd = Math.max(rangesEnd, at + bytes);
        rangesTaken++;
        afterTake();
        return at;
    };
    /** @param {number} at @param {number} bytes */
    const giveRange = (at, bytes)=>{
        arena.give(at, bytes);
        taking.ranges?.delete(at);
        controlTaken -= heldOf(bytes);
    };
    /** The bytes the memory refused the index as it grew, till a reserve makes them. */
    let indexWants = 0;
    /**
     * `takeRange` for the index as it grows: refused, the next reserve makes the place of
     * bodies (`makeIndexPlace`), which a page put out may not.
     *
     * @param {number} bytes
     */
    const takeForIndex = bytes=>{
        const at = takeRange(bytes);
        indexWants = at < 0 ? bytes : 0;
        return at;
    };
    const root = takeRange(ROOT_BYTES);
    const firstTable = takeRange(FIRST_TABLE * 4);
    const firstNames = takeRange(FIRST_NAMES * 2);
    // The first records too: a keeper opened over a RAM its frames fill later has
    // room for the page file's first names, which a put-out could not wait for.
    const firstRecords = takeRange(RECORD_CHUNK_WORDS * 4);
    const readers = options.readers;
    const identities = options.identities;
    /**
     * Whether `owner` was said gone, where the keeper has the identities' table: asked
     * after its claim or reservation is stored, as the repair of its gone fences first
     * and walks the records after - one of the two sees the other.
     *
     * @param {number} owner
     */
    const ownerGone = owner=>owner !== 0 && identities !== undefined
        && placeOfId(owner) <= identities.count && !identities.live(owner);
    /**
     * Record `id`, just granted to `owner` in `word`, taken back where `owner` was
     * said gone meanwhile: true where it was, the asker refused.
     *
     * @param {number} id @param {number} word @param {number} owner
     */
    const grantedGone = (id, word, owner)=>{
        if (!ownerGone(owner))
        {
            return false;
        }
        // Its room the keeper's again at the next reserve, as an abandon's is.
        if (index.takeBack(id, word))
        {
            index.committed();
        }
        return true;
    };
    const entriesAt = readers === undefined ? 0
        : takeRange(enteredBytes(readers.places, readers.slots));
    if (root < 0 || firstTable < 0 || firstNames < 0 || firstRecords < 0 || entriesAt < 0)
    {
        throw new RangeError('cache: the memory has no room for the index');
    }
    {
        const rootWords = new Int32Array(bufferReaching(arena.memory, root + ROOT_BYTES), root,
            ROOT_BYTES / 4);
        rootWords[H_LAYOUT] = CACHE_LAYOUT;
        drawNumber(rootWords, H_KEEPER);
        rootWords[H_TABLE] = placeWord(firstTable);
        rootWords[H_NAMES_AT] = placeWord(firstNames);
        rootWords[H_TABLE_SLOTS] = FIRST_TABLE;
        rootWords[ROOT_RECORDS] = placeWord(firstRecords);
        if (readers !== undefined)
        {
            rootWords[H_ENTRIES] = placeWord(entriesAt);
            rootWords[H_ENTRY_PLACES] = readers.places;
            rootWords[H_ENTRY_SLOTS] = readers.slots;
        }
    }
    /** Where the index lies: what a thread is handed to open the cache. */
    const shared = { memory: arena.memory, root };
    const index = viewIndex(shared);
    /** The readers' entries, read for the figures. */
    const entries = readers === undefined ? null : openEntries(index, { at: entriesAt / 4,
        places: readers.places, slots: readers.slots });
    /** The root's words: the header, then the chunks' places. */
    let header = index.header;
    /**
     * The keeper's own views of the memory, made again after it takes a range of its own past
     * them, or where a memory of one thread's grew, which detaches them.
     */
    let words = index.words;
    let names = index.names;
    const grownViews = ()=>{
        if (words.byteLength < rangesEnd || words.length === 0)
        {
            index.grown(rangesEnd);
            words = index.words;
            names = index.names;
            header = index.header;
        }
    };
    afterTake = grownViews;
    // The index's ranges taken above lie past the root its views were made for.
    grownViews();
    /** The memory's word each chunk of records begins at, as the root lists them. */
    /** @type {number[]} */
    const chunks = [firstRecords / 4];
    /** Where the names lie, as the memory's unit they begin at, and the units they have room for. */
    let namesAt = firstNames / 2;
    /** Where record `id`'s name lies in `names`: its place from the names' range. @param {number} id */
    const nameAt = id=>namesAt + get(id, R_NAME);
    let namesRoom = FIRST_NAMES;
    /** Where the table lies, and its slots. */
    let tableAt = firstTable;
    const started = now();

    /**
     * The segments by number, null for one let go, a number never given
     * twice: each a range of the memory, `size` bytes at `base`, a body's
     * place in it its offset from `base` (a record says the memory's).
     *
     * A segment of one body (`own`) has no `buddy`; `length` and `owner`,
     * its body's and its record. `reach`: the bytes of it the budget counts
     * (`grow`).
     *
     * A shared segment's room lists (`buddy`, at `lists`) cover `cover` bytes of it
     * from its start, grown as it fills (`widen`). `away`: how many pages of the arena
     * below its reach were given back while no body lay in them (`giveFree`), marked in its
     * lists, neither the budget's nor the memory's the segment holds until taken again
     * (`recall`): another's by then, maybe. `recallAt`: the tick none could be, `recallOn` the
     * first page that was another's then. `stoppedAt`: the first page past its
     * reach that was another's as it last grew (`grow`): it grows no further while that one is.
     * `weighed`: it had no page to give (`giveFree`), and has not grown since.
     *
     * @type {({ base: number, size: number,
     *     lists: number, cover: number, buddy: import('./buddy.js').Buddy | null,
     *     emptySince: number, length: number, reach: number, away: number, recallAt: number,
     *     recallOn: number, stoppedAt: number, weighed: boolean,
     *     owner: number } | null)[]}
     */
    const segments = [];
    /**
     * The numbers of the shared segments not let go, in order: what is placed
     * in. The budget counts each to the page past its last block (`grow`),
     * the last one holding none yet (`keepSpare`).
     *
     * @type {number[]}
     */
    const liveSegments = [];
    /**
     * The numbers of the shared segments of held memory, as `liveSegments`
     * are of bodies. Held memory is never taken back, cooled or moved:
     * placed among bodies that can leave, it would keep their whole segment
     * from going; placed apart, it costs the budget its own room alone.
     *
     * @type {number[]}
     */
    const heldSegments = [];
    /** Bytes of every segment holding memory, as the account holds them of `kind`. */
    let heldBytes = 0;
    /**
     * The pages the keeper last said it may give (`Arena.spare`), grown by every page
     * taken since: a word a sweep alone said would read none for bodies put after it.
     */
    let spareSaid = 0;
    /**
     * The packs on the disk by number, `pack-<number>`. A number is not given
     * twice in a run, nor one either index file names: a run after a torn
     * save may still read a pack let go of.
     *
     * @type {Map<number, DiskFile>}
     */
    const packs = new Map();
    /**
     * Packs let go of whose file may still be on the disk: removed behind a
     * promise not kept yet, or the disk failed to remove or cut it. Every
     * save lists them, so that a run reading the index lets go of what this
     * one could not, and no file is left that no index lists.
     *
     * @type {Set<number>}
     */
    const going = new Set();
    /** Bytes each pack's file holds as far as this run knows, and of them bodies a record leads to. */
    /** @type {Map<number, number>} */
    const filled = new Map();
    /** @type {Map<number, number>} */
    const live = new Map();
    /**
     * The sum of `filled`, kept as it changes (`fill`, `unfill`) so a pack chosen
     * under a disk bound adds nothing up; `figures` checks it against the sum.
     */
    let onDiskBytes = 0;
    /** Pack `number`'s file holds `bytes`. @param {number} number @param {number} bytes */
    const fill = (number, bytes)=>{
        onDiskBytes += bytes - (filled.get(number) ?? 0);
        filled.set(number, bytes);
    };
    /** Pack `number` is no more. @param {number} number */
    const unfill = number=>{
        onDiskBytes -= filled.get(number) ?? 0;
        filled.delete(number);
        stayPacks.delete(number);
    };
    /** The number the next pack opened takes. */
    let nextPackNumber = 0;
    /** The pack bodies are appended to, and where: of the kind last asked for (`packOf`). */
    let pack = -1;
    let packTop = 0;
    /**
     * Whether only copies and bodies needed go to packs of their own (`APART`), the others to
     * theirs (`TOGETHER`):
     * once the disk's room is known, as a pack that holds one cannot be given up for a frame.
     */
    let apart = false;
    /** The kind `pack` is of, and the pack open for the other. */
    let packKind = TOGETHER;
    let otherPack = -1;
    /** The packs only copies lie in, those let go of whose file is there still with them. */
    const stayPacks = new Set();
    /** Packs opened ahead and taken so far. */
    let packsTaken = 0;
    /** The next pack, opened ahead: opening a file may not be synchronous. @type {Promise<DiskFile> | null} */
    let nextPack = null;
    /** Its number while it opens, -1 for none: listed, since its file may be made already. */
    let opening = -1;
    /** @type {{ number: number, file: DiskFile } | null} */
    let readyPack = null;
    /** The disk refused a write since the last sweep: room is made on it then. */
    let refused = false;
    /** The bytes of bodies needed in packs of the others, at most: moved before such a pack goes. */
    let lentToNeeded = 0;
    /** And one of a body that stays, for want of room in their part of it. */
    let partRefused = false;
    /**
     * Why a body last found no way to the disk: what one that goes for it is counted under.
     *
     * @type {'refused' | 'diskFull' | 'notOpen'}
     */
    let noWay = 'refused';
    /** The last pack asked for did not open: none is waited for until one does. */
    let openFailed = false;
    /**
     * Records whose entry in the saved index may have changed since the last
     * save: each the record its name leads to (`replaceRecord` hands it on).
     *
     * @type {Set<number>}
     */
    let changed = new Set();
    /**
     * Those of them the save under way enters (`savePart`), `changed` begun anew: whatever of
     * them changes meanwhile is the next one's too. Null between saves.
     *
     * @type {Set<number> | null}
     */
    let entering = null;
    /** Record `id`'s entry owed to no save any more. @param {number} id */
    const oweNoMore = id=>{
        changed.delete(id);
        entering?.delete(id);
    };
    /**
     * Record `id`'s entry is owed to the next save: noted only where there is
     * a disk to save to, so a keeper of memory alone, or one closed, keeps
     * nothing for a save that never comes.
     *
     * @param {number} id
     */
    const owe = id=>{
        if (disk !== null)
        {
            changed.add(id);
            if (!strict && (get(id, R_FLAGS) & F_ON_DISK) !== 0 && isKept(get(id, R_FLAGS)))
            {
                strict = true;
                // Each file anew: neither may name an only copy where it is not any more.
                basesOwed = Math.max(basesOwed, 2);
            }
        }
    };
    /** The longest each kind of the keeper's work held its thread, in ms of its clock. */
    const holdPeak = { save: 0, savePart: 0, sweep: 0, sweepPart: 0, bound: 0, raise: 0,
        room: 0 };
    /** And all of a kind together: one within another is in both. */
    const holdTotal = { ...holdPeak };
    /**
     * Of each of those, the longest call of the disk within it: which, its ms and its bytes, for
     * a flush those written to the file since the one before; null where it made none. And the
     * step the longest part of a save was at.
     *
     * @typedef {{ call: 'read' | 'write' | 'flush' | 'truncate', file: 'pack' | 'index' | 'pages',
     *     ms: number, bytes: number }} DiskCall
     */
    /** @type {Record<keyof typeof holdPeak, DiskCall | null>} */
    const holdCalls = { save: null, savePart: null, sweep: null, sweepPart: null, bound: null,
        raise: null, room: null };
    let savePartStep = '';
    /**
     * How many calls of the disk took so long or longer, by `CALL_MS`: each holds this thread, and
     * whoever asks something of it.
     *
     * @type {Record<DiskCall['call'], number[]>}
     */
    const slowCalls = { read: CALL_MS.map(()=>0), write: CALL_MS.map(()=>0),
        flush: CALL_MS.map(()=>0), truncate: CALL_MS.map(()=>0) };
    /** The longest call of the disk since the last `beginHold`, `ms` -1 for none. @type {DiskCall} */
    const longest = { call: 'read', file: 'pack', ms: -1, bytes: 0 };
    /**
     * The clock as a work timed begins. One within another (bodies cooled for a bound as one is
     * raised) begins the outer's longest call anew: its own are told under its own kind.
     */
    const beginHold = ()=>{
        longest.ms = -1;
        return now();
    };
    /**
     * When the room a body is made began to cost more than one body gone, -1 before that: a full
     * cache makes some at each put, and the clock read twice was a tenth of a small one's.
     */
    let roomBegan = 0;
    /** The keeper's counts as the work for room under way began, and what the longest did. */
    const roomFrom = { cooled: 0, written: 0, moved: 0, movedBytes: 0, oldestListed: 0 };
    /** @type {typeof roomFrom | null} */
    let roomPeakWork = null;
    const roomNoted = ()=>{
        roomFrom.cooled = counts.cooled;
        roomFrom.written = counts.written;
        roomFrom.moved = counts.moved;
        roomFrom.movedBytes = counts.movedBytes;
        roomFrom.oldestListed = counts.oldestListed;
    };
    /** A walk over the bodies or a call of the disk begins, maybe for a body's room. */
    const roomCosts = (began = roomBegan < 0 ? now() : 0)=>{
        roomBegan < 0 && roomNoted();
        roomBegan = roomBegan < 0 ? began : roomBegan;
    };
    /**
     * Work of `what` that began at `began` is over.
     *
     * @param {keyof typeof holdPeak} what @param {number} began
     */
    const noteHold = (what, began)=>{
        const took = now() - began;
        holdTotal[what] += took;
        if (took > holdPeak[what])
        {
            holdPeak[what] = took;
            holdCalls[what] = longest.ms >= 0 ? { ...longest } : null;
            roomPeakWork = what !== 'room' ? roomPeakWork : {
                cooled: counts.cooled - roomFrom.cooled,
                written: counts.written - roomFrom.written,
                moved: counts.moved - roomFrom.moved,
                movedBytes: counts.movedBytes - roomFrom.movedBytes,
                oldestListed: counts.oldestListed - roomFrom.oldestListed };
        }
    };
    /**
     * `file` with the longest of its calls noted.
     *
     * @param {DiskFile} file @param {DiskCall['file']} which
     * @returns {DiskFile}
     */
    const timedFile = (file, which)=>{
        let unflushedBytes = 0;
        /** @param {DiskCall['call']} call @param {number} began @param {number} bytes */
        const note = (call, began, bytes)=>{
            roomCosts(began);
            const took = now() - began;
            for (let k = 0; k < CALL_MS.length && took >= CALL_MS[k]; k++)
            {
                slowCalls[call][k]++;
            }
            if (took > longest.ms)
            {
                longest.call = call;
                longest.file = which;
                longest.ms = took;
                longest.bytes = bytes;
            }
        };
        return {
            read(view, where){
                const began = now();
                const bytes = file.read(view, where);
                note('read', began, view.length);
                return bytes;
            },
            write(view, where){
                const began = now();
                const bytes = file.write(view, where);
                unflushedBytes += view.length;
                note('write', began, view.length);
                return bytes;
            },
            flush(){
                const began = now();
                file.flush();
                note('flush', began, unflushedBytes);
                unflushedBytes = 0;
            },
            getSize: ()=>file.getSize(),
            truncate(size){
                const began = now();
                file.truncate(size);
                note('truncate', began, size);
            },
            close: ()=>file.close(),
        };
    };
    /** A pack was flushed since the last save said how much of each the disk is sure to hold. */
    let heldOwed = false;
    /** The packs whose file may be on the disk are not the ones the last save listed. */
    let packsChanged = false;
    /** Closed: no file is opened any more. */
    let closed = false;
    /** What the close said, said again by a close after it. */
    let closedWhole = false;

    const counts = {
        reserved: 0, refusedRoom: 0, refusedLarge: 0, gaveWayBytes: 0,
        replaced: 0, raised: 0, raiseFailed: 0, cooled: 0, written: 0, writtenBytes: 0, gone: 0,
        pastBudget: 0, loaded: 0, saved: 0,
        namesPacked: 0, segmentsMade: 0, segmentsLetGo: 0, letGoBytes: 0,
        deadDiskBytes: 0,
        diskFailures: 0, lostOnDisk: 0, abandoned: 0, skippedEntries: 0,
        segmentFailures: 0, wholeSaves: 0, savedBytes: 0, compactedBytes: 0, packsRemoved: 0,
        reclaimedBytes: 0, evicted: 0, lostAtClose: 0, takenBack: 0, oldestListed: 0,
        pagesOut: 0, pagesOutBytes: 0, pagesIn: 0, cooledNow: 0, coolNowRefused: 0,
        // Pages of a segment given back and wanted again, and of them those another had by then.
        recalled: 0, recallMet: 0,
        gaveForDemand: 0, freeGivenBytes: 0, moved: 0, movedBytes: 0, clearedLow: 0,
        // Homes that frames wait for and the cache has: asked for, and its still after; and how
        // often what it holds for good was weighed.
        placesAsked: 0, placesStayed: 0, heldWeighed: 0, cooledForPlace: 0,
        released: 0, releasedBytes: 0, strayPacks: 0, segmentBytesPeak: 0, roomAsked: 0,
        roomMade: 0, roomRefused: 0,
        roomFreedBytes: 0, sweepRecords: 0, droppedRead: 0, dropMarked: 0, diskFull: 0,
        packNotOpen: 0, claims: 0, claimsRefused: 0,
        // Bodies of a run before looked at by their sum, and those whose bytes were not theirs.
        sumsChecked: 0, sumsWrong: 0,
        // The index and the packs a run before left unflushed, flushed as the store opens.
        openFlushes: 0, openFlushMs: 0, openFlushMsPeak: 0,
        // The index flushed as its file grew long, so that the other may begin.
        indexSettled: 0, indexSettledMsPeak: 0,
    };
    /** Of `counts.gone`, the bodies that went for each reason: their sum is it. */
    const goneWhy = {
        // Dropped by name or prefix, or asked away while read.
        asked: 0,
        // Cold and unread for `goneAfterMs`.
        old: 0,
        // Out of memory with no disk to go to: none, or kept off it by its flags.
        noDisk: 0,
        // The disk would have had it: past its bound, a write that failed, no pack that opens.
        diskFull: 0, refused: 0, notOpen: 0,
        // Off the disk for newer bodies or frames, or its copy lost by a flush that failed.
        evicted: 0, lost: 0,
    };
    /** A body gone for `why`, counted. @param {keyof typeof goneWhy} why */
    const wentFor = why=>{
        counts.gone++;
        goneWhy[why]++;
    };

    /**
     * Whether what is written is flushed as the run goes, before a copy leaves memory and before
     * an index names it: from the first only copy kept for the next run on. Any other body can
     * be made again, so one the disk lost in a power cut is only told from its sum.
     */
    let strict = false;
    /** Whether a body of `flags` is an only copy the next run is to have. @param {number} flags */
    const isKept = flags=>(flags & (F_ONLY_COPY | F_THIS_RUN | F_NO_DISK)) === F_ONLY_COPY;
    /**
     * The sum of each record's body on the disk, by chunks of records as the index grows: the
     * keeper's alone, written with the body's place there.
     *
     * @type {Uint32Array[]}
     */
    const sums = [];
    /** @param {number} id */
    const sumOf = id=>sums[id >>> 12]?.[id & (RECORD_CHUNK - 1)] ?? 0;
    /** @param {number} id @param {number} sum */
    const setSum = (id, sum)=>{
        const at = id >>> 12;
        if (sums[at] === undefined)
        {
            sums[at] = new Uint32Array(RECORD_CHUNK);
            sumBytes += sums[at].byteLength;
            settleControl();
        }
        sums[at][id & (RECORD_CHUNK - 1)] = sum;
    };
    let sumBytes = 0;
    /**
     * Whether `bytes`, read from the disk, are record `id`'s body.
     *
     * @param {number} id @param {Uint8Array} bytes
     */
    const bodyWhole = (id, bytes)=>{
        if ((get(id, R_FLAGS) & F_DOUBT) === 0)
        {
            return true;
        }
        const whole = bodySum(bytes) === sumOf(id);
        checked(id, whole);
        return whole;
    };
    /** Record `id`'s body was looked at. @param {number} id @param {boolean} whole */
    const checked = (id, whole)=>{
        counts.sumsChecked++;
        if (!whole)
        {
            counts.sumsWrong++;
            return;
        }
        // Said by the next save, so that no later run looks at it again.
        set(id, R_FLAGS, get(id, R_FLAGS) & ~F_DOUBT);
        owe(id);
    };

    /**
     * The clock in ms since the keeper opened, as a 32-bit word: it wraps
     * after 24.8 days, so times are compared by `age`, never by size.
     */
    const tick = ()=>Math.max(0, Math.floor(now() - started)) | 0;
    /**
     * How long since `since`, both of `tick`. A stamp is never after the
     * clock, so a difference past half the word is one that long ago or more.
     *
     * @param {number} at @param {number} since
     */
    const age = (at, since)=>{
        const ms = (at - since) | 0;
        return ms < 0 ? 2 ** 31 : ms;
    };

    // --- records ------------------------------------------------------------

    /**
     * The word record `id` begins at: its chunk's place kept here, as the
     * keeper made every chunk, not read from the root at each field.
     *
     * @param {number} id
     */
    const recordAt = id=>chunks[id >>> 12] + (id & (RECORD_CHUNK - 1)) * RECORD_WORDS;
    /** @param {number} id @param {number} field */
    const get = (id, field)=>words[recordAt(id) + field];
    /** @param {number} id @param {number} field @param {number} value */
    const set = (id, field, value)=>{
        words[recordAt(id) + field] = value;
    };
    /** @param {number} id */
    const stateWordOf = id=>Atomics.load(words, recordAt(id) + R_STATE);
    /**
     * Whether record `id`, in `state`, is a claim and no more: claimed, or a
     * claim retired - no body, no room.
     *
     * @param {number} id @param {number} state
     */
    const claimOnly = (id, state)=>state === CLAIMED
        || (state === RETIRED_WRITING && get(id, R_SEGMENT) < 0);
    /**
     * The names whose bodies are to stay somewhere while this run needs them (`need`), each with
     * how often it was asked; by record, whether its name is one, for what looks at every body.
     *
     * @type {Map<string, number>}
     */
    const needs = new Map();
    let neededIds = new Uint8Array(0);
    /** @param {number} id @param {boolean} is */
    const sayNeeded = (id, is)=>{
        if (is && id >= neededIds.length)
        {
            const longer = new Uint8Array(Math.max(1024, id + 1, neededIds.length * 2));
            longer.set(neededIds);
            neededIds = longer;
        }
        if (id < neededIds.length)
        {
            neededIds[id] = is ? 1 : 0;
        }
    };
    /**
     * Whether body `id`, of `flags`, may leave memory only with a copy on the disk, and its copy
     * there only to another place of it: an only copy, or one needed now.
     *
     * @param {number} id @param {number} flags
     */
    const mustStay = (id, flags)=>(flags & F_ONLY_COPY) !== 0
        || (id < neededIds.length && neededIds[id] === 1);
    /**
     * The room of only copies in memory with none on the disk, by record, below 0 where the disk
     * is never to have it; and their sums, those that may go there and those that may not.
     */
    let aloneRoom = new Int32Array(0);
    let aloneBytes = 0;
    let stuckBytes = 0;
    /** Record `id` counted among them no more, if it was. @param {number} id */
    const leaveAlone = id=>{
        const was = id < aloneRoom.length ? aloneRoom[id] : 0;
        if (was !== 0)
        {
            aloneRoom[id] = 0;
            aloneBytes -= was > 0 ? was : 0;
            stuckBytes += was < 0 ? was : 0;
        }
    };
    /**
     * Record `id` counted among them as it is now: placed, left, written, or its copy lost.
     *
     * @param {number} id @param {number} [length]  its body's, before its record says it
     */
    const countAlone = (id, length = get(id, R_LENGTH))=>{
        const flags = get(id, R_FLAGS);
        const segment = get(id, R_SEGMENT);
        const alone = segment >= 0 && (flags & (F_ONLY_COPY | F_ON_DISK | F_HELD)) === F_ONLY_COPY;
        if (id >= aloneRoom.length)
        {
            if (!alone)
            {
                return;
            }
            const longer = new Int32Array(Math.max(1024, id + 1, aloneRoom.length * 2));
            longer.set(aloneRoom);
            aloneRoom = longer;
        }
        if (alone)
        {
            const bytes = segmentAt(segment).buddy === null ? segmentAt(segment).size
                : grainsOf(length);
            const never = (flags & F_NO_DISK) !== 0;
            const is = never ? -bytes : bytes;
            leaveAlone(id);
            aloneRoom[id] = is;
            aloneBytes += never ? 0 : bytes;
            stuckBytes += never ? bytes : 0;
            return;
        }
        leaveAlone(id);
    };
    /** @param {number} id @param {number} state */
    const store = (id, state)=>{
        // Only this thread makes a body cold, or takes one from there. One brought back is counted
        // out of there as it is placed, so a put pays nothing here.
        if (state === COLD)
        {
            bodies.cold(id, get(id, R_LENGTH));
        }
        else if (state === GONE)
        {
            bodies.leaveDisk(id);
        }
        Atomics.store(words, recordAt(id) + R_STATE, stateWord(state));
    };
    /** The bodies in memory and on the disk, counted as each comes and goes. */
    const bodies = openBodyCounts((id, prefix)=>namedUnder(id, prefix), ()=>{
        const placedBytes = keeper.placedBytes();
        return { hotBytes: placedBytes - keeper.roundingBytes(), placedBytes };
    });

    /**
     * Room for a name of `length` units more: the names packed into a range
     * of twice the room at least, where the memory has one, else together
     * where they are. Taken ahead (`AHEAD`): once the names fill three
     * quarters of their room, a range is asked at each name, and the room
     * left serves while the memory refuses one - a page put out, which may not
     * wait, finds its name's room made before the RAM filled. Whether there
     * is room now.
     *
     * @param {number} length
     */
    const nameRoom = length=>{
        const units = header[H_NAMES] + length;
        if (units <= namesRoom - namesRoom / AHEAD || namesRoom >= MAX_NAME_UNITS
            && units <= namesRoom)
        {
            return true;
        }
        const room = Math.min(MAX_NAME_UNITS, Math.max(units, namesRoom * 2));
        const at = room > namesRoom ? takeForIndex(room * 2) : -1;
        if (at < 0)
        {
            if (units > namesRoom)
            {
                packNames(namesAt, namesRoom);
            }
            return header[H_NAMES] + length <= namesRoom;
        }
        grownViews();
        const old = namesAt;
        const oldRoom = namesRoom;
        packNames(at / 2, room);
        // A thread still reading the old range checks the epoch the packing
        // moved before it trusts a name it found there (`viewIndex().holds`).
        giveRange(old * 2, oldRoom * 2);
        settleControl();
        return true;
    };

    /**
     * Records no name leads to any more (retired, then left by their
     * readers), kept for the next name or rewrite that needs one: a name
     * written anew while read takes a record, and gives one back once read.
     *
     * @type {number[]}
     */
    const free = [];
    /** Names in the table: what it is sized by (each name leads to one record). */
    let named = 0;
    /** Slots of the table a name left (`TABLE_LEFT`): a lookup passes over them as over a name. */
    let left = 0;
    /** Units of the names in the table: the names a pack keeps, but for a record retired. */
    let namedUnits = 0;
    /** The mark the next reservation or claim takes (`WRITING`, `CLAIMED`). */
    let nextMark = 1;
    /** A mark of its own for a reservation or a claim. */
    const newMark = ()=>{
        const mark = nextMark;
        nextMark = nextMark === MAX_MARK ? 1 : nextMark + 1;
        return mark;
    };
    /** The last writer numbered (`newWriter`). */
    let lastWriter = 0;
    /**
     * By record, the writer of its reservation, for the writers numbered:
     * while it is written, and until a sweep passes it after.
     */
    const writers = new Map();

    /**
     * The record of `name`, made where there is none.
     *
     * @param {string} name
     */
    const recordOf = name=>{
        const known = index.find(name);
        if (known >= 0)
        {
            return known;
        }
        if (header[H_NAMES] + name.length > MAX_NAME_UNITS)
        {
            packNames(namesAt, namesRoom);
        }
        // Room for its record, its table slot and its name first: a name
        // written for none would be spent.
        if ((free.length === 0 && header[H_COUNT] >= MAX_RECORDS)
            || header[H_NAMES] + name.length > MAX_NAME_UNITS || !tableRoom()
            || !nameRoom(name.length))
        {
            return -1;
        }
        const from = namesAt + header[H_NAMES];
        const [a, b] = hashName(name);
        const id = newRecord(a, b, header[H_NAMES], name.length);
        if (id < 0)
        {
            return -1;
        }
        for (let i = 0; i < name.length; i++)
        {
            names[from + i] = name.charCodeAt(i);
        }
        header[H_NAMES] += name.length;
        insert(id, a);
        namedUnits += name.length;
        needs.size > 0 && sayNeeded(id, needs.has(name));
        return id;
    };

    /**
     * The next chunk of records, its let-go bits with it, before any record of
     * it is anyone's, so a reader letting one go finds its bit. A chunk is never
     * moved: readers meet on its words in place. Whether the memory gave it.
     */
    const addChunk = ()=>{
        const at = takeForIndex(RECORD_CHUNK_WORDS * 4);
        if (at < 0)
        {
            return false;
        }
        Atomics.store(header, ROOT_RECORDS + chunks.length, placeWord(at));
        chunks.push(at / 4);
        grownViews();
        settleControl();
        return true;
    };

    /**
     * A record of no body yet, one given back or a new one at the end of the
     * records, not in the table: its id, or -1 where the records are full.
     *
     * @param {number} a @param {number} b @param {number} namePlace  its name's place
     *     from the names' range (`R_NAME`) @param {number} nameLength
     */
    const newRecord = (a, b, namePlace, nameLength)=>{
        const count = header[H_COUNT];
        const id = free.length > 0 ? /** @type {number} */ (free[free.length - 1]) : count;
        if (id >= MAX_RECORDS)
        {
            return -1;
        }
        // The chunk the record lies in, where the one taken ahead was refused.
        if ((id >>> 12) >= chunks.length && !addChunk())
        {
            return -1;
        }
        // The next chunk taken ahead, while half of the records are left: a
        // page put out, which may not wait, takes a record of room made before the
        // RAM filled. Refused, it is asked again at the next record.
        if (id === count && id + RECORDS_AHEAD >= chunks.length * RECORD_CHUNK
            && chunks.length < MAX_RECORDS / RECORD_CHUNK)
        {
            addChunk();
        }
        if (id !== count)
        {
            free.pop();
        }
        // A record given back is gone: no one enters it while its name is
        // written, and the state stored after says whose it is now.
        set(id, R_HASH_A, a);
        set(id, R_HASH_B, b);
        set(id, R_NAME, namePlace);
        set(id, R_NAME_LENGTH, nameLength);
        bodies.named(id);
        set(id, R_SEGMENT, -1);
        set(id, R_PACK, -1);
        set(id, R_FLAGS, 0);
        store(id, GONE);
        if (id === count)
        {
            Atomics.store(header, H_COUNT, id + 1);
        }
        return id;
    };

    /**
     * The name of record `old` led to a new record from now on, its name
     * shared; `old` retired, its readers or its writer left to finish. The new
     * one's id, or -1 where the records are full.
     *
     * @param {number} old
     */
    const replaceRecord = old=>{
        const id = newRecord(get(old, R_HASH_A), get(old, R_HASH_B), get(old, R_NAME),
            get(old, R_NAME_LENGTH));
        if (id < 0)
        {
            return -1;
        }
        const table = index.table();
        const mask = table.length - 1;
        for (let slot = get(old, R_HASH_A) & mask; ; slot = (slot + 1) & mask)
        {
            if (table[slot] === old + 1)
            {
                Atomics.store(table, slot, id + 1);
                break;
            }
        }
        for (;;)
        {
            // A reservation or a claim keeps its mark for its writer's commit or
            // give-up; a body read keeps its readers.
            const word = stateWordOf(old);
            const retired = stateOf(word) === WRITING || stateOf(word) === CLAIMED
                ? stateWord(RETIRED_WRITING, readersOf(word))
                : stateWord(RETIRED, readersOf(word)) | (word & TRANSFER);
            if (Atomics.compareExchange(words, recordAt(old) + R_STATE, word, retired) === word)
            {
                break;
            }
        }
        // The state looked at to replace it may have moved since (its last
        // reader gone, its writer committed or abandoned): no one in it now
        // marks it for letting go, so it goes here, not at a sweep.
        if (stateWordOf(old) === stateWord(RETIRED))
        {
            takeRetired(old);
        }
        // The name leads to the new record: its entry is said by that one, and its need.
        sayNeeded(id, old < neededIds.length && neededIds[old] === 1);
        sayNeeded(old, false);
        oweNoMore(old);
        owe(id);
        return id;
    };

    /**
     * Record `id`, retired and no one in it any more, now gone: its room
     * given back and the record kept for another name (`free`).
     *
     * @param {number} id
     */
    const letGo = id=>{
        if (get(id, R_SEGMENT) >= 0)
        {
            giveBack(id);
        }
        forgetDisk(id, false, 'anew');
        set(id, R_FLAGS, 0);
        // No name leads to it: nothing of it is the saved index's.
        oweNoMore(id);
        giveName(id);
    };

    /**
     * Record `id`, gone, kept for another name: it names nothing, so a
     * reader that remembers it finds it is not its name's (`holds`), and a
     * pack of the names leaves its name out.
     *
     * @param {number} id
     */
    const giveName = id=>{
        sayNeeded(id, false);
        set(id, R_NAME, -1);
        set(id, R_NAME_LENGTH, 0);
        free.push(id);
    };

    /**
     * The name of record `id`, gone with nothing of it left - no room, no
     * copy on the disk, nothing owed to a save - leads to no record any more:
     * its slot left (`TABLE_LEFT`), its record given back, its units dead
     * until the names are packed. A name put only once and dropped holds
     * nothing after, so the index is the size of the names held, not of
     * every name a run ever wrote.
     *
     * @param {number} id
     */
    const forgetName = id=>{
        const table = index.table();
        const mask = table.length - 1;
        for (let slot = get(id, R_HASH_A) & mask; ; slot = (slot + 1) & mask)
        {
            const entry = table[slot];
            if (entry === id + 1)
            {
                Atomics.store(table, slot, TABLE_LEFT);
                break;
            }
            if (entry === 0)
            {
                throw new Error(`cache: record ${id} is gone and named, and no name leads to it`);
            }
        }
        named--;
        left++;
        namedUnits -= get(id, R_NAME_LENGTH);
        giveName(id);
    };

    /**
     * The names records name, packed together from the first unit: the
     * units of names gone are room again. The epoch moves first, so a reader
     * that remembers a place from before finds it is not its name's
     * (`holds`), and one looking up meanwhile looks again (odd); stored and
     * loaded again before a unit is written over, which keeps those writes
     * after it (see the journal), and moved again once all is written.
     */
    const packNames = (/** @type {number} */ into, /** @type {number} */ room)=>{
        /** @type {number[]} */
        const naming = [];
        for (let id = 0; id < header[H_COUNT]; id++)
        {
            if (get(id, R_NAME) >= 0)
            {
                naming.push(id);
            }
        }
        // In the order the names lie: packed into the same range each moves
        // back, never over a name not moved yet. A record retired shares its
        // name with the one its name leads to now.
        naming.sort((x, y)=>get(x, R_NAME) - get(y, R_NAME));
        Atomics.store(header, H_NAMES_EPOCH, Atomics.load(header, H_NAMES_EPOCH) + 1);
        Atomics.load(header, H_NAMES_EPOCH);
        let to = 0;
        let lastFrom = -1;
        let lastTo = 0;
        for (const id of naming)
        {
            const from = nameAt(id);
            if (from !== lastFrom)
            {
                const length = get(id, R_NAME_LENGTH);
                names.copyWithin(into + to, from, from + length);
                lastFrom = from;
                lastTo = to;
                to += length;
            }
            set(id, R_NAME, lastTo);
        }
        namesAt = into;
        Atomics.store(header, H_NAMES_AT, placeWord(into * 2));
        namesRoom = room;
        header[H_NAMES] = to;
        Atomics.store(header, H_NAMES_EPOCH, Atomics.load(header, H_NAMES_EPOCH) + 1);
        counts.namesPacked++;
    };

    /**
     * Takes record `id` back where it is retired and no one is in it: true
     * where it was, and is gone now (`letGo`).
     *
     * @param {number} id
     */
    const takeRetired = id=>{
        const empty = stateWord(RETIRED);
        if (Atomics.compareExchange(words, recordAt(id) + R_STATE, empty,
            stateWord(GONE)) !== empty)
        {
            return false;
        }
        letGo(id);
        return true;
    };

    /**
     * Room in the table for one name more: a larger one made where it is half
     * full, of the same size where it is mostly slots names left, so names
     * put and dropped never grow it. False where it is full and the memory
     * has no room for another.
     */
    const tableRoom = ()=>{
        const table = index.table();
        if ((named + left + 1) * 2 <= table.length)
        {
            return true;
        }
        const slots = (named + 1) * 4 > table.length ? table.length * 2 : table.length;
        const at = takeForIndex(slots * 4);
        if (at < 0)
        {
            return named + left + 1 < table.length;
        }
        grownViews();
        const into = words.subarray(at / 4, at / 4 + slots);
        const mask = slots - 1;
        // What the table leads to now, not every record: a retired one
        // is no name's any more, and put back it would lead its name to
        // a body written over since.
        for (const entry of table)
        {
            if (entry <= 0)
            {
                continue;
            }
            let slot = get(entry - 1, R_HASH_A) & mask;
            while (into[slot] !== 0)
            {
                slot = (slot + 1) & mask;
            }
            into[slot] = entry;
        }
        // Its place first, then the generation a thread looks at: a thread
        // that sees the new generation reads the new place.
        const old = tableAt;
        const oldSlots = table.length;
        Atomics.store(header, H_TABLE, placeWord(at));
        Atomics.store(header, H_TABLE_SLOTS, slots);
        Atomics.add(header, H_TABLE_GENERATION, 1);
        tableAt = at;
        left = 0;
        // A thread still on the old range takes candidates from it, each
        // checked against its record (`viewIndex().find`).
        giveRange(old, oldSlots * 4);
        settleControl();
        return true;
    };

    /** @param {number} id @param {number} first */
    const insert = (id, first)=>{
        const table = index.table();
        const mask = table.length - 1;
        // The first slot a name left on the way, else the empty one at its
        // end: a lookup of a name further on passes over either.
        let slot = first & mask;
        let at = -1;
        while (table[slot] !== 0)
        {
            if (at < 0 && table[slot] === TABLE_LEFT)
            {
                at = slot;
            }
            slot = (slot + 1) & mask;
        }
        if (at >= 0)
        {
            slot = at;
            left--;
        }
        Atomics.store(table, slot, id + 1);
        named++;
    };

    // --- segments -----------------------------------------------------------

    /**
     * A body over this many bytes has a segment of its own (`placeOwn`); one
     * of this many or fewer is placed in a block of a shared segment. A body
     * of half a segment or more needs a whole half free to be placed in, and
     * is let go of only when every body of that half can go; above a quarter,
     * a power-of-two body (a 1024 x 1024 texture) needs its whole block
     * either way. A page at least: a body of one takes one either way.
     */
    const large = Math.max(UNIT, segmentBytes / 4);
    /**
     * The largest own segment: the budget, within the 32-bit words a body's
     * length and place are kept in. A body past it is refused before
     * anything moves for it.
     */
    const ownMost = Math.min(Math.floor(budget / UNIT) * UNIT, 2 ** 31 - UNIT);
    /** @param {number} length */
    const pageOf = length=>Math.ceil(length / UNIT) * UNIT;
    /** The budget an own segment for a body of `length` takes. @param {number} length */
    const ownNeed = length=>heldOf(pageOf(length));
    /**
     * The budget a body of `length` takes in a fresh shared segment: the page its
     * grains reach (the arena's unit of it), or the whole segment where the arena
     * holds a range from its take and cannot extend it.
     *
     * @param {number} length
     */
    const freshNeed = length=>(holds > 0 && !reaching ? heldOf(segmentBytes)
        : heldOf(pageOf(grainsOf(length))));
    /** Whether a body of `length` has a segment of its own: past a quarter of a segment. @param {number} length */
    const ownsSegment = length=>length > large;
    /** The bytes a body of `length` takes in memory: its grains, or its own segment. @param {number} length */
    const placedOf = length=>(ownsSegment(length) ? pageOf(length) : grainsOf(length));
    /**
     * Whether a segment can hold a body of `length` within the budget: a
     * shared one the page its grains reach, an own one its pages.
     *
     * @param {number} length
     */
    const fits = length=>length > 0
        && (ownsSegment(length) ? pageOf(length) <= ownMost && ownNeed(length) <= budget
            : freshNeed(length) <= budget);

    /** @param {number} at */
    const segmentAt = at=>/** @type {NonNullable<typeof segments[0]>} */ (segments[at]);
    /**
     * The range of the memory the disk's pieces go through (pages put out
     * together, a body from pack to pack, memory that may grow): at most
     * `IO_PIECE`, taken once it is first wanted (`pieceOf`), its place and
     * its bytes.
     */
    let ioScratchAt = -1;
    let ioScratchBytes = 0;
    /** Small bodies on their way out of a pack, written many at once: read, not written yet. */
    const carried = { view: new Uint8Array(0), bytes: 0, shelf: TOGETHER, ids: /** @type {number[]} */ ([]),
        sums: /** @type {number[]} */ ([]) };
    /**
     * What was read of a pack past the body raised last: `have` bytes from `from` of `file`.
     * `next`: where the raise before ended, for one that goes on from there to be known.
     */
    const readAhead = { file: /** @type {DiskFile | null} */ (null), bytes: new Uint8Array(0),
        from: 0, have: 0, next: 0 };
    /**
     * The keeper's own memory beside its segments - the index's records,
     * names and table, the shared segments' room lists, the disk's piece -
     * charged as `controlKind`, so what the account says the keeper holds is
     * all it holds, its segments' ceiling still theirs. That memory is made
     * when it is charged, settled at each sweep and figures: taken past the
     * limit where there is no room (`overdraw`), which then makes room from
     * the segments as any take does.
     */
    const control = openCharge(account, controlKind);
    /**
     * The list of the oldest bodies (`listOldest`): ids by age and the stamps
     * they had, as long as the records were when it was last made.
     */
    let oldestKeys = new Float64Array(0);
    let oldestTicks = new Int32Array(0);
    /**
     * What one unit of the arena holds lists for, in a segment that reaches its pages (2 MiB of
     * 64 KiB pages): what lists past those that share a page (`sharesPage`) cover at the least.
     */
    let pageCover = segmentBytes;
    if (reaching)
    {
        while (pageCover > holdUnit && buddyBytes(pageCover) > holdUnit)
        {
            pageCover /= 2;
        }
    }
    /**
     * Whether the room lists of `cover` bytes lie with others' in one page: in a memory that is
     * full a segment holds a page or two, and a page of lists each doubled what the cache took.
     *
     * @param {number} cover
     */
    const sharesPage = cover=>reaching && buddyBytes(cover) * 4 <= holdUnit;
    /**
     * What a shared segment's room lists cover from its take: the whole of it, or where it reaches
     * the arena's pages, one of them. They grow as bodies fill them (`widen`).
     */
    const firstCover = reaching ? sharesPage(holdUnit) ? holdUnit : pageCover : segmentBytes;
    /** What lists cover that cover `cover` no more. @param {number} cover */
    const wider = cover=>(sharesPage(cover * 2) ? cover * 2 : Math.max(cover * 2, pageCover));
    /**
     * What the lists of a segment begun for `need` bytes cover from its take: them all, as longer
     * lists asked beside a run of pages made for it are refused, and the run given back for want
     * of a page or two.
     *
     * @param {number} need
     */
    const coverFor = need=>{
        let cover = firstCover;
        while (cover < need && cover < segmentBytes)
        {
            cover = wider(cover);
        }
        return cover;
    };
    /**
     * The pages room lists share, each with the room in it, its own lists first there.
     *
     * @type {{ at: number, room: import('./buddy.js').Buddy }[]}
     */
    const listPages = [];
    /** The pages of their own that room lists covering `cover` hold. @param {number} cover */
    const listsOf = cover=>(sharesPage(cover) ? 0 : heldOf(buddyBytes(cover)));
    /** What lists covering `cover` would take of the memory now. @param {number} cover */
    const listsNeed = cover=>(!sharesPage(cover) ? heldOf(buddyBytes(cover))
        : listPages.some(({ room })=>room.largest() >= buddyBytes(cover)) ? 0 : holdUnit);
    /**
     * Where room lists covering `cover` may be made, not within `[from, end)`: -1 where the memory
     * has no room.
     *
     * @param {number} cover @param {boolean} [stays]  held memory's @param {number} [from]
     * @param {number} [end]
     */
    const takeLists = (cover, stays = false, from = 0, end = 0)=>{
        const bytes = buddyBytes(cover);
        const shares = sharesPage(cover);
        for (let i = shares ? 0 : listPages.length; i < listPages.length; i++)
        {
            const { at, room } = listPages[i];
            const offset = at < end && at + holdUnit > from ? -1 : room.place(bytes);
            if (offset >= 0)
            {
                return at + offset;
            }
        }
        /** @type {number[]} */
        const inside = [];
        let at = takeSegment(shares ? holdUnit : bytes, RANGE_UNIT, undefined, stays);
        for (; at >= 0 && at < end && at + heldOf(bytes) > from;
            at = takeSegment(shares ? holdUnit : bytes, RANGE_UNIT, undefined, stays))
        {
            inside.push(at);
        }
        for (const range of inside)
        {
            arena.give(range, shares ? holdUnit : bytes);
            sayTaken(-heldOf(bytes));
        }
        if (at < 0)
        {
            return -1;
        }
        controlTaken += heldOf(bytes);
        if (!shares)
        {
            return at;
        }
        openListPage(at);
        return at + listPages[listPages.length - 1].room.place(bytes);
    };
    /** The page at `at` for lists to share from now on. @param {number} at */
    const openListPage = at=>{
        const room = openLists(at, holdUnit, true);
        room.place(buddyBytes(holdUnit));
        listPages.push({ at, room });
    };
    /** The room lists at `at`, which cover `cover`, let go of. @param {number} at @param {number} cover */
    const giveLists = (at, cover)=>{
        if (!sharesPage(cover))
        {
            giveRange(at, buddyBytes(cover));
            return;
        }
        const i = listPages.findIndex(one=>at >= one.at && at < one.at + holdUnit);
        const page = listPages[i];
        page.room.give(at - page.at, buddyBytes(cover));
        if (page.room.used() === grainsOf(buddyBytes(holdUnit)))
        {
            listPages.splice(i, 1);
            giveRange(page.at, holdUnit);
        }
    };
    /** What the room lists of the segments of `list` hold of the memory. @param {number[]} list */
    const listsHeld = list=>{
        let bytes = 0;
        let small = 0;
        for (let i = 0; i < list.length; i++)
        {
            const { cover } = segmentAt(list[i]);
            bytes += listsOf(cover);
            small += sharesPage(cover) ? grainsOf(buddyBytes(cover)) : 0;
        }
        return bytes + heldOf(small);
    };
    /**
     * The segments of their own held now: as many as the budget holds, not
     * as many as were ever made.
     *
     * @type {Set<number>}
     */
    const ownHeld = new Set();
    const controlBytes = ()=>controlTaken
        + readAhead.bytes.byteLength + sumBytes + carried.view.byteLength
        + oldestKeys.byteLength + oldestTicks.byteLength + (hotCount?.bytes() ?? 0)
        + bodies.bytes() + neededIds.byteLength + aloneRoom.byteLength;
    /**
     * The control kind made to hold the keeper's own memory: run where that
     * memory changes (the index, the names, the room lists, the disk's piece,
     * the list of the oldest), so that looking at the figures changes nothing.
     */
    const settleControl = ()=>{
        const controlNow = controlBytes();
        const held = control.held();
        if (controlNow > held)
        {
            control.overdraw(controlNow - held);
        }
        else if (controlNow < held)
        {
            control.give(held - controlNow);
        }
    };
    /** @param {number} at @param {number} cover @param {boolean} fresh */
    const openLists = (at, cover, fresh)=>{
        memoryBytes = viewReaching(memoryBytes, arena.memory, at + buddyBytes(cover));
        return createBuddy(cover, { memory: arena.memory, at, fresh });
    };
    /** The room of shared segment `at`. @param {number} at */
    const buddyOf = at=>{
        const one = segmentAt(at);
        // Growing an unshared wasm memory detaches every view of its old buffer.
        if (one.buddy?.lost())
        {
            viewsTo(arena.memory, one.lists + buddyBytes(one.cover));
        }
        return /** @type {import('./buddy.js').Buddy} */ (one.buddy);
    };

    /**
     * A segment over the `size` bytes of the memory at `base`: its number,
     * never given twice. Its room list (`buddy`), none for a body's own.
     *
     * @param {number} base @param {number} size
     * @param {number} [lists]  the room lists' range, absent for an own segment
     * @param {number} [cover]  what they cover
     */
    const addSegment = (base, size, lists = -1, cover = firstCover)=>{
        const buddy = lists < 0 ? null : openLists(lists, cover, true);
        const at = segments.length;
        segments.push({ base, size, lists, cover, buddy, emptySince: tick(),
            length: 0, reach: 0, away: 0, recallAt: -1, recallOn: -1, stoppedAt: -1,
            weighed: false,
            owner: -1 });
        buddy === null && ownHeld.add(at);
        counts.segmentsMade++;
        settleControl();
        return at;
    };

    /**
     * The bytes of the memory, `length` of them from `offset`: a body where
     * it lies. The view of the whole memory is made again where it grew (a
     * memory of one thread's detaches it).
     *
     * @param {number} offset @param {number} length
     */
    const memoryAt = (offset, length)=>{
        memoryBytes = viewReaching(memoryBytes, arena.memory, offset + length);
        return memoryBytes.subarray(offset, offset + length);
    };
    /** Where record `id`'s body lies in the memory. @param {number} id */
    const bodyAt = id=>wordPlace(get(id, R_OFFSET));
    /** Where record `id`'s body lies in its segment, as its room list counts. @param {number} id */
    const offsetIn = id=>bodyAt(id) - (segments[get(id, R_SEGMENT)]?.base ?? 0);

    /**
     * Whether a needed body is given room past the budget (`roomPast`): the memory has the pages,
     * and only what the account counts stands in the way.
     */
    let pastBudget = false;
    /** Whether the budget has `bytes` more for the segments. @param {number} bytes */
    const mayTake = bytes=>pastBudget || account.fits(bytes, kind);
    /**
     * Memory of `bytes` more is held from now on, or none where the account
     * has no room: as a budget spent, room is found by cooling, counted.
     *
     * @param {number} bytes
     */
    const take = bytes=>{
        if (pastBudget)
        {
            account.overdraw(bytes, kind);
        }
        else if (!account.take(bytes, kind))
        {
            return false;
        }
        heldBytes += bytes;
        counts.segmentBytesPeak = Math.max(counts.segmentBytesPeak, heldBytes);
        return true;
    };
    /**
     * The pages a take of `bytes` the arena gave a segment added to what the keeper says it may
     * give (taken off, `bytes` negative, where given back): advisory, as a sweep's is,
     * weighed again where it is asked.
     *
     * @param {number} bytes
     */
    const sayTaken = bytes=>{
        if (arena.spare !== undefined && (arena.holds ?? 0) > 0 && !closed)
        {
            // Never below none: said none while it still held what could not go.
            spareSaid = Math.max(0, spareSaid + Math.sign(bytes) * Math.ceil(Math.abs(bytes)
                / /** @type {number} */ (arena.holds)));
            arena.spare(spareSaid);
        }
    };

    /**
     * A range of `size` bytes of the memory for a segment: its offset, or -1
     * where the memory has none (counted). `room`: what it may grow to in place
     * (`Arena.take`); `stays`: held memory's, which nothing moves.
     *
     * @param {number} size @param {number} [align] @param {number} [room] @param {boolean} [stays]
     */
    const takeSegment = (size, align = segmentAlign, room = size, stays = false)=>{
        const base = arena.take(size, align, room, stays);
        if (base < 0)
        {
            counts.segmentFailures++;
            memoryRefused(size);
        }
        else
        {
            sayTaken(size);
        }
        grownViews();
        return base;
    };

    /** The bytes segment `at` holds, of the memory and the budget. @param {number} at */
    const heldIn = at=>{
        const one = segmentAt(at);
        return one.reach - one.away * holdUnit;
    };
    /**
     * The pages of shared segment `at` from `from` to its reach given back to the memory,
     * those given before passed over: a page another took since is not given for it.
     *
     * @param {number} at @param {number} from  a multiple of the arena's unit
     */
    const givePast = (at, from)=>{
        const one = segmentAt(at);
        if (one.away === 0)
        {
            arena.give(one.base + from, one.reach - from);
            return;
        }
        const buddy = buddyOf(at);
        for (let page = from; page < one.reach; page += holdUnit)
        {
            if (!buddy.away(page))
            {
                arena.give(one.base + page, holdUnit);
            }
        }
    };

    /**
     * Segment `at` let go of: no body is in it, its range the memory's again.
     *
     * @param {number} at
     */
    const letGoSegment = at=>{
        const one = segmentAt(at);
        const bytes = heldIn(at);
        // Before its lists go, which say the pages given already.
        if (reaching && one.buddy !== null && one.reach > 0)
        {
            givePast(at, 0);
        }
        if (one.lists >= 0)
        {
            giveLists(one.lists, one.cover);
        }
        ownHeld.delete(at);
        segments[at] = null;
        // A shared segment that reached its pages holds no more than its reach (above).
        if (!reaching || one.buddy === null)
        {
            arena.give(one.base, one.size);
        }
        heldBytes -= bytes;
        account.give(bytes, kind);
        counts.segmentsLetGo++;
        counts.letGoBytes += bytes;
        settleControl();
    };

    /**
     * A shared segment more in `list`: a range of `segmentBytes` taken when
     * a body finds no room in the others, none of it the budget's until a
     * body is placed in it. Its number, or -1 where the memory has no room.
     *
     * @param {number[]} list  `liveSegments` or `heldSegments`
     * @param {number} first  what its first body takes of the budget (`freshNeed`): all
     *     a segment that reaches the arena's pages holds at first
     */
    const newShared = (list, first)=>{
        // An arena that holds a range from its take (`Arena.holds`) and cannot
        // extend it: the budget counts the segment whole then, as an own segment's
        // pages are. One that can holds what its first body reaches: the rest come
        // as reached.
        const whole = holds > 0 ? (reaching ? first : heldOf(segmentBytes)) : 0;
        if (whole > 0 && !take(whole))
        {
            return -1;
        }
        // Its first body past a page of the arena's: one range, its lists then its pages,
        // so a run the spaces make for its refusal is taken whole (a run kept is taken by
        // no other take). Else the lists first, so they leave the pages after the body
        // free for growth: two pages apart, which the spaces' demand gives as any.
        const stays = list === heldSegments;
        const cover = coverFor(whole);
        const together = reaching && whole > holdUnit;
        // None where a page of others' lists has room for them.
        const listsRoom = together ? listsNeed(cover) : 0;
        const range = together
            ? takeSegment(listsRoom + whole, segmentAlign, listsRoom + segmentBytes, stays) : -1;
        if (range >= 0 && listsRoom > 0)
        {
            controlTaken += listsRoom;
            sharesPage(cover) && openListPage(range);
        }
        const lists = together && (range < 0 || !sharesPage(cover)) ? range
            : takeLists(cover, stays);
        const base = lists < 0 ? -1 : together ? range + listsRoom
            : reaching ? takeSegment(whole, segmentAlign, segmentBytes, stays)
                : takeSegment(segmentBytes);
        if (base < 0)
        {
            if (!together && lists >= 0)
            {
                giveLists(lists, cover);
                sayTaken(-listsNeed(cover));
            }
            // Both ranges, whichever was refused: with room for that one alone the next
            // take would be refused the other.
            if (!together && reaching && whole > 0)
            {
                refusedBytes = -(listsNeed(cover) + heldOf(whole));
            }
            heldBytes -= whole;
            account.give(whole, kind);
            return -1;
        }
        const at = addSegment(base, segmentBytes, lists, cover);
        segmentAt(at).reach = whole;
        const zeroTo = zeroAsked && arena.takesZero === true ? whole : 0;
        for (let page = 0; page < zeroTo; page += holdUnit)
        {
            zeroAt.push(base + page);
        }
        list.push(at);
        return at;
    };

    /** Whether the reserve under way asked for zero, and where the pages lie it took that are. */
    let zeroAsked = false;
    /** @type {number[]} */
    const zeroAt = [];
    /**
     * Segment `at` holding `wanted` bytes from now on, where the budget has
     * room: false where it has none, or where a segment that reaches the
     * arena's pages finds the next ones taken. A page of a shared segment is
     * the budget's only once written: it counts the segment to the page past
     * its last block, which comes back down only where room is wanted
     * (`giveFree`). An own segment is its
     * body's pages from the start.
     *
     * The body it grows for lies from `start`, at a power of two: the pages between its reach
     * and there hold nothing, so they stay the memory's, given back before they were taken
     * (`away`), till a body wants them (`recall`).
     *
     * @param {number} at @param {number} wanted @param {number} [start]
     */
    const grow = (at, wanted, start = 0)=>{
        const one = segmentAt(at);
        // A segment that reaches the arena's pages grows by whole ones of them.
        const bytes = reaching ? Math.min(heldOf(wanted), one.size) : wanted;
        // Counted that far already (a segment whole from its take).
        if (bytes <= one.reach)
        {
            return true;
        }
        const from = reaching ? Math.max(one.reach, Math.floor(start / holdUnit) * holdUnit)
            : one.reach;
        if (!take(bytes - from))
        {
            return false;
        }
        // Its pages past its reach taken in place, where no one else took them
        // meanwhile: else it grows no more, and a body goes to another segment.
        let extended = !reaching;
        try
        {
            extended ||= arena.extend?.(one.base, from, bytes, true,
                zeroAsked ? zeroAt : undefined) === true;
        }
        finally
        {
            if (!extended)
            {
                heldBytes -= bytes - from;
                account.give(bytes - from, kind);
                counts.segmentFailures++;
                memoryRefused(bytes - from);
            }
        }
        if (!extended)
        {
            one.stoppedAt = from;
            while (one.stoppedAt < bytes && arena.taken?.(one.base + one.stoppedAt) !== true)
            {
                one.stoppedAt += holdUnit;
            }
            return false;
        }
        if (reaching)
        {
            sayTaken(bytes - from);
        }
        for (let page = one.reach; page < from; page += holdUnit)
        {
            buddyOf(at).withdrawAt(page, holdUnit);
            one.away++;
        }
        one.reach = bytes;
        one.weighed = false;
        return true;
    };
    /**
     * The `length` bytes of memory held at place `found` zero for its holder: a page the reserve
     * now under way took that nobody ever had (`zeroAt`) is left untouched, as a page written costs
     * its process one, and the rest is cleared.
     *
     * @param {number} found @param {number} length
     */
    const clearHeld = (found, length)=>{
        const one = segmentAt(segmentOf(found));
        // One of its own is taken for it now, all zero: memory held never takes over the segment
        // its name had (`reuse` is a body's alone), so none comes here written.
        if (one.buddy === null && arena.takesZero === true)
        {
            return;
        }
        const from = one.base + offsetOf(found);
        const unit = holdUnit || length;
        memoryBytes = viewReaching(memoryBytes, arena.memory, from + length);
        for (let page = Math.floor(from / unit) * unit; page < from + length; page += unit)
        {
            const at = Math.max(from, page);
            const end = Math.min(from + length, page + unit);
            zeroAt.includes(page) || zero(memoryBytes, at, end - at);
        }
    };

    /**
     * Shared segments no body is in that hold memory let go of, those empty
     * `idleMs` at least: the sweep's after a while, kept meanwhile for the
     * bodies of a burst to come; one wanting the budget takes them at once.
     * True where one went.
     *
     * @param {number} idleMs
     */
    const letGoEmpty = idleMs=>{
        // Both kinds, with no array made for them, and the clock read only
        // for one that is empty: a reserve of a full cache comes here.
        const went = letGoEmptyOf(liveSegments, idleMs);
        return letGoEmptyOf(heldSegments, idleMs) || went;
    };
    /** @param {number[]} list @param {number} idleMs */
    const letGoEmptyOf = (list, idleMs)=>{
        let kept = 0;
        for (let i = 0; i < list.length; i++)
        {
            const s = list[i];
            if (buddyOf(s).empty()
                && (idleMs === 0 || age(tick(), segmentAt(s).emptySince) >= idleMs))
            {
                letGoSegment(s);
                continue;
            }
            // A full cache comes here at each put, with none empty: nothing is written then.
            if (kept < i)
            {
                list[kept] = s;
            }
            kept++;
        }
        if (kept === list.length)
        {
            return false;
        }
        list.length = kept;
        return true;
    };

    /*
     * Where a block lies, as one number: its segment and the byte it starts
     * at there (`segment * segmentBytes + offset`), exact in a double for
     * any segment number a run reaches. A reserve finds room on every call,
     * and a number is no object made for it.
     */
    /** @param {number} place */
    const segmentOf = place=>Math.floor(place / segmentBytes);
    /** @param {number} place */
    const offsetOf = place=>place % segmentBytes;

    /**
     * Shared segment `at`'s room lists covering twice as much of it, moved to a range
     * of that size: false where the memory has none. Only the keeper reads them.
     *
     * @param {number} at
     */
    const widen = at=>{
        const one = segmentAt(at);
        const cover = wider(one.cover);
        const lists = takeLists(cover);
        if (lists < 0)
        {
            return false;
        }
        const buddy = buddyOf(at);
        memoryBytes = viewReaching(memoryBytes, arena.memory, lists + buddyBytes(cover));
        one.buddy = buddy.grown(cover, { memory: arena.memory, at: lists });
        giveLists(one.lists, one.cover);
        one.lists = lists;
        one.cover = cover;
        settleControl();
        return true;
    };

    /**
     * Room for `length` bytes in shared segment `at`, past its reach too: its offset,
     * or -1. Lists with no block for it are grown (`widen`) while they cover less than the
     * segment: a segment is made for want of room, not of a list. Not where it would be for
     * nothing: the budget holds no such body more, or the page past the segment's reach is
     * another's. That page is taken first, as a block past the lists needs it, but in a
     * segment with no body, whose first lies at its start.
     *
     * @param {number} at @param {number} length
     */
    const placeCovered = (at, length)=>{
        const one = segmentAt(at);
        let offset = buddyOf(at).place(length);
        while (offset < 0 && one.cover < segmentBytes && mayTake(pageOf(length)))
        {
            const { reach } = one;
            // Lists that cover less than a page of them does grow for next to nothing, and a page
            // of the segment taken for each would fill the gap before a body of many pages.
            if (one.cover >= pageCover && buddyOf(at).end() !== 0
                && !grow(at, Math.min(reach + holdUnit, segmentBytes)))
            {
                break;
            }
            // Refused longer lists, it gives the page back: past its lists nothing says what
            // lies there, and every walk of its pages goes to its reach.
            if (!widen(at))
            {
                cutTo(at, reach);
                break;
            }
            offset = buddyOf(at).place(length);
        }
        return offset;
    };

    /**
     * Whether shared segment `at` can grow to hold `length` bytes no block within its reach has
     * room for: the lowest block past those lies in the segment, takes pages the budget has, and
     * none of them is the one that stopped it last, another's still. Asked before its lists are
     * tried, as a full cache asks every segment at each put.
     *
     * @param {number} at @param {number} length
     */
    const mayGrow = (at, length)=>{
        const one = segmentAt(at);
        const block = blockOf(length);
        let start = Math.max(0, (Math.floor((one.reach - length) / block) + 1) * block);
        // The block its reach lies in, or the one after where a body lies there.
        start += start < one.cover && block <= one.cover && !buddyOf(at).bare(start, block)
            ? block : 0;
        if (start + length > segmentBytes || (one.stoppedAt >= one.reach
            && start + length > one.stoppedAt
            && Math.floor(start / holdUnit) * holdUnit <= one.stoppedAt
            && arena.taken?.(one.base + one.stoppedAt) === true))
        {
            return false;
        }
        const from = Math.max(one.reach, Math.floor(start / holdUnit) * holdUnit);
        if (!reaching || mayTake(heldOf(start + length) - from))
        {
            return true;
        }
        lacksBudget = true;
        return false;
    };

    /**
     * The bytes the memory last had no range of for a new segment, and the tick of that: such a
     * refusal is a walk over all its pages, and a cache at its budget had one at each body put.
     * Believed within its tick while bodies may leave (`room`), never for a refusal of `room`.
     */
    let noneOver = Infinity;
    let noneAt = -1;
    /**
     * Whether, since `room` began, a segment could have grown, or been made, with more of the
     * budget: where none could, pages no body lies in are given back for nothing, and taken
     * again for the next body.
     */
    let lacksBudget = false;
    /** Whether room below a program's homes was made for the held memory being placed. */
    let lowMade = false;
    /** Whether `placeIn` may believe it now, and whether it did. */
    let believes = false;
    let believed = false;
    /** The bytes of the memory being cleared (`clearPlace`): no body is placed in a segment there. */
    let avoidFrom = 0;
    let avoidEnd = 0;
    /**
     * Whether segment `at` reaches into them, or would with its first `bytes` held. Not by what it
     * may grow to: each body below a program's homes had a segment of its own for that.
     *
     * @param {number} at @param {number} [bytes]
     */
    const avoided = (at, bytes = segmentAt(at).reach)=>avoidEnd > 0
        && segmentAt(at).base < avoidEnd && segmentAt(at).base + bytes > avoidFrom;
    /**
     * Room for `length` bytes in a segment of `list`: where it is (a place,
     * `segmentOf`, `offsetOf`), or -1. Within the memory the segments hold
     * first, so that none grows while another has room; then in one grown
     * to the page past the block, where the budget has room; then in a new
     * one.
     *
     * @param {number[]} list @param {number} length
     */
    const placeIn = (list, length)=>{
        for (let i = 0; i < list.length; i++)
        {
            const at = list[i];
            if (avoided(at))
            {
                continue;
            }
            const offset = buddyOf(at).place(length, segmentAt(at).reach);
            if (offset >= 0)
            {
                return at * segmentBytes + offset;
            }
        }
        // A segment grows by a page at least: past the budget, none can.
        if (!mayTake(UNIT))
        {
            lacksBudget = true;
            return -1;
        }
        // Pages given back while they were free, before a segment grows for the body. The clock is
        // read once, and only where there are any.
        let nowTick = -1;
        for (let i = 0; i < list.length; i++)
        {
            if (segmentAt(list[i]).away > 0 && !avoided(list[i])
                && recallFor(list[i], length, nowTick < 0 ? nowTick = tick() : nowTick))
            {
                const offset = buddyOf(list[i]).place(length, segmentAt(list[i]).reach);
                if (offset >= 0)
                {
                    return list[i] * segmentBytes + offset;
                }
            }
        }
        // Not where a run was just made for a segment of its (`lowRoomFor`): one beside it that
        // tries to grow takes a page of that and stops at the next.
        const making = lowMade && list === heldSegments;
        for (let i = making ? list.length : 0; i < list.length; i++)
        {
            const at = list[i];
            const offset = !avoided(at) && mayGrow(at, length) ? placeCovered(at, length) : -1;
            if (offset < 0)
            {
                continue;
            }
            const reach = Math.max(segmentAt(at).reach, pageOf(offset + grainsOf(length)));
            if (avoided(at, heldOf(reach)) || !grow(at, reach, offset))
            {
                buddyOf(at).give(offset, length);
                continue;
            }
            return at * segmentBytes + offset;
        }
        // One segment more, only where the budget holds what the body takes in
        // it: taken for a body refused, it would hold none.
        const need = freshNeed(length);
        if (believes && need >= noneOver && noneAt === tick())
        {
            believed = true;
            return -1;
        }
        if (!mayTake(need))
        {
            lacksBudget = true;
            return -1;
        }
        // Kept off a program's homes, with no pages beside them: a segment that lies there already
        // is filled before one more is begun, which would cut up what is free.
        // What never moves too, off all the homes there are: each body had a page of its own there.
        if (avoidEnd > 0 && avoidEnd >= (arena.homesEnd?.() ?? Infinity)
            && arena.beside?.(need + listsNeed(coverFor(need)), list === heldSegments) === false)
        {
            return -1;
        }
        const made = newShared(list, need);
        if (made < 0)
        {
            noneOver = need;
            noneAt = tick();
            return -1;
        }
        const offset = placeCovered(made, length);
        if (offset >= 0 && grow(made, pageOf(offset + grainsOf(length))))
        {
            return made * segmentBytes + offset;
        }
        if (offset >= 0)
        {
            buddyOf(made).give(offset, length);
        }
        list.pop();
        letGoSegment(made);
        // Another's from now on, maybe: taken again, its pages are not known to be zero.
        zeroAt.length = 0;
        return -1;
    };

    /**
     * A segment of its own for a body of `length` bytes, its pages, where
     * the budget and the memory have room, empty shared segments let go of
     * for it: where it is (a place), or -1.
     *
     * @param {number} length @param {boolean} [stays]  held memory's
     */
    const placeOwn = (length, stays = false)=>{
        const bytes = pageOf(length);
        const need = ownNeed(length);
        if (!mayTake(need))
        {
            letGoEmpty(0);
        }
        if (!take(need))
        {
            return -1;
        }
        const base = takeSegment(bytes, segmentAlign, bytes, stays);
        if (base < 0)
        {
            heldBytes -= need;
            account.give(need, kind);
            return -1;
        }
        const at = addSegment(base, bytes);
        segmentAt(at).reach = need;
        segmentAt(at).length = length;
        return at * segmentBytes;
    };

    /**
     * Room for `length` bytes as it is now, empty segments let go of where
     * the budget has none for it: where it is (a place), or -1.
     *
     * @param {number} length @param {number} flags  the body's (`F_HELD`)
     */
    const placeNow = (length, flags)=>{
        if (ownsSegment(length))
        {
            return placeOwn(length, (flags & F_HELD) !== 0);
        }
        const list = (flags & F_HELD) !== 0 ? heldSegments : liveSegments;
        // Beside the homes a program is on, or it would move from there as soon; what never moves
        // beside all there are, as a program comes to those later.
        const on = avoidEnd === 0 ? arena.homesEnd?.() ?? 0 : 0;
        const program = on > 0 && list === heldSegments ? arena.homesTop?.() ?? on : on;
        if (program > 0)
        {
            avoidFrom = arena.homesFrom ?? 0;
            avoidEnd = program;
            const beside = placeIn(list, length);
            avoidEnd = 0;
            if (beside >= 0)
            {
                return beside;
            }
        }
        const found = placeIn(list, length);
        if (found >= 0)
        {
            return found;
        }
        return letGoEmpty(0) ? placeIn(list, length) : -1;
    };

    /**
     * The hot bodies no one read, oldest first, as they were when listed, by
     * key: the age's complement above, the id below (ids under 2^20, ages at
     * most 2^31: exact in a double, and sorted as numbers). Each body's stamp
     * then is beside it. Room is taken from the front, across reserves, and
     * the list is made again only once used up: a full cache pays one walk
     * over the records for many reserves, not one each. A body read since it
     * was listed (its stamp moved) is not old any more and is passed over; one
     * made hot since is newer than every one listed and waits for the next
     * list.
     */
    let oldestCount = 0;
    let oldestNext = 0;
    /**
     * What the lists of a tick showed gives no room, so that a reserve asking
     * the same in the same tick is refused for the price of one look, not a
     * walk over every record. A body may leave again without the keeper being
     * told (a reader commits it or lets go of it in the shared words), so
     * nothing is remembered past the tick it was learnt in.
     * `fruitlessAt`: the tick a fresh list held no candidate at all - no body
     * hot and unread - which no request of any size or record
     * spared can be placed by; a list made while a reserve held its own name's
     * body proves that only for its own request. `fruitless`: the requests of `fruitlessTick` a
     * list with candidates gave no room for, by block and
     * record spared: the refusal of a large block says nothing of a small one.
     */
    let fruitlessAt = -1;
    let fruitlessTick = -1;
    /**
     * Whether the last `room` refused by what the tick's lists showed (`fruitless`),
     * with no look of its own: a body left unread since may make the room at the
     * next tick's look, which a busy refusal says (`busyHolds` -1).
     */
    let roomRemembered = false;
    /** @type {Set<string>} */
    const fruitless = new Set();

    /**
     * What making room takes of the keeper's own memory, made and charged
     * before room is weighed, so the weighing holds what it costs: room in
     * the list of the oldest for every record, grown by doubling, what is
     * listed kept (a record made since is newer than every one listed).
     * Nothing where it is there.
     */
    const prepareRoom = ()=>{
        const count = header[H_COUNT];
        if (oldestKeys.length < count)
        {
            const length = Math.max(count, oldestKeys.length * 2);
            const keys = new Float64Array(length);
            const ticks = new Int32Array(length);
            keys.set(oldestKeys.subarray(0, oldestCount));
            ticks.set(oldestTicks.subarray(0, oldestCount));
            oldestKeys = keys;
            oldestTicks = ticks;
            settleControl();
        }
    };

    const listOldest = ()=>{
        roomCosts();
        prepareRoom();
        const count = header[H_COUNT];
        const at = tick();
        let listed = 0;
        for (let id = 0; id < count; id++)
        {
            const word = stateWordOf(id);
            if (stateOf(word) === HOT && readersOf(word) === 0)
            {
                oldestKeys[listed++] = (2 ** 31 - age(at, get(id, R_TICK))) * MAX_RECORDS + id;
            }
        }
        oldestKeys.subarray(0, listed).sort();
        for (let i = 0; i < listed; i++)
        {
            oldestTicks[i] = get(oldestKeys[i] % MAX_RECORDS, R_TICK);
        }
        oldestCount = listed;
        oldestNext = 0;
        counts.oldestListed++;
    };

    /**
     * The next listed body that may go for room, -1 once the list is used up.
     *
     * @param {number} spare  never this record
     */
    const nextOldest = spare=>{
        while (oldestNext < oldestCount)
        {
            const i = oldestNext++;
            const id = oldestKeys[i] % MAX_RECORDS;
            const word = stateWordOf(id);
            if (stateOf(word) === HOT && readersOf(word) === 0 && get(id, R_TICK) === oldestTicks[i]
                && id !== spare)
            {
                return id;
            }
        }
        return -1;
    };

    /**
     * Whether the body in a block can leave it now: a reservation let go of,
     * a record retired that no one is in, or a hot body no one reads that can
     * go cold or away (an only copy only where it is on the disk, asked away,
     * or the disk can take it).
     *
     * @param {number} id @param {number} spare  never this record
     */
    const canLeave = (id, spare)=>{
        const word = stateWordOf(id);
        const state = stateOf(word);
        if (state === GONE || (state === RETIRED && readersOf(word) === 0))
        {
            return true;
        }
        if (state !== HOT || readersOf(word) !== 0 || id === spare)
        {
            return false;
        }
        const flags = get(id, R_FLAGS);
        return !mustStay(id, flags) || (flags & (F_ON_DISK | F_DROP)) !== 0
            || (disk !== null && (flags & F_NO_DISK) === 0);
    };

    /**
     * Whether body `id` stays until it is dropped, read or not: an only copy with no disk
     * to go to, or memory held.
     *
     * @param {number} id
     */
    const stuck = id=>{
        const flags = get(id, R_FLAGS);
        const state = stateOf(stateWordOf(id));
        return (state === WRITING && (flags & F_HELD) !== 0)
            || (state === HOT && mustStay(id, flags)
                && (flags & (F_ON_DISK | F_DROP)) === 0
                && (disk === null || (flags & F_NO_DISK) !== 0));
    };

    /**
     * Whether each of the first `count` of `ids` is `stuck`.
     *
     * @param {number[]} ids @param {number} count
     */
    const allStuck = (ids, count)=>{
        let i = 0;
        while (i < count && stuck(ids[i]))
        {
            i++;
        }
        return i === count;
    };

    /**
     * Takes every body out of a block (`canLeave` said each may go), or none:
     * a block that cannot be made whole moves nothing. A reader may enter a
     * hot body between `canLeave` and here, and an only copy's write to the
     * disk may fail; so first every hot body is held (HOT to MOVING, which no
     * reader enters), then the copies the disk must have are written, and
     * only once all of that held does any body leave. On a failure each body
     * held is hot again as it was; a copy written meanwhile stays the
     * body's, on the disk, for the next time it goes cold. Gone and retired
     * bodies no one reads can change only here, and go last.
     *
     * @param {number[]} ids @param {number} count  the first `count` of them
     */
    const vacate = (ids, count)=>{
        // Kept between calls, as a full cache vacates at every reserve; a
        // vacate is never made inside another.
        const taken = vacating;
        let held = 0;
        for (let i = 0; i < count; i++)
        {
            const id = ids[i];
            if (stateOf(stateWordOf(id)) !== HOT)
            {
                continue;
            }
            if (Atomics.compareExchange(words, recordAt(id) + R_STATE, stateWord(HOT),
                stateWord(MOVING)) !== stateWord(HOT))
            {
                return heldAgain(taken, held);
            }
            taken[held++] = id;
        }
        for (let i = 0; i < held; i++)
        {
            const flags = get(taken[i], R_FLAGS);
            if ((flags & F_DROP) === 0 && (flags & F_ON_DISK) === 0 && !writeOut(taken[i], false)
                && (mustStay(taken[i], flags) || awaitsPack(taken[i])))
            {
                return heldAgain(taken, held);
            }
        }
        // The packs the only copies lie in flushed, each once; one that fails
        // forgets the copies it may have lost.
        for (let i = 0; i < held; i++)
        {
            const flags = get(taken[i], R_FLAGS);
            if ((flags & F_DROP) === 0 && mustStay(taken[i], flags) && ((flags & F_ON_DISK) === 0
                || (isKept(flags) && !flushPack(get(taken[i], R_PACK)))))
            {
                return heldAgain(taken, held);
            }
        }
        for (let i = 0; i < held; i++)
        {
            const id = taken[i];
            const flags = get(id, R_FLAGS);
            giveBack(id);
            if ((flags & F_DROP) !== 0)
            {
                forgetDisk(id, true, 'dropped');
                set(id, R_FLAGS, 0);
                store(id, GONE);
                wentFor('asked');
            }
            else if ((flags & F_ON_DISK) !== 0)
            {
                store(id, COLD);
                counts.cooled++;
            }
            else
            {
                wentFor(whyNotOut(id));
                store(id, GONE);
            }
        }
        for (let i = 0; i < count; i++)
        {
            const id = ids[i];
            const state = stateOf(stateWordOf(id));
            if (state === GONE && get(id, R_SEGMENT) >= 0)
            {
                giveBack(id);
            }
            else if (state === RETIRED)
            {
                takeRetired(id);
            }
        }
        return true;
    };

    /** The bodies `vacate` holds (MOVING) while it takes a block's out. @type {number[]} */
    const vacating = [];
    /**
     * Bodies a `vacate` held, hot again as they were: false, the vacate given up.
     *
     * @param {number[]} taken @param {number} held  the first `held` of them
     */
    const heldAgain = (taken, held)=>{
        for (let i = 0; i < held; i++)
        {
            store(taken[i], HOT);
        }
        return false;
    };

    /**
     * Whether every record of `ids` can leave for the record `spare`'s room
     * (`canLeave`): a loop, not a callback, so that `room` makes no context
     * of its own at each reserve for a closure it seldom runs.
     *
     * @param {number[]} ids @param {number} count  the first `count` of them @param {number} spare
     */
    const allCanLeave = (ids, count, spare)=>{
        for (let i = 0; i < count; i++)
        {
            if (!canLeave(ids[i], spare))
            {
                return false;
            }
        }
        return true;
    };

    /**
     * Shared segment `at` held to `kept` bytes and no further, no body past them. The
     * budget given back.
     *
     * @param {number} at @param {number} kept  a multiple of the arena's unit
     */
    const cutTo = (at, kept)=>{
        const one = segmentAt(at);
        if (one.reach <= kept)
        {
            return 0;
        }
        givePast(at, kept);
        const was = heldIn(at);
        // Past its reach nothing is held, given back early or not: room again to grow into.
        for (let page = kept; one.away > 0 && page < one.reach; page += holdUnit)
        {
            if (buddyOf(at).away(page))
            {
                buddyOf(at).restore(page);
                one.away--;
            }
        }
        one.reach = kept;
        const fewer = was - heldIn(at);
        heldBytes -= fewer;
        account.give(fewer, kind);
        counts.letGoBytes += fewer;
        return fewer;
    };

    /**
     * The whole pages of the arena no body lies in given back - each shared segment's end
     * first, which it grows into again as it would have, then those between its bodies - until
     * `done(arg, 0)`: what room is made of before any body leaves for it (`coolFor`). Only
     * where the arena takes a page back alone (`reaching`). The budget it gave back.
     *
     * @param {Enough} done @param {number} arg
     */
    const giveFree = (done, arg)=>{
        if (!reaching)
        {
            return 0;
        }
        const was = heldBytes;
        giveEnds(liveSegments, done, arg) || giveEnds(heldSegments, done, arg)
            || giveMiddles(liveSegments, done, arg) || giveMiddles(heldSegments, done, arg);
        counts.freeGivenBytes += was - heldBytes;
        sayTaken(heldBytes - was);
        return was - heldBytes;
    };
    /**
     * The free ends of the segments of `list` given back (`giveFree`): whether it is done.
     * Asked only with a page there to give, as the asking weighs every segment.
     *
     * @param {number[]} list @param {Enough} done @param {number} arg
     */
    const giveEnds = (list, done, arg)=>{
        for (let i = 0; i < list.length; i++)
        {
            const one = segmentAt(list[i]);
            const buddy = buddyOf(list[i]);
            if (one.weighed && !buddy.freed(holdUnit))
            {
                continue;
            }
            // By its last page alone: no walk of a segment that ends in a body.
            while (one.reach > 0 && buddy.bare(one.reach - holdUnit, holdUnit))
            {
                if (done(arg, 0))
                {
                    return true;
                }
                cutTo(list[i], one.reach - holdUnit);
            }
        }
        return false;
    };
    /**
     * Page `page` of shared segment `one`, withdrawn from its room, given back alone.
     *
     * @param {NonNullable<typeof segments[0]>} one @param {number} page
     */
    const gaveInside = (one, page)=>{
        one.away++;
        arena.give(one.base + page, holdUnit);
        heldBytes -= holdUnit;
        account.give(holdUnit, kind);
        counts.letGoBytes += holdUnit;
    };
    /**
     * The free pages between the bodies of the segments of `list` given back, as `giveEnds`.
     *
     * @param {number[]} list @param {Enough} done @param {number} arg
     */
    const giveMiddles = (list, done, arg)=>{
        for (let i = 0; i < list.length; i++)
        {
            const one = segmentAt(list[i]);
            const buddy = buddyOf(list[i]);
            if (one.weighed && !buddy.freed(holdUnit))
            {
                continue;
            }
            while (buddy.freeSpans(holdUnit, one.reach) > 0)
            {
                if (done(arg, 0))
                {
                    return true;
                }
                gaveInside(one, buddy.withdraw(holdUnit, one.reach));
            }
            one.weighed = true;
            buddy.weighed();
        }
        return false;
    };

    /** Where the last page a body lies in ends in shared segment `at`. @param {number} at */
    const insideOf = at=>Math.min(segmentAt(at).reach, heldOf(buddyOf(at).end()));
    /** What shared segment `at` holds past `from`, its pages given back not. @param {number} at @param {number} from */
    const heldPast = (at, from)=>{
        const one = segmentAt(at);
        let bytes = one.reach - from;
        for (let page = from; one.away > 0 && page < one.reach; page += holdUnit)
        {
            bytes -= buddyOf(at).away(page) ? holdUnit : 0;
        }
        return bytes;
    };
    /** The whole pages of shared segment `at` no body lies in, in bytes. @param {number} at */
    const freeIn = at=>{
        const inside = insideOf(at);
        return buddyOf(at).freeSpans(holdUnit, inside) + heldPast(at, inside);
    };

    /**
     * The pages given back of shared segment `at` within `[from, from + bytes)` taken again,
     * the budget's and the memory's: whether all were. One another took since stays away,
     * those taken again before it room as any.
     *
     * @param {number} at @param {number} from @param {number} bytes
     */
    const recall = (at, from, bytes)=>{
        const one = segmentAt(at);
        for (let page = Math.floor(from / holdUnit) * holdUnit; one.away > 0
            && page < from + bytes && page < one.reach; page += holdUnit)
        {
            if (!buddyOf(at).away(page))
            {
                continue;
            }
            if (!take(holdUnit))
            {
                recallStopped = -1;
                return false;
            }
            // Taken in place, as they are: a body is written over whatever lay there.
            counts.recalled++;
            if (arena.extend?.(one.base, page, page + holdUnit, true,
                zeroAsked ? zeroAt : undefined) !== true)
            {
                counts.recallMet++;
                recallStopped = page;
                heldBytes -= holdUnit;
                account.give(holdUnit, kind);
                return false;
            }
            one.away--;
            buddyOf(at).restore(page);
            sayTaken(holdUnit);
        }
        return true;
    };
    /** The page `recall` stopped at last, another's by then; -1 where the budget had none. */
    let recallStopped = -1;
    /**
     * A block for `length` bytes made in shared segment `at` of pages it gave back, taken
     * again: whether one was. A segment whose pages others hold is looked at once a tick, not
     * at every body placed, or once the page that stopped it is free: one load.
     *
     * @param {number} at @param {number} length @param {number} nowTick
     */
    const recallFor = (at, length, nowTick)=>{
        const one = segmentAt(at);
        if (one.away === 0 || (one.recallAt === nowTick
            && (one.recallOn < 0 || arena.taken?.(one.base + one.recallOn) !== false)))
        {
            return false;
        }
        const block = blockOf(length);
        one.recallOn = -1;
        for (let from = buddyOf(at).formable(length, holdUnit, one.reach); from >= 0;
            from = buddyOf(at).formable(length, holdUnit, one.reach, from + block))
        {
            if (recall(at, from, block))
            {
                return true;
            }
            if (recallStopped < 0)
            {
                break;
            }
            one.recallOn = one.recallOn < 0 ? recallStopped : one.recallOn;
        }
        one.recallAt = nowTick;
        return false;
    };
    /** What `room` knows of the budget the bodies that can leave give back. */
    const BUDGET_UNASKED = 0;
    const BUDGET_YES = 1;
    const BUDGET_NO = 2;
    /** The bodies of a block or a segment as `room`, `reuse` and `freeable` weigh them, kept between reserves. */
    /** @type {number[]} */
    const roomOwners = [];
    /** @type {number[]} */
    const freeableOwners = [];
    /**
     * Whether every record of `ids` but `own` can leave for `own`'s room.
     *
     * @param {number[]} ids @param {number} count  the first `count` of them @param {number} owner
     */
    const othersCanLeave = (ids, count, owner)=>{
        for (let i = 0; i < count; i++)
        {
            if (ids[i] !== owner && !canLeave(ids[i], owner))
            {
                return false;
            }
        }
        return true;
    };

    /**
     * The budget the bodies that can leave would give back by leaving (`canLeave`), `spare`
     * kept: each segment's pages that no body which stays lies in, all of it where none does,
     * its lists too for a take of the account (`forTake`).
     *
     * @param {number} spare
     * @param {boolean} [forTake]  lists count toward the total, not the segment ceiling
     */
    const freeable = (spare, forTake = false)=>{
        roomCosts();
        let bytes = 0;
        // The segments of their own held, through their owners: not every record.
        for (const at of ownHeld)
        {
            const id = segmentAt(at).owner;
            if (id >= 0 && get(id, R_SEGMENT) === at && stateOf(stateWordOf(id)) !== GONE
                && canLeave(id, spare))
            {
                bytes += segmentAt(at).reach;
            }
        }
        for (let i = 0; i < liveSegments.length; i++)
        {
            const at = liveSegments[i];
            if (segmentAt(at).reach === 0)
            {
                continue;
            }
            const inside = buddyOf(at).ownersInto(0, segmentAt(at).cover, freeableOwners);
            // The pages those that stay lie in, in order, one two of them share once.
            let stays = 0;
            for (let k = 0, past = 0; k < inside; k++)
            {
                if (!canLeave(freeableOwners[k], spare))
                {
                    const from = offsetIn(freeableOwners[k]);
                    const end = heldOf(from + buddyOf(at).lengthOf(from));
                    stays += end - Math.max(past, Math.floor(from / holdUnit) * holdUnit);
                    past = end;
                }
            }
            bytes += stays === 0 ? heldIn(at) + (forTake ? listsOf(segmentAt(at).cover) : 0)
                : reaching ? heldIn(at) - stays : 0;
        }
        return bytes;
    };

    /** What the shared segments hold past the blocks of bodies: the most `packPages` may make. */
    const holesLeft = ()=>{
        let bytes = 0;
        for (let i = 0; i < liveSegments.length; i++)
        {
            bytes += heldIn(liveSegments[i]) - buddyOf(liveSegments[i]).used();
        }
        return bytes;
    };

    /**
     * Whether the budget would hold `need` bytes more with every body below
     * `limit` that can leave gone, `spare` kept.
     *
     * @param {number} need @param {number} spare
     */
    const budgetMakes = (need, spare)=>(account.fits(need, kind, freeable(spare))
        ? BUDGET_YES : BUDGET_NO);

    /**
     * What `room` remembers a refusal of a tick by.
     *
     * @param {number} length @param {number} spare @param {boolean} memory
     */
    const askedOf = (length, spare, memory)=>`${placedOf(length)}:${spare}:${memory}`;
    /**
     * Whether `asked` was refused this tick, with no body to leave since: it is not weighed,
     * nor written to a disk that refused it, again.
     *
     * @param {string} asked
     */
    const refusedBefore = asked=>{
        const at = tick();
        if (fruitlessTick !== at)
        {
            fruitless.clear();
            fruitlessTick = at;
        }
        return fruitlessAt === at || fruitless.has(asked);
    };

    /**
     * Room for `length` bytes, the least recently used bodies made cold to
     * find it, but only where their going makes it: a request is placed
     * either in a block of a shared segment, formed by every body in that
     * block leaving (all of them able to), within the segment's reach or a
     * growth the budget has room for; or by budget the bodies give back (an
     * own segment's body, a shared segment all of whose bodies go), which
     * an own segment and held memory are placed by, and a shared request
     * where no block forms. A request the bodies that can leave could not
     * make room for even all gone moves nothing. Where it is (a place, as
     * `placeIn`'s), or -1.
     *
     * @param {number} length
     * @param {number} [spare]  the record the room is for, never cooled for it
     * @param {number} [flags]  the body's: held memory (`F_HELD`)
     */
    const room = (length, spare = -1, flags = 0)=>{
        const refusedWas = rangesRefused;
        const found = roomAsItIs(length, spare, flags);
        if (found >= 0 || rangesRefused === refusedWas)
        {
            return found;
        }
        // Refused by the memory, which holds pages back: those, before the body is.
        const need = ownsSegment(length) ? ownNeed(length) : freshNeed(length);
        const there = arena.more?.(need) === true ? placeNow(length, flags) : -1;
        // None: a run asked of the frames in its way, which stand there for ever else. Not waited
        // for, as the index's is not; the next body as long finds it made.
        there < 0 && need > holdUnit && arena.mayAsk?.() === true && arena.ask?.(need);
        return there;
    };
    /**
     * `room`'s, of the pages the memory gives now.
     *
     * @param {number} length @param {number} spare @param {number} flags
     */
    const roomAsItIs = (length, spare, flags)=>{
        believes = true;
        believed = false;
        lacksBudget = ownsSegment(length) || (flags & F_HELD) !== 0;
        try
        {
            const there = placeNow(length, flags);
            if (there >= 0)
            {
                return there;
            }
            longest.ms = -1;
            roomBegan = -1;
            const made = roomMade(length, spare, flags);
            roomBegan >= 0 && noteHold('room', roomBegan);
            if (made >= 0 || !believed)
            {
                return made;
            }
        }
        finally
        {
            believes = false;
            roomBegan = 0;
        }
        // For real, before it is refused: with the pages no body lies in given back too, which
        // was passed over where the memory was believed to have no range.
        const need = freshNeed(length);
        reaching && !account.fits(need, kind) && giveFree(budgetFits, need);
        return placeNow(length, flags);
    };
    /**
     * Room past the budget for the body of record `id`, needed, where `room` made none: -1 for one
     * not needed. What else holds the account may never give it back, as a program that committed
     * all it might, and this body may be what it waits for. One at a time goes over: the next
     * finds this one free to leave, unless it is read.
     *
     * @param {number} id @param {number} length @param {number} flags
     */
    const roomPast = (id, length, flags)=>{
        if (!(id < neededIds.length && neededIds[id] === 1))
        {
            return -1;
        }
        pastBudget = true;
        try
        {
            const found = placeNow(length, flags);
            if (found >= 0)
            {
                counts.pastBudget++;
                // This tick found nothing that may leave: this one may, once it is read.
                fruitless.clear();
                fruitlessAt = -1;
            }
            return found;
        }
        finally
        {
            pastBudget = false;
        }
    };
    /**
     * `room`'s, where there is none as it is.
     *
     * @param {number} length @param {number} spare @param {number} flags
     */
    const roomMade = (length, spare, flags)=>{
        /** @type {number} */
        let found;
        const memory = (flags & F_HELD) !== 0;
        // Held memory past a quarter of a segment is a segment of its own too.
        const ownSegment = ownsSegment(length);
        // The budget a body takes where it grows a segment: its pages, or a
        // fresh segment's page its grains reach.
        const need = ownSegment ? ownNeed(length) : freshNeed(length);
        // Pages no body lies in are the budget's before any body leaves for it, where it helps.
        if (reaching && lacksBudget && !account.fits(need, kind)
            && giveFree(budgetFits, need) > 0
            && account.fits(need, kind))
        {
            found = placeNow(length, flags);
            if (found >= 0)
            {
                return found;
            }
        }
        // What making room costs the keeper, charged before any weighing.
        prepareRoom();
        roomRemembered = false;
        if (ownSegment || memory)
        {
            // The budget had the pages and the memory refused the range: pages given back one
            // by one are the memory's too, but no run of them for a segment of its own.
            const unplaced = account.fits(need, kind);
            if (unplaced ? ownSegment || freeable(spare) < need
                : budgetMakes(need, spare) === BUDGET_NO)
            {
                return -1;
            }
            const asked = askedOf(length, spare, memory);
            if (refusedBefore(asked))
            {
                roomRemembered = true;
                return -1;
            }
            if (unplaced)
            {
                makePlace(need, spare);
            }
            else
            {
                coolFor(budgetFits, need, spare);
            }
            found = placeNow(length, flags);
            found < 0 && fruitless.add(asked);
            return found;
        }
        // Whether what can leave gives back budget enough: asked once, where
        // it matters - a state of the call, not a closure that would make a
        // context at every reserve.
        let byBudget = BUDGET_UNASKED;
        const block = blockOf(length);
        /** Blocks found holding a body that cannot leave, or making no room, by segment and offset: each looked at once. */
        /** @type {Set<number> | null} */
        let held = null;
        for (let listed = false; ;)
        {
            const id = nextOldest(spare);
            if (id < 0)
            {
                const asked = askedOf(length, spare, memory);
                if (listed)
                {
                    // A list made while the record spared was held for its
                    // own reserve says nothing of that body for any other.
                    if (oldestCount === 0 && (spare < 0 || stateOf(stateWordOf(spare)) !== MOVING))
                    {
                        fruitlessAt = tick();
                    }
                    else
                    {
                        refusedBefore(asked) || fruitless.add(asked);
                    }
                    return -1;
                }
                if (refusedBefore(asked))
                {
                    roomRemembered = true;
                    return -1;
                }
                listOldest();
                listed = true;
                continue;
            }
            const segment = get(id, R_SEGMENT);
            // -1 in a segment of its own: no block of it is another's.
            const from = segmentAt(segment).buddy === null ? -1 : offsetIn(id) & -block;
            const key = segment * (segmentBytes / block) + from / block;
            if (held?.has(key))
            {
                continue;
            }
            // The block formed holds the request where it lies within the segment's reach, or
            // the budget grows the segment to it.
            const end = from + grainsOf(length);
            const reach = segmentAt(segment).reach;
            if (from >= 0 && (end <= reach || account.fits(pageOf(end) - reach, kind)))
            {
                // A block past what the lists cover is the whole they cover (`from` 0).
                const inside = buddyOf(segment).ownersInto(from,
                    Math.min(block, segmentAt(segment).cover), roomOwners);
                // A page of the block given back and another's by now: no body leaves for it.
                // A body alone in its block leaves as any body cools.
                if (!(allCanLeave(roomOwners, inside, spare)
                    && (end > reach || recall(segment, from, block))
                    && (inside === 1 ? cool(id) : vacate(roomOwners, inside))))
                {
                    (held ??= new Set()).add(key);
                    continue;
                }
                // The block just made, with no look at every segment for one: but beside a
                // program's homes, which `placeNow` keeps off.
                const made = end <= reach && !((arena.homesEnd?.() ?? 0) > 0)
                    ? buddyOf(segment).place(length, reach) : -1;
                if (made >= 0)
                {
                    return segment * segmentBytes + made;
                }
            }
            else
            {
                // Its own bytes, and no more, for the budget to grow a segment by.
                if (byBudget === BUDGET_UNASKED)
                {
                    byBudget = budgetMakes(need, spare);
                }
                if (byBudget === BUDGET_NO || !cool(id))
                {
                    continue;
                }
                giveFree(budgetFits, need);
            }
            found = placeNow(length, flags);
            if (found >= 0)
            {
                return found;
            }
        }
    };

    /**
     * Room for record `id`'s new body of `length` in the block its old body
     * lies at the start of, the old one held (MOVING) and given back only
     * where the new one is sure to be placed: every other body in that block
     * gone first (`evict`, where each can leave), none where it is false.
     * Within the segment's reach, a shared body for a shared body. A body
     * in a segment of its own is that segment's for a new one of as many
     * pages or fewer, of any length (the room left after placing afresh
     * found none): the pages past it given back, as a segment holds no page
     * more than its body. Where it is (a place), or -1 with nothing moved.
     *
     * @param {number} id @param {number} length @param {boolean} evict
     */
    const reuse = (id, length, evict)=>{
        const segment = get(id, R_SEGMENT);
        if (segment < 0)
        {
            return -1;
        }
        const one = segmentAt(segment);
        if (one.buddy === null)
        {
            const pages = pageOf(length);
            if (pages > one.size)
            {
                return -1;
            }
            // Fewer pages: a range of them for it and the old one given back
            // whole (a memory gives back the ranges it gave, no part of one),
            // the pages between the budget's again. No one reads the old
            // body: nothing of it is kept.
            if (pages < one.size)
            {
                const base = takeSegment(pages);
                if (base < 0)
                {
                    return -1;
                }
                arena.give(one.base, one.size);
                const fewer = one.reach - heldOf(pages);
                heldBytes -= fewer;
                account.give(fewer, kind);
                counts.letGoBytes += fewer;
                one.base = base;
                one.size = pages;
                one.reach = heldOf(pages);
            }
            // The segment the new body's from now on: not let go of with the old one.
            hotCount !== null && hotCount.leave(id, get(id, R_LENGTH));
            bodies.leave(id);
            set(id, R_SEGMENT, -1);
            one.length = length;
            return segment * segmentBytes;
        }
        if (ownsSegment(length))
        {
            return -1;
        }
        const block = blockOf(length);
        const from = offsetIn(id) & -block;
        const reach = segmentAt(segment).reach;
        if (from + grainsOf(length) > reach)
        {
            return -1;
        }
        // The old body is in the block, held (MOVING): no other leaving
        // gives nothing to vacate, and vacate passes a body it holds by.
        if (!recall(segment, from, block))
        {
            return -1;
        }
        const inside = buddyOf(segment).ownersInto(from, block, roomOwners);
        const alone = inside === 1 && roomOwners[0] === id;
        if (!alone && (!evict || !othersCanLeave(roomOwners, inside, id) || !vacate(roomOwners,
            inside)))
        {
            return -1;
        }
        giveBack(id);
        const offset = buddyOf(segment).place(length, reach);
        if (offset < 0)
        {
            throw new Error(
                `cache: the block at ${from} of segment ${segment} was free and placed nothing`);
        }
        return segment * segmentBytes + offset;
    };

    /**
     * The tick and record spared `busyHolds` was weighed for last, and what it found:
     * the holds that keep room busy - a reader in a body, a reservation not
     * committed - or -1 where something passes by itself (a move, a let-go, a
     * body this tick's look passed over), 0 where nothing is busy.
     */
    let busyTick = -1;
    let busySpare = -1;
    let busyRemembered = false;
    let busyHolds = 0;
    /** The tick a reserve last met no pack open (`REFUSED_NOT_READY`). */
    let notReadyTick = -1;
    /** The packs taken by then (`packsTaken`). */
    let notReadyTaken = 0;
    /**
     * Why a reserve found no room (`REFUSED_*`): the disk refused a write in
     * it (`diskWas` the disk's refusals counted before), no pack was open for
     * one yet (`notOpenWas`, as counted before), or whether a body
     * that holds room could leave by itself later - read, written, moved,
     * let go of, or able to leave now and passed over by this tick's look
     * (`fruitless`) - so that an urgent reserve waits only where waiting can
     * help: how many holds keep it busy is `busyHolds`, which a busy refusal
     * says (`refusedFor`), for the asker to wait only where some are not its
     * own. A walk of the records, once a tick at most, as the look of the
     * oldest is: a full cache refusing at every reserve pays it once a tick.
     *
     * @param {number} diskWas @param {number} notOpenWas
     * @param {number} spare  the record the room was for
     */
    const whyNoRoom = (diskWas, notOpenWas, spare)=>{
        if (counts.diskFull + counts.diskFailures !== diskWas)
        {
            return REFUSED_DISK;
        }
        const at = tick();
        // A request the tick's remembered walk refused without a look wrote
        // nothing: while no pack has opened since, it is the refusal of that
        // tick's look; once one has, that look says nothing of now.
        if (counts.packNotOpen !== notOpenWas)
        {
            notReadyTick = at;
            notReadyTaken = packsTaken;
        }
        if (notReadyTick === at && readyPack === null && packsTaken === notReadyTaken)
        {
            return REFUSED_NOT_READY;
        }
        if (busyTick !== at || busySpare !== spare || busyRemembered !== roomRemembered)
        {
            busyTick = at;
            busySpare = spare;
            busyRemembered = roomRemembered;
            busyHolds = 0;
            for (let id = 0; id < header[H_COUNT] && busyHolds >= 0; id++)
            {
                const word = stateWordOf(id);
                const state = stateOf(word);
                const inside = state === HOT || state === RETIRED ? readersOf(word) : 0;
                if (inside !== 0)
                {
                    busyHolds += inside;
                }
                // A claim, retired or not, holds no room to wait for.
                else if ((state === RETIRED_WRITING && !claimOnly(id, state))
                    || (state === WRITING && (get(id, R_FLAGS) & F_HELD) === 0))
                {
                    busyHolds++;
                }
                // A move ends with the keeper's call that made it; a body let go of and
                // not taken back yet is taken back by the next ask; one unread that the
                // tick's lists passed over is looked at again at the next tick. A body
                // that could leave but that a look of this ask found no room by is none.
                else if (state === MOVING || state === RETIRED
                    || (state === GONE && get(id, R_SEGMENT) >= 0)
                    || (roomRemembered && state === HOT && canLeave(id, spare)))
                {
                    busyHolds = -1;
                }
            }
        }
        return busyHolds !== 0 ? REFUSED_BUSY : REFUSED_NOTHING;
    };

    /**
     * What the cache held as it last refused a take of the account, in bytes: `asked`; `held` by
     * its segments; `holes` in them, past the bodies' blocks; `spare`, what would come back were
     * all that can leave gone; and the bodies that could not: `memoryHeld` (`hold`), `inUse`, read
     * or written, and `onlyHere`, those with no other place to be.
     *
     * @type {{ asked: number, held: number, holes: number, spare: number, memoryHeld: number,
     *     inUse: number, onlyHere: number } | null}
     */
    let roomRefusal = null;
    /** `roomRefusal` as it is now: a program's allocation failed by it. @param {number} asked */
    const noteRefused = asked=>{
        const said = { asked, held: heldBytes, holes: holesLeft(), spare: freeable(-1, true),
            memoryHeld: 0, inUse: 0, onlyHere: 0 };
        for (let id = 0; id < header[H_COUNT]; id++)
        {
            if (get(id, R_SEGMENT) >= 0 && !canLeave(id, -1))
            {
                const word = stateWordOf(id);
                const why = (get(id, R_FLAGS) & F_HELD) !== 0 ? 'memoryHeld'
                    : stateOf(word) !== HOT || readersOf(word) !== 0 ? 'inUse' : 'onlyHere';
                said[why] += grainsOf(get(id, R_LENGTH));
            }
        }
        roomRefusal = said;
    };

    /**
     * Room in the account for `bytes` more of what it holds beside the
     * segments: empty segments let go, then the pages no body lies in, then the
     * bodies moved together (`packPages`), then those no one reads cooled, the least
     * recently read first (`coolFor`), each with those that share its pages. It makes all
     * the room the take needs, past a sweep's bound: a take refused with the room there to be
     * had is an allocation failed that its program does not ask for again.
     * True where the account has the room now.
     *
     * @param {number} bytes
     */
    const makeRoom = bytes=>{
        if (account.fits(bytes))
        {
            return true;
        }
        // Room readers let go of (abandoned, held memory given back) and the
        // segments left empty are the account's before any body is moved for
        // it, or the lists for moving one are made.
        takeLetGo();
        letGoEmpty(0);
        // Then the pages no body lies in: none leaves while they are there to give.
        giveFree(accountFits, bytes);
        if (account.fits(bytes))
        {
            return true;
        }
        counts.roomAsked++;
        // Bodies moved together before any goes, step after step: a take refused is final. None for
        // one that would not fit were every hole filled and every body that can leave gone.
        while (account.fits(bytes, undefined, freeable(-1, true) + holesLeft())
            && packPages(accountFits, bytes))
        {
            // The step was all of it.
        }
        if (account.fits(bytes))
        {
            counts.roomMade++;
            return true;
        }
        prepareRoom();
        // What the account could not hold were every body that can leave
        // gone moves none: what is held over the limit (the keeper's own
        // memory) is paid from their going before the take is.
        if (!account.fits(bytes, undefined, freeable(-1, true)))
        {
            counts.roomRefused++;
            noteRefused(bytes);
            return false;
        }
        coolFor(accountFits, bytes);
        const made = account.fits(bytes);
        counts[made ? 'roomMade' : 'roomRefused']++;
        made || noteRefused(bytes);
        return made;
    };
    /**
     * Whether room is made: `bytes` of it, `given` bytes more counted as given back already.
     *
     * @typedef {(bytes: number, given: number) => boolean} Enough
     */
    /** The budget holds `bytes` more of the segments: `room`'s. @type {Enough} */
    const budgetFits = (bytes, given)=>account.fits(bytes, kind, given);
    /** The account holds `bytes` more: `makeRoom`'s. @type {Enough} */
    const accountFits = (bytes, given)=>account.fits(bytes, undefined, given);

    /** How many bodies `leavesBare` found last. */
    let leavers = 0;
    /**
     * The bytes that come back as record `id`'s body leaves, and in `into` the bodies that must
     * leave with it for that, itself among them (`leavers` of them): those of its last page, as
     * a body larger than a page starts on one. The whole segment's over an arena that takes no
     * page of a segment back alone; a body in a segment of its own, alone.
     *
     * @param {number} id @param {number[]} into
     */
    const leavesBare = (id, into)=>{
        const one = segmentAt(get(id, R_SEGMENT));
        if (one.buddy === null)
        {
            into[0] = id;
            leavers = 1;
            return one.reach;
        }
        const from = offsetIn(id);
        const end = from + one.buddy.lengthOf(from);
        const unit = reaching ? holdUnit : one.cover;
        const last = Math.floor((end - 1) / unit) * unit;
        leavers = one.buddy.ownersInto(last, unit, into);
        return Math.min(last + unit, one.reach) - Math.floor(from / unit) * unit;
    };

    /** The rooms `placeOutside` was given in the range it avoids, held till it has one outside. */
    /** @type {number[]} */
    const passedBy = [];
    /**
     * Room for `length` bytes that is there now, outside `[from, end)` of the memory: a place as
     * `placeIn`'s, or -1.
     *
     * @param {number} length @param {number} from @param {number} end
     */
    const placeOutside = (length, from, end)=>{
        const bytes = ownsSegment(length) ? pageOf(length) : grainsOf(length);
        passedBy.length = 0;
        let found;
        for (;;)
        {
            found = placeNow(length, 0);
            const at = found < 0 ? 0 : segmentAt(segmentOf(found)).base + offsetOf(found);
            if (found < 0 || at >= end || at + bytes <= from)
            {
                break;
            }
            passedBy.push(found);
        }
        for (let i = 0; i < passedBy.length; i++)
        {
            giveRoom(segmentOf(passedBy[i]), offsetOf(passedBy[i]), length);
        }
        return found;
    };
    /**
     * Record `id`'s body out of `[from, end)` of the memory: moved to a free place elsewhere, no
     * disk and no reader the wiser, or cooled where there is none. Whether it went: not while it
     * is read or written.
     *
     * @param {number} id @param {number} from @param {number} end
     * @param {boolean} must  cooled then; else it stays
     * @param {number} [taken]  the place it goes to, its caller's to give back where it stays
     */
    const moveBody = (id, from, end, must, taken = -1)=>{
        const word = stateWordOf(id);
        if (stateOf(word) === RETIRED)
        {
            return takeRetired(id);
        }
        if (stateOf(word) === GONE)
        {
            get(id, R_SEGMENT) >= 0 && giveBack(id);
            return true;
        }
        if ((get(id, R_FLAGS) & F_DROP) !== 0)
        {
            return cool(id);
        }
        if (Atomics.compareExchange(words, recordAt(id) + R_STATE, stateWord(HOT),
            stateWord(MOVING)) !== stateWord(HOT))
        {
            return false;
        }
        const length = get(id, R_LENGTH);
        const found = taken >= 0 ? taken : placeOutside(length, from, end);
        if (found < 0)
        {
            store(id, HOT);
            return must && canLeave(id, -1) && cool(id);
        }
        const segment = segmentOf(found);
        const to = segmentAt(segment).base + offsetOf(found);
        const was = bodyAt(id);
        leftRooms?.granted(to, to + grainsOf(length));
        memoryBytes = viewReaching(memoryBytes, arena.memory, Math.max(to, was) + length);
        memoryBytes.copyWithin(to, was, was + length);
        giveBack(id);
        placeBody(id, segment, offsetOf(found), length, true);
        hotCount !== null && countHot(id);
        store(id, HOT);
        counts.moved++;
        counts.movedBytes += length;
        return true;
    };
    /**
     * Shared segment `at`'s room lists out of `[from, end)`, to a range of their length elsewhere.
     *
     * @param {number} at @param {number} from @param {number} end
     */
    const moveLists = (at, from, end)=>{
        const one = segmentAt(at);
        const bytes = buddyBytes(one.cover);
        const lists = takeLists(one.cover, false, from, end);
        if (lists < 0)
        {
            return;
        }
        memoryBytes = viewReaching(memoryBytes, arena.memory, Math.max(lists, one.lists) + bytes);
        memoryBytes.copyWithin(lists, one.lists, one.lists + bytes);
        giveLists(one.lists, one.cover);
        sayTaken(-listsOf(one.cover));
        one.lists = lists;
        one.buddy = openLists(lists, one.cover, false);
    };
    /** The bodies of a page `clearPlace` moves, kept between them. @type {number[]} */
    const clearing = [];
    /**
     * The bytes `[from, from + bytes)` of the arena's memory, whole pages of it, given back: every
     * body there moved elsewhere (`moveBody`), a segment's lists too. What cannot go now - a body
     * being read or written, the index's own ranges - keeps its page, and the others go.
     *
     * @param {number} from @param {number} bytes
     * @param {boolean} [must]  bodies with no free place elsewhere cooled, as by default, or left
     * @param {number} [beside]  the end of what bodies are not moved to while there is other room
     */
    const clearPlace = (from, bytes, must = true, beside = 0)=>{
        const end = from + bytes;
        avoidFrom = beside > 0 ? Math.min(from, arena.homesFrom ?? from) : from;
        avoidEnd = Math.max(end, beside);
        try
        {
            moveOutOf(from, end, must && avoidEnd === end);
            if (avoidEnd > end && must)
            {
                avoidFrom = from;
                avoidEnd = end;
                moveOutOf(from, end, true);
            }
        }
        finally
        {
            avoidEnd = 0;
        }
        letGoEmpty(0);
    };
    /**
     * Whether byte `at` lies in memory held (`F_HELD`), which its writer keeps where it is: in a
     * segment of such, or in one of its own.
     *
     * @param {number} at
     */
    const holdsAt = at=>segments.some((one, k)=>one !== null && one !== undefined
        && at >= one.base && at < one.base + one.reach && (one.buddy === null
        ? (get(one.owner, R_FLAGS) & F_HELD) !== 0 : heldSegments.includes(k)));
    /**
     * The pages a clear left taken - the index's own, a body's being read - each till when: a run
     * over one would be chosen again and again. @type {Map<number, number>}
     */
    const stayedAt = new Map();
    /** @param {number} at */
    const staysAt = at=>{
        const until = stayedAt.get(at);
        until !== undefined && until <= now() && stayedAt.delete(at);
        return stayedAt.has(at) || holdsAt(at);
    };
    /**
     * Whether a segment of held memory has room for `length` bytes as it is: no body need move for
     * them. One on a program's homes too, as its page is there already.
     *
     * @param {number} length
     */
    const heldRoom = length=>{
        for (let i = ownsSegment(length) ? heldSegments.length : 0; i < heldSegments.length; i++)
        {
            const buddy = buddyOf(heldSegments[i]);
            const offset = buddy.place(length, segmentAt(heldSegments[i]).reach);
            if (offset >= 0)
            {
                buddy.give(offset, length);
                return true;
            }
        }
        return false;
    };
    /**
     * Pages below a program's homes for memory of `length` bytes that will be held, before it is
     * placed: where none are free there, the bodies of the fewest move beside the homes for it, as
     * far as there is room. At the far end of the RAM a program came to it, and one page of its
     * own away had all its code made again.
     *
     * @param {number} length
     */
    const lowRoomFor = length=>{
        lowMade = false;
        if ((arena.homesEnd?.() ?? 0) === 0 || arena.clearableLow === undefined || heldRoom(length))
        {
            return;
        }
        const need = ownsSegment(length) ? heldOf(length)
            : heldOf(freshNeed(length)) + listsNeed(coverFor(freshNeed(length)));
        // The room lists of a segment begun for what moves may take a page of it: once more then.
        for (let tries = 0; tries < LOW_TRIES; tries++)
        {
            const from = arena.clearableLow(Math.ceil(need / holdUnit), staysAt);
            if (from < 0)
            {
                return;
            }
            clearPlace(from, need, false, arena.homesEnd?.());
            counts.clearedLow++;
            lowMade = true;
            for (let at = from; at < from + need; at += holdUnit)
            {
                arena.taken?.(at) && stayedAt.set(at, now() + STAYED_MS);
            }
        }
    };
    /** How many bodies found no place to move to, before the rest of a place not must go stay too. */
    const UNMOVED_MOST = 4;
    /**
     * `clearPlace`'s work.
     *
     * @param {number} from @param {number} end @param {boolean} must
     */
    const moveOutOf = (from, end, must)=>{
        let unmoved = 0;
        for (let at = reaching ? 0 : segments.length;
            at < segments.length && unmoved < UNMOVED_MOST; at++)
        {
            const one = segments[at];
            if (one === null || one === undefined)
            {
                continue;
            }
            if (one.lists >= 0 && one.lists < end && one.lists + buddyBytes(one.cover) > from)
            {
                moveLists(at, from, end);
            }
            if (one.base >= end || one.base + one.reach <= from)
            {
                continue;
            }
            if (one.buddy === null)
            {
                unmoved += moveBody(one.owner, from, end, must) || must ? 0 : 1;
                continue;
            }
            for (let page = Math.max(0, from - one.base);
                page < Math.min(one.reach, end - one.base); page += holdUnit)
            {
                const buddy = buddyOf(at);
                // Free or given back, inside a larger free block maybe: no body to look for.
                if (buddy.bare(page, holdUnit))
                {
                    continue;
                }
                const inside = buddy.ownersInto(page, holdUnit, clearing);
                for (let i = 0; i < inside && unmoved < UNMOVED_MOST; i++)
                {
                    unmoved += moveBody(clearing[i], from, end, must) || must ? 0 : 1;
                }
            }
        }
        if (!reaching)
        {
            // A segment of such an arena goes whole or not at all.
            letGoEmpty(0);
            return;
        }
        // Once all went: a move that found its room there first took a page given back again.
        for (let at = 0; at < segments.length; at++)
        {
            const one = segments[at];
            if (!one || one.buddy === null || one.base >= end)
            {
                continue;
            }
            for (let page = Math.max(0, from - one.base);
                page < Math.min(one.reach, end - one.base); page += holdUnit)
            {
                const buddy = buddyOf(at);
                if (!buddy.away(page) && buddy.withdrawAt(page, holdUnit))
                {
                    gaveInside(one, page);
                    sayTaken(-holdUnit);
                }
            }
        }
    };

    /** The free bytes of each page of a segment, `packPages`'s. @type {Int32Array | null} */
    let holes = null;
    /**
     * Pages made free of the holes between bodies, which are given back as any (`giveFree`): the
     * bodies of the emptiest pages moved into the holes of others, until `done(arg, 0)`. A step of
     * `PACK_STEP` at most, as readers and the run wait on this thread: whoever still wants asks
     * for the next. A body read or written stays, and so its page; one larger than a page, too.
     * Whether it stopped at the step's end.
     *
     * @param {Enough} done @param {number} arg @param {number} [most]  the step
     */
    const packPages = (done, arg, most = PACK_STEP)=>{
        if (!reaching)
        {
            return false;
        }
        holes ??= new Int32Array(segmentBytes / holdUnit);
        let step = most;
        for (let share = 3; share > 0; share--)
        {
            let all = 0;
            for (let i = liveSegments.length - 1; i >= 0; i--)
            {
                const at = liveSegments[i];
                const one = segmentAt(at);
                holes.fill(0);
                all += buddyOf(at).holesIn(holdUnit, one.reach, holes);
                for (let page = one.reach - holdUnit; page >= 0; page -= holdUnit)
                {
                    if (holes[page / holdUnit] < holdUnit * share / 4)
                    {
                        continue;
                    }
                    if (done(arg, 0))
                    {
                        return false;
                    }
                    if (step <= 0)
                    {
                        return true;
                    }
                    step -= emptyPage(at, page, holdUnit * (4 - share) / 4);
                }
            }
            // Holes of less than a page in all: no moving makes one.
            if (all < holdUnit)
            {
                return false;
            }
        }
        return false;
    };
    /** The places taken for the bodies of a page, `emptyPage`'s. @type {number[]} */
    const rooms = [];
    /**
     * The bodies of page `page` of segment `at` moved into holes of others, all or none: a page
     * left with one is none given, and its bodies would be moved again for it. Only where each
     * may move, and they take `bytes` at most by now, and to none of the pages from `from` to
     * `to`, its own by default. The page is given back
     * then. What it cost of a step.
     *
     * @param {number} at @param {number} page @param {number} bytes
     * @param {number} [from] @param {number} [to]
     * @param {number} [span]  they go to free blocks smaller than it: by default to no page free
     *     whole
     */
    const emptyPage = (at, page, bytes, from = page, to = page + holdUnit, span = holdUnit)=>{
        const lies = segmentAt(at).base + page;
        const inside = buddyOf(at).ownersInto(page, holdUnit, clearing);
        let most = bytes;
        let cost = 0;
        for (let i = 0; i < inside; i++)
        {
            const length = get(clearing[i], R_LENGTH);
            most -= grainsOf(length);
            cost += Math.max(PACK_BODY, length);
            if (most < 0 || stateWordOf(clearing[i]) !== stateWord(HOT)
                || (get(clearing[i], R_FLAGS) & F_DROP) !== 0)
            {
                return 0;
            }
        }
        rooms.length = 0;
        for (let i = 0; i < inside; i++)
        {
            const goes = placeInHole(get(clearing[i], R_LENGTH), at, from, to, span);
            if (goes < 0)
            {
                break;
            }
            rooms.push(goes);
        }
        const all = rooms.length === inside;
        for (let i = 0; i < rooms.length; i++)
        {
            if (!all || !moveBody(clearing[i], lies, lies + holdUnit, false, rooms[i]))
            {
                giveRoom(segmentOf(rooms[i]), offsetOf(rooms[i]), get(clearing[i], R_LENGTH));
            }
        }
        // One read since it was looked at keeps its page.
        if (all && !buddyOf(at).away(page) && buddyOf(at).withdrawAt(page, holdUnit))
        {
            gaveInside(segmentAt(at), page);
            sayTaken(-holdUnit);
        }
        return all ? cost : 0;
    };
    /**
     * Room for `length` bytes in a page that holds a body already, but those of segment `but` from
     * `from` to `to`: a place as `placeIn`'s, or -1.
     *
     * @param {number} length @param {number} but @param {number} from @param {number} to
     * @param {number} span  a free block smaller than it
     */
    const placeInHole = (length, but, from, to, span)=>{
        for (let i = 0; i < liveSegments.length; i++)
        {
            const at = liveSegments[i];
            const offset = buddyOf(at).placeInHole(length, span, segmentAt(at).reach,
                at === but ? from : 0, at === but ? to : 0);
            if (offset >= 0)
            {
                return at * segmentBytes + offset;
            }
        }
        return -1;
    };

    /** The bodies a round of `coolFor` cools, kept between them. @type {number[]} */
    const round = [];
    /**
     * Bodies that can leave cooled, the least recently read first, each with those its bytes
     * come back with alone (`leavesBare`), until `enough(arg, 0)`: the one way bodies leave
     * for room apart, the budget's (`makeRoom`, `room`) and the run's memory's
     * (`answerDemand`). In rounds of as many as would make enough, so the packs of bodies
     * alone in their pages are flushed once a round, not once a body.
     *
     * @param {Enough} enough @param {number} arg @param {number} [spare]  never this record
     */
    const coolFor = (enough, arg, spare = -1)=>{
        const began = beginHold();
        roomNoted();
        const was = segmentStorage();
        let listed = false;
        while (!enough(arg, 0))
        {
            round.length = 0;
            let given = 0;
            while (!enough(arg, given))
            {
                const id = nextOldest(spare);
                if (id >= 0)
                {
                    if (!canLeave(id, spare))
                    {
                        continue;
                    }
                    const bytes = leavesBare(id, roomOwners);
                    const inside = leavers;
                    if (inside === 1 && startCooling(id))
                    {
                        round.push(id);
                        given += bytes;
                    }
                    else if (inside > 1 && allCanLeave(roomOwners, inside, spare)
                        && vacate(roomOwners, inside))
                    {
                        given += bytes;
                    }
                }
                // The list of an ask before goes on where it stopped: made again once.
                else if (listed)
                {
                    break;
                }
                else
                {
                    listOldest();
                    listed = true;
                }
            }
            if (given === 0)
            {
                break;
            }
            for (let i = 0; i < round.length; i++)
            {
                finishCooling(round[i]);
            }
            letGoEmpty(0);
            giveFree(enough, arg);
        }
        noteHold('room', began);
        counts.roomFreedBytes += was - segmentStorage();
    };

    /** The arena takes the lists back with their segments, including their last page. */
    const segmentStorage = ()=>{
        let bytes = heldBytes + listPages.length * holdUnit;
        for (let i = 0; i < liveSegments.length; i++)
        {
            bytes += listsOf(segmentAt(liveSegments[i]).cover);
        }
        for (let i = 0; i < heldSegments.length; i++)
        {
            bytes += listsOf(segmentAt(heldSegments[i]).cover);
        }
        return bytes;
    };
    /** Moves on as a body is placed or its room given. */
    let roomMoves = 0;
    /** What held memory was weighed at last, at which `roomMoves` and storage. */
    const heldWeight = { moves: -1, storage: -1, bytes: 0 };
    /**
     * The bytes of the segments of held memory that no demand has: all but the pages no held body
     * lies in (`giveFree`). Weighed again only once something of it changed: each segment's free
     * blocks are walked for it, and a run may hold hundreds.
     */
    const heldThatStays = ()=>{
        const storage = segmentStorage();
        if (heldWeight.moves !== roomMoves || heldWeight.storage !== storage)
        {
            let bytes = listsHeld(heldSegments);
            for (let i = 0; i < heldSegments.length; i++)
            {
                bytes += heldIn(heldSegments[i]) - freeIn(heldSegments[i]);
            }
            heldWeight.moves = roomMoves;
            heldWeight.storage = storage;
            heldWeight.bytes = bytes;
            counts.heldWeighed++;
        }
        return heldWeight.bytes;
    };
    /** The storage held when the run's memory last found the keeper could give less than it said. */
    let spareRefusedAt = -1;
    /**
     * A body placed or its room given: what the refusal was of is no more, though the storage held
     * may be as it was, one body in another's room. A page is said then, for a taker to ask: it is
     * weighed as it does.
     */
    const roomChanged = ()=>{
        roomMoves++;
        spareRefusedAt = -1;
        // None said is no more true, refused or weighed so: else it stood till the next sweep.
        if (spareSaid === 0 && !closed)
        {
            spareSaid = 1;
            arena.spare?.(1);
        }
    };
    /** The keeper gave back `bytes` since `heldAt` was noted. @type {Enough} */
    const gaveBack = (bytes, given)=>heldAt - segmentStorage() + given >= bytes;
    /** The storage held as `answerDemand` began, or `room` for memory the run refused. */
    let heldAt = 0;
    /** Whether the want was left for the pack now opening. */
    let wantWaitsForPack = false;
    /** A write done while the keeper may give: those that wait for its pages see it work. */
    const stepped = ()=>{
        if (spareSaid > 0)
        {
            arena.step?.();
        }
    };
    /** The segments a run is made of, and the bodies of one. @type {Set<number>} */
    const runSegments = new Set();
    /** @type {number[]} */
    const runOwners = [];
    /** How many bodies are in segment `at`, in `runOwners`. @param {number} at */
    const ownersOf = at=>{
        const one = segmentAt(at);
        if (one.buddy === null)
        {
            runOwners[0] = one.owner;
            return 1;
        }
        return buddyOf(at).ownersInto(0, one.cover, runOwners);
    };
    /**
     * The ranges of the memory segment `at` holds added to `ranges`, an offset, a length and
     * its number each: one, or where it gave pages back those between them, which may be
     * another's now and make no run with it.
     *
     * @param {number} at @param {number[]} ranges
     */
    const rangesOf = (at, ranges)=>{
        const one = segmentAt(at);
        if (one.away === 0)
        {
            ranges.push(one.base, one.buddy === null || !reaching ? one.size : one.reach, at);
            return;
        }
        for (let page = 0; page < one.reach; page += holdUnit)
        {
            if (!buddyOf(at).away(page))
            {
                ranges.push(one.base + page, holdUnit, at);
            }
        }
    };
    /**
     * Whole segments chosen in `runSegments`, every body of each able to leave (never `spare`),
     * that with the pages free beside them are a run of `length` pages, as few of the segments'
     * pages as can be: where it is, or -1 where there is none. With `frames`, pages the spaces'
     * frames put out once it is chosen are of it too.
     *
     * @param {number} length @param {boolean} frames @param {number} [spare]
     */
    const chooseSegments = (length, frames, spare = -1)=>{
        /** @type {number[]} */
        const ranges = [];
        runMay = false;
        for (let at = 0; at < segments.length; at++)
        {
            const one = segments[at];
            if (one === null || one === undefined)
            {
                continue;
            }
            const inside = ownersOf(at);
            runMay ||= inside === 0 || !allStuck(runOwners, inside);
            if (allCanLeave(runOwners, inside, spare))
            {
                rangesOf(at, ranges);
                if (one.lists >= 0 && !sharesPage(one.cover))
                {
                    ranges.push(one.lists, buddyBytes(one.cover), at);
                }
            }
        }
        return arena.runOver?.(length, ranges, runSegments, frames) ?? -1;
    };
    /** Whether a page of what `chooseSegments` read could go, now or once a body is in use no more. */
    let runMay = false;
    /** The pages the segments chosen hold, their room lists with them. */
    const chosenPages = ()=>{
        let bytes = 0;
        for (const at of runSegments)
        {
            const one = segmentAt(at);
            bytes += (one.buddy === null ? one.size : heldIn(at))
                + (one.lists >= 0 ? listsOf(one.cover) : 0);
        }
        return bytes / holdUnit;
    };
    /** The segments chosen let go of with their bodies: whether every one went. */
    const emptyChosen = ()=>{
        let made = true;
        for (const at of runSegments)
        {
            const inside = ownersOf(at);
            made &&= segmentAt(at).buddy === null ? cool(runOwners[0])
                : vacate(runOwners, inside);
        }
        letGoEmpty(0);
        return made;
    };
    /**
     * Place in the run's memory for `need` bytes of a shared segment that it refused though the
     * budget holds them, and for the lists of a segment more: bodies cooled for the pages apart,
     * or a run of them where the bytes are more than one page's.
     *
     * @param {number} need @param {number} spare
     */
    const makePlace = (need, spare)=>{
        roomCosts();
        const bytes = need + listsNeed(coverFor(need));
        if (reaching && need > holdUnit)
        {
            // Whole segments first, which lie together; else a run's bodies one by one.
            if (chooseSegments(bytes / holdUnit, false, spare) >= 0 && emptyChosen())
            {
                return;
            }
            const at = arena.clearable?.(bytes / holdUnit) ?? -1;
            at >= 0 && clearPlace(at, bytes);
            return;
        }
        const was = heldAt;
        heldAt = segmentStorage();
        coolFor(gaveBack, bytes, spare);
        heldAt = was;
    };
    /** When bodies last left for the index, in ms: not at each name while others take the place. */
    let indexMadeAt = -Infinity;
    const makeIndexPlace = ()=>{
        const bytes = indexWants;
        indexWants = 0;
        indexMadeAt = now();
        makePlace(heldOf(bytes), -1);
    };
    /**
     * `name`'s record for a reserve, its room in the index made of bodies where the memory
     * refused it: ahead while what the index has serves, and at once where it serves no more.
     *
     * @param {string} name
     * @returns {number}
     */
    const recordMade = name=>{
        if (reaching && indexWants > 0 && now() - indexMadeAt >= INDEX_MAKE_MS)
        {
            makeIndexPlace();
        }
        const id = recordOf(name);
        if (id >= 0 || !reaching || indexWants === 0)
        {
            return id;
        }
        const had = rangesTaken;
        makeIndexPlace();
        const made = recordOf(name);
        // It grows by more ranges than one: made room for again as long as each time took one.
        return made < 0 && rangesTaken > had ? recordMade(name) : made;
    };
    /** What `runInside` last found: where, and the longest run free and with bodies moved. */
    const stretch = { at: -1, free: 0, most: 0 };
    /**
     * The run of `length` pages asked at `generation` made where no segment need go whole: of pages
     * free in the memory or in segments, or with `most` bytes of bodies in them at most, which are
     * moved beside others, a page's all or none. Whether it was.
     *
     * @param {number} length @param {number} generation @param {number} most
     */
    const runInside = (length, generation, most)=>{
        if (!reaching || arena.stretchOf === undefined)
        {
            return false;
        }
        /** @type {number[]} */
        const pages = [];
        for (const at of [...liveSegments, ...heldSegments])
        {
            costsOf(at, pages);
        }
        arena.stretchOf(length, pages, most, stretch);
        if (stretch.at < 0)
        {
            return false;
        }
        const end = stretch.at + length * holdUnit;
        for (const at of [...liveSegments, ...heldSegments])
        {
            const one = segmentAt(at);
            const from = Math.max(0, stretch.at - one.base);
            const to = Math.min(one.reach, end - one.base);
            const buddy = buddyOf(at);
            // Its free pages first, so what is free past them is a place for its bodies.
            for (let page = from; page < to; page += holdUnit)
            {
                if (!buddy.away(page) && buddy.withdrawAt(page, holdUnit))
                {
                    gaveInside(one, page);
                    sayTaken(-holdUnit);
                }
            }
            for (let page = from; page < to; page += holdUnit)
            {
                buddy.bare(page, holdUnit) || emptyPage(at, page, holdUnit, from, to, 2 * one.size);
            }
        }
        for (let at = stretch.at; at < end; at += holdUnit)
        {
            if (arena.taken?.(at) !== false)
            {
                return false;
            }
        }
        if (!arena.chooseRun?.(generation, stretch.at))
        {
            return false;
        }
        counts.gaveForDemand += length;
        arena.keeperRun?.(generation, 'done');
        return true;
    };
    /**
     * Into `into`, each page segment `at` holds that could be free: where it lies and the bytes of
     * bodies to move for it, 0 for one no body lies in.
     *
     * @param {number} at @param {number[]} into
     */
    const costsOf = (at, into)=>{
        const one = segmentAt(at);
        for (let page = 0; page < one.reach; page += holdUnit)
        {
            const buddy = buddyOf(at);
            if (buddy.away(page))
            {
                continue;
            }
            const inside = buddy.bare(page, holdUnit) ? 0
                : buddy.ownersInto(page, holdUnit, clearing);
            let bytes = 0;
            for (let i = 0; i < inside && bytes <= holdUnit; i++)
            {
                const moves = stateWordOf(clearing[i]) === stateWord(HOT)
                    && (get(clearing[i], R_FLAGS) & F_DROP) === 0;
                bytes += moves ? grainsOf(get(clearing[i], R_LENGTH)) : Infinity;
            }
            bytes <= holdUnit && into.push(one.base + page, bytes);
        }
    };
    /**
     * The run asked of the run's memory made of a stretch free as it lies, else of whole
     * segments whose every body can leave and pages free beside them, as few of the segments'
     * pages as can be, else of a stretch whose bodies are moved (`runInside`); chosen for its asker
     * once they went. Said none where there is no such run: pages given apart would empty the
     * cache and make none.
     *
     * @param {{ length: number, generation: number, toKeeper?: boolean }} run
     */
    const answerRun = ({ length, generation, toKeeper = false })=>{
        // Its pages under its floor go for no run either: the frames make it, or none.
        if ((arena.overFloor?.() ?? Infinity) < length)
        {
            arena.keeperRun?.(generation, 'none', 0, 0);
            return;
        }
        // Free as it lies: nothing leaves and nothing is moved for it.
        if (runInside(length, generation, 0))
        {
            return;
        }
        // Whole segments go with every page they hold: not where the floor needs some of those.
        // Left to it alone, frames in the way stay: they were chosen, and did not go.
        const chosen = chooseSegments(length, !toKeeper);
        const offset = chosen >= 0 && chosenPages() <= (arena.overFloor?.() ?? Infinity) ? chosen
            : -1;
        if (offset < 0)
        {
            if (runInside(length, generation, PACK_STEP))
            {
                return;
            }
            // Nothing can go, not a page of a segment's end: said, till what it holds changes.
            if (!runMay && stretch.most === 0)
            {
                spareRefusedAt = segmentStorage();
            }
            arena.keeperRun?.(generation, 'none', stretch.free, stretch.most);
            return;
        }
        arena.keeperRun?.(generation, 'making');
        const notOpenWas = counts.packNotOpen;
        if (emptyChosen() && arena.chooseRun?.(generation, offset))
        {
            counts.gaveForDemand += length;
            arena.keeperRun?.(generation, 'done');
            return;
        }
        // Short for want of a pack still opening: asked again as it opens.
        wantWaitsForPack ||= counts.packNotOpen !== notOpenWas && nextPack !== null;
        arena.keeperRun?.(generation, wantWaitsForPack ? 'done' : 'none');
    };
    /**
     * The bytes of only copies and of bodies needed (`need`) that would find no place on the disk
     * now: in memory alone, past what the disk has left for those that stay. Not said spare, as a
     * run that counts on their pages would promise a program memory nothing can back.
     */
    const bytesThatStay = ()=>{
        let needed = 0;
        for (const name of needs.keys())
        {
            const id = index.find(name);
            const alone = id >= 0 && stateOf(stateWordOf(id)) === HOT
                && (get(id, R_FLAGS) & (F_ON_DISK | F_DROP | F_ONLY_COPY)) === 0;
            needed += alone ? grainsOf(get(id, R_LENGTH)) : 0;
        }
        const takes = disk !== null && !refused;
        const takesNow = takes ? Math.max(0, stayRoom()) : 0;
        const stay = stuckBytes + Math.max(0, needed + aloneBytes - takesNow);
        // The segments they lie in keep their room lists: any of them, not looked for here.
        return stay === 0 ? 0 : stay + listsHeld(liveSegments);
    };
    /**
     * The run's memory's demand answered from the cold bodies, a giver beside the spaces
     * of frames (`Arena.wanted`, the pages a space short of them or a taker that is no
     * space wants): at a sweep and as it rises, the pages no body lies in, then those of
     * bodies cooled by the keeper's own rules (`coolFor`), as many as it wants, those given
     * for it (`Arena.gave`). Then what it may give said for the next asker (`Arena.spare`):
     * its segments' pages but held memory's - none where it was asked and gave less, until
     * what it holds changes.
     */
    const answerDemand = ()=>{
        wantWaitsForPack = false;
        // What others let go of counts in what it may give, asked with no page wanted too.
        takeLetGo();
        // Places first: a frame waits for one, and pages given go to whoever takes them.
        // Those asked by now, each but once: what is asked meanwhile is the next want's.
        for (let k = 0, place = arena.placeWanted?.() ?? null; k < PLACES_AT_ONCE && place !== null;
            k++, place = arena.placeWanted?.() ?? null)
        {
            const cooledWas = counts.cooled;
            clearPlace(place.at, place.bytes, !place.gently, arena.homesEnd?.());
            counts.cooledForPlace += counts.cooled - cooledWas;
            const stays = arena.taken?.(place.at) ?? false;
            counts.placesAsked++;
            counts.placesStayed += stays ? 1 : 0;
            arena.placeCleared?.(place, holdsAt(place.at));
        }
        const ahead = arena.homesAhead?.() ?? null;
        if (ahead !== null)
        {
            clearPlace(ahead.at, ahead.bytes, false, arena.homesEnd?.());
        }
        const unit = arena.holds ?? 0;
        // Its floor is not given, whoever wants it.
        const over = arena.overFloor?.() ?? Infinity;
        const wanted = unit > 0 ? Math.min(arena.wanted?.() ?? 0, over) : 0;
        if (wanted > 0)
        {
            heldAt = segmentStorage();
            const notOpenWas = counts.packNotOpen;
            takeLetGo();
            letGoEmpty(0);
            giveFree(gaveBack, wanted * unit);
            // Nothing changed since they were moved for nothing: not looked at again.
            const packMore = segmentStorage() !== spareRefusedAt
                && packPages(gaveBack, wanted * unit);
            packMore || coolFor(gaveBack, wanted * unit);
            const given = Math.floor((heldAt - segmentStorage()) / unit);
            if (given > 0)
            {
                counts.gaveForDemand += given;
                arena.gave?.(given);
            }
            // Short for want of a pack still opening is not none: asked again as it opens.
            wantWaitsForPack = given < wanted && counts.packNotOpen !== notOpenWas
                && nextPack !== null;
            spareRefusedAt = given < wanted && !wantWaitsForPack && !(packMore && given > 0)
                ? segmentStorage() : -1;
        }
        const run = unit > 0 ? arena.wantedRun?.() ?? null : null;
        if (run !== null)
        {
            answerRun(run);
        }
        if (unit > 0 && arena.spare !== undefined)
        {
            const heldMemory = heldThatStays();
            const stays = bytesThatStay();
            spareSaid = segmentStorage() === spareRefusedAt ? 0
                : Math.max(0, Math.floor((segmentStorage() - heldMemory - stays) / unit));
            arena.spare(spareSaid, Math.ceil(segmentStorage() / unit),
                Math.ceil(heldMemory / unit), Math.ceil(stays / unit));
        }
    };

    /**
     * The memory held, by the part of its names before the first '/': how many, their bytes, the
     * bytes they take as they lie, and the most those were.
     *
     * @type {Map<string, { holds: number, bytes: number, placedBytes: number, mostBytes: number }>}
     */
    const heldBy = new Map();
    /**
     * One held more, or less, its numbers below zero.
     *
     * @param {string} name @param {number} length @param {number} takes
     */
    const countHeld = (name, length, takes)=>{
        const space = name.slice(0, (name.indexOf('/') + 1 || name.length + 1) - 1);
        let one = heldBy.get(space);
        if (one === undefined)
        {
            one = { holds: 0, bytes: 0, placedBytes: 0, mostBytes: 0 };
            heldBy.set(space, one);
        }
        one.holds += takes > 0 ? 1 : -1;
        one.bytes += length;
        one.placedBytes += takes;
        one.mostBytes = Math.max(one.mostBytes, one.placedBytes);
    };

    /**
     * Record `id`'s body is at `segment` and `offset` from now on.
     *
     * @param {number} id @param {number} segment @param {number} offset @param {number} length
     * @param {boolean} same  the body it had, not a new one
     */
    const placeBody = (id, segment, offset, length, same)=>{
        cameBytes += length;
        const one = segmentAt(segment);
        roomChanged();
        leftRooms?.granted(one.base + offset, one.base + offset + grainsOf(length));
        // As it lies: a segment of its own is its pages whatever its length.
        const takes = one.buddy === null ? one.size : grainsOf(length);
        bodies.placed(id, length, takes, same);
        set(id, R_SEGMENT, segment);
        const flags = get(id, R_FLAGS);
        if ((flags & F_ONLY_COPY) === 0)
        {
            // One written anew over an only copy was not given back.
            leaveAlone(id);
        }
        else if ((flags & (F_NO_DISK | F_ON_DISK | F_HELD)) !== 0 || id >= aloneRoom.length
            || aloneRoom[id] !== takes)
        {
            countAlone(id, length);
        }
        set(id, R_OFFSET, placeWord(one.base + offset));
        (flags & F_HELD) !== 0 && countHeld(nameOf(id), length, takes);
        // A segment knows whose its bodies are: its blocks' owners, or its one.
        if (one.buddy === null)
        {
            one.owner = id;
        }
        else
        {
            buddyOf(segment).own(offset, id);
        }
    };

    /** @param {number} segment @param {number} offset @param {number} length */
    const giveRoom = (segment, offset, length)=>{
        const one = segments[segment];
        if (one === null)
        {
            return;
        }
        roomChanged();
        if (one.buddy === null)
        {
            // An own segment holds no body but this one: it goes with it, as
            // no other body could be placed in it.
            letGoSegment(segment);
            return;
        }
        const buddy = buddyOf(segment);
        if (leftRooms !== null)
        {
            const id = buddy.ownerOf(offset);
            leftRooms.left(one.base + offset, one.base + offset + grainsOf(length),
                id < 0 ? '' : nameOf(id));
        }
        buddy.give(offset, length);
        if (buddy.empty())
        {
            one.emptySince = tick();
        }
    };

    /**
     * Record `id`'s room given back. `placing`: its next body is placed right after, which counts
     * it from what it was, so nothing is counted twice at a put over a name's body.
     *
     * @param {number} id @param {boolean} [placing]
     */
    const giveBack = (id, placing = false)=>{
        giveUpOutgoing(id);
        if ((get(id, R_FLAGS) & F_HELD) !== 0)
        {
            const at = get(id, R_SEGMENT);
            countHeld(nameOf(id), -get(id, R_LENGTH), -(at >= 0 && segmentAt(at).buddy === null
                ? segmentAt(at).size : grainsOf(get(id, R_LENGTH))));
        }
        hotCount !== null && hotCount.leave(id, get(id, R_LENGTH));
        giveRoom(get(id, R_SEGMENT), offsetIn(id), get(id, R_LENGTH));
        set(id, R_SEGMENT, -1);
        if (!placing)
        {
            bodies.leave(id);
            leaveAlone(id);
        }
    };

    /** The records claimed, some whose claim ended since: another thread ends one as well. */
    const claimed = new Set();
    let claimsLooked = 64;
    /** @param {number} id */
    const noteClaim = id=>{
        claimed.add(id);
        if (claimed.size > claimsLooked)
        {
            claimsNow();
            claimsLooked = Math.max(64, claimed.size * 2);
        }
    };
    /** The claims held now, and how long the oldest has been, -1 for none. */
    const claimsNow = ()=>{
        const at = tick();
        let oldest = -1;
        for (const id of claimed)
        {
            if (stateOf(stateWordOf(id)) === CLAIMED)
            {
                oldest = Math.max(oldest, age(at, get(id, R_TICK)));
            }
            else
            {
                claimed.delete(id);
            }
        }
        return { claiming: claimed.size, oldest };
    };
    /**
     * The records whose room other threads gave up and the keeper has not taken back yet
     * (`takeLetGo`): counted in memory still, and no body. Looked at only, nothing taken.
     */
    const givenUp = ()=>{
        /** @type {number[]} */
        const ids = [];
        if (Atomics.load(header, H_LET_GO) === letGoSeen)
        {
            return ids;
        }
        for (let first = 0; first < header[H_COUNT]; first += 32)
        {
            for (let word = Atomics.load(words, index.letGoWordOf(first)); word !== 0;
                word &= word - 1)
            {
                const id = first + 31 - Math.clz32(word & -word);
                id < header[H_COUNT] && stateOf(stateWordOf(id)) === GONE && ids.push(id);
            }
        }
        return ids;
    };
    /** The count of reservations let go of (`H_LET_GO`) as the keeper last gave their room back. */
    let letGoSeen = 0;
    /**
     * The record a sweep's scan begins at: it looks at `SWEEP_PASS_RECORDS`
     * from there and resumes after the last it saw, so that the index is
     * walked over a few sweeps, not one.
     */
    let sweepAt = 0;

    /**
     * The room of every reservation let go of without a body, given back:
     * once the count of those moved since the last time, so a reserve after
     * an `abandon` finds the room it let go of, in a run that lets go of none
     * at the cost of one load.
     */
    const takeLetGo = ()=>{
        const count = Atomics.load(header, H_LET_GO);
        if (count === letGoSeen)
        {
            return;
        }
        letGoSeen = count;
        // Only the records a reader marked, not every record: the bit was
        // set before the count moved, so a count seen here has its bits.
        const records = header[H_COUNT];
        for (let first = 0; first < records; first += 32)
        {
            const at = index.letGoWordOf(first);
            for (let word = Atomics.load(words, at); word !== 0; word &= word - 1)
            {
                const bit = word & -word;
                const id = first + 31 - Math.clz32(bit);
                // The bit cleared first: a reader marking the record again
                // after this look is seen at the next.
                Atomics.and(words, at, ~bit);
                if (id >= records)
                {
                    continue;
                }
                const state = stateWordOf(id);
                if (stateOf(state) === GONE && get(id, R_SEGMENT) >= 0)
                {
                    giveBack(id);
                    counts.abandoned++;
                }
                else if (stateOf(state) === RETIRED && readersOf(state) === 0)
                {
                    takeRetired(id);
                }
            }
        }
    };

    /**
     * Takes reservation `id` back, its state `word` (writing, or retired
     * writing): its writer is taken for gone, what it would commit now fails,
     * the mark being no reservation's any more, and its room is given back.
     * False where the word moved meanwhile (the writer committed). The word
     * is the one its caller looked at: one loaded again here could be a body
     * committed and read since, which is no reservation to take back.
     *
     * @param {number} id @param {number} word
     */
    const takeBack = (id, word)=>{
        const writing = stateOf(word) === WRITING || stateOf(word) === CLAIMED;
        if (!writing && stateOf(word) !== RETIRED_WRITING)
        {
            throw new Error(`cache: record ${id} taken back from state ${stateOf(word)}, not a`
                + ` writer's`);
        }
        if (Atomics.compareExchange(words, recordAt(id) + R_STATE, word, stateWord(writing ? GONE
            : RETIRED))
            !== word)
        {
            return false;
        }
        if (writing)
        {
            // A claim has no room yet.
            if (get(id, R_SEGMENT) >= 0)
            {
                giveBack(id);
            }
            set(id, R_FLAGS, 0);
        }
        else
        {
            takeRetired(id);
        }
        // A wait on the name learns its making ended.
        index.committed();
        return true;
    };

    // --- disk ---------------------------------------------------------------

    /** @param {DiskFile} file */
    const closeFile = file=>{
        forgetAhead(file);
        try
        {
            file.close();
        }
        catch {
            counts.diskFailures++;
        }
    };

    const openNextPack = ()=>{
        if (disk !== null && !closed && nextPack === null && readyPack === null
            && nextPackNumber < MAX_PACKS)
        {
            const number = nextPackNumber++;
            const opener = disk;
            opening = number;
            packsChanged = true;
            // A disk that throws at once fails the same way as one whose
            // promise does: counted, and the body that wanted it stays.
            nextPack = Promise.resolve().then(()=>opener.open(packFile(number)))
                .then(opened=>{
                    const file = timedFile(opened, 'pack');
                    nextPack = null;
                    opening = -1;
                    openFailed = false;
                    // Opened after the keeper closed: let go of here, once, and
                    // removed where the disk can; the last index lists it, for
                    // the next run to let go of where this one did not.
                    if (closed)
                    {
                        closeFile(file);
                        Promise.resolve().then(()=>opener.remove?.(packFile(number)))
                            .catch(()=>{
                                counts.diskFailures++;
                            });
                        return file;
                    }
                    try
                    {
                        // A number no index names may still be a file a run
                        // left behind (a crash before it was listed): what it
                        // held is no one's.
                        file.truncate(0);
                    }
                    catch {
                        counts.diskFailures++;
                    }
                    readyPack = { number, file };
                    if (wantWaitsForPack)
                    {
                        answerDemand();
                    }
                    return file;
                }, e=>{
                    counts.diskFailures++;
                    nextPack = null;
                    opening = -1;
                    openFailed = true;
                    packsChanged = true;
                    // No pack to give through: said, not left standing.
                    if (wantWaitsForPack)
                    {
                        wantWaitsForPack = false;
                        spareRefusedAt = segmentStorage();
                        spareSaid = 0;
                        arena.spare?.(0);
                    }
                    throw e;
                });
            nextPack.catch(()=>{});
        }
    };

    /**
     * Packs a copy could not be read from in this run (the read threw, or an
     * only copy came back short): not compacted any more, as the same read
     * would fail at every sweep and hold up the packs behind it. A raise
     * still tries its own body there.
     *
     * @type {Set<number>}
     */
    const setAside = new Set();

    /** @param {number} number @param {number} bytes */
    const addLive = (number, bytes)=>{
        live.set(number, (live.get(number) ?? 0) + bytes);
    };

    /**
     * Bytes at the start of each pack its last flush covered: what the disk
     * holds of it for certain.
     *
     * @type {Map<number, number>}
     */
    const durable = new Map();

    /**
     * Flushes pack `number`: false where the disk failed, counted. A flush
     * that failed may have lost what the pack took since the one before, so
     * no body written there since is trusted to the disk: one memory holds
     * forgets its copy (written again when it goes cold or is saved), a cold
     * one goes (it can be made again: a cold only copy was flushed before it
     * left memory, and lies below), and one being raised is let go by the
     * raise. A pack written nothing since its last flush is not flushed
     * again: a sweep or a save flushes what it changed, not every file.
     *
     * @param {number} number
     */
    const flushPack = number=>{
        if (durable.get(number) === filled.get(number))
        {
            return true;
        }
        try
        {
            /** @type {DiskFile} */ (packs.get(number)).flush();
            durable.set(number, filled.get(number) ?? 0);
            heldOwed = true;
            stepped();
            return true;
        }
        catch {
            counts.diskFailures++;
        }
        const certain = durable.get(number) ?? 0;
        for (let id = 0; id < header[H_COUNT]; id++)
        {
            const flags = get(id, R_FLAGS);
            if (get(id, R_PACK) !== number || (flags & F_ON_DISK) === 0
                || get(id, R_PACK_OFFSET) + get(id, R_LENGTH) <= certain)
            {
                continue;
            }
            const state = stateOf(stateWordOf(id));
            if (get(id, R_SEGMENT) >= 0 || (state !== COLD && !mustStay(id, flags)))
            {
                forgetDisk(id, state !== RETIRED);
            }
            else if (state === COLD && !mustStay(id, flags))
            {
                drop(id, 'lost');
                counts.lostOnDisk++;
            }
        }
        return false;
    };

    /** @param {number} length */
    const pieceOf = length=>{
        const bytes = Math.min(length, IO_PIECE);
        if (ioScratchBytes < bytes)
        {
            const larger = Math.min(IO_PIECE, Math.max(bytes, ioScratchBytes * 2));
            const at = takeRange(larger);
            if (at < 0)
            {
                // No room for a piece: the disk is not written now, counted as it fails.
                return new Uint8Array(0);
            }
            if (ioScratchAt >= 0)
            {
                giveRange(ioScratchAt, ioScratchBytes);
            }
            ioScratchAt = at;
            ioScratchBytes = larger;
            settleControl();
        }
        return memoryAt(ioScratchAt, bytes);
    };
    /** Whether a view's memory is of a fixed length, as a host's disk takes. @param {Uint8Array} view */
    const fixedMemory = view=>{
        const buffer = /** @type {any} */ (view.buffer);
        return buffer.growable !== true && buffer.resizable !== true;
    };
    /**
     * What is written to a file is read from it again: a write cut short is written over.
     *
     * @param {DiskFile | undefined} file
     */
    const forgetAhead = file=>{
        if (readAhead.file === file)
        {
            readAhead.file = null;
            readAhead.have = 0;
        }
    };
    /**
     * `readFrom` for a body raised: bodies are asked for in much the order they were written,
     * so where a small one lies close after the last one raised, `READ_AHEAD_BYTES` from it are
     * read at once and those after it are copied from there. A program's 7,300 stored regions
     * of 400 bytes took as many reads of the disk.
     *
     * @param {DiskFile} file @param {number} at @param {Uint8Array} view
     */
    const readRaised = (file, at, view)=>{
        const { length } = view;
        const goesOn = readAhead.file === file && at >= readAhead.next
            && at - readAhead.next < READ_AHEAD_BYTES;
        const inside = readAhead.file === file && at >= readAhead.from
            && at + length <= readAhead.from + readAhead.have;
        if (!inside && goesOn && length <= READ_AHEAD_BYTES / 4)
        {
            if (readAhead.bytes.length === 0)
            {
                readAhead.bytes = new Uint8Array(READ_AHEAD_BYTES);
                settleControl();
            }
            readAhead.have = 0;
            readAhead.have = file.read(readAhead.bytes, { at });
            readAhead.from = at;
        }
        readAhead.next = at + length;
        if (readAhead.file !== file)
        {
            readAhead.file = file;
            readAhead.have = 0;
        }
        if (at >= readAhead.from && at + length <= readAhead.from + readAhead.have)
        {
            view.set(readAhead.bytes.subarray(at - readAhead.from, at - readAhead.from + length));
            return length;
        }
        return readFrom(file, at, view);
    };
    /**
     * Writes `view` to `file` at `at`: at once where its memory is fixed, in
     * pieces through the keeper's own otherwise. Whether all of it was.
     *
     * @param {DiskFile} file @param {number} at @param {Uint8Array} view
     */
    const writeTo = (file, at, view)=>{
        forgetAhead(file);
        if (fixedMemory(view))
        {
            const whole = file.write(view, { at }) === view.length;
            if (whole)
            {
                stepped();
            }
            return whole;
        }
        for (let done = 0; done < view.length;)
        {
            const piece = pieceOf(view.length - done);
            if (piece.length === 0)
            {
                return false;
            }
            piece.set(view.subarray(done, done + piece.length));
            if (file.write(piece, { at: at + done }) !== piece.length)
            {
                return false;
            }
            done += piece.length;
            stepped();
        }
        return true;
    };
    /**
     * Reads into `view` from `file` at `at`, as `writeTo` writes: the bytes read.
     *
     * @param {DiskFile} file @param {number} at @param {Uint8Array} view
     */
    const readFrom = (file, at, view)=>{
        if (fixedMemory(view))
        {
            return file.read(view, { at });
        }
        let done = 0;
        while (done < view.length)
        {
            const piece = pieceOf(view.length - done);
            if (piece.length === 0)
            {
                break;
            }
            const read = file.read(piece, { at: at + done });
            view.set(piece.subarray(0, read), done);
            done += read;
            if (read < piece.length)
            {
                break;
            }
        }
        return done;
    };
    /** The lanes of the sum of the bytes `copyTo` last copied. */
    const copied = newSum();
    /**
     * Copies `length` bytes of pack `from` at `fromAt` to `file` at `at`, a
     * piece at a time: true where all of them were written, `SOURCE_SHORT`
     * or `SOURCE_FAILED` where the pack read held fewer or threw, false where
     * the write did not take them. Their sum is `copied`'s.
     *
     * @param {DiskFile} file @param {number} at @param {DiskFile} from
     * @param {number} fromAt @param {number} length
     */
    const copyTo = (file, at, from, fromAt, length)=>{
        forgetAhead(file);
        beginSum(copied);
        for (let done = 0; done < length;)
        {
            const piece = pieceOf(length - done);
            if (piece.length === 0)
            {
                return false;
            }
            /** @type {number} */
            let read;
            try
            {
                read = from.read(piece, { at: fromAt + done });
            }
            catch {
                return SOURCE_FAILED;
            }
            if (read !== piece.length)
            {
                return SOURCE_SHORT;
            }
            addToSum(copied, piece);
            if (file.write(piece, { at: at + done }) !== piece.length)
            {
                return false;
            }
            done += piece.length;
        }
        return true;
    };

    /**
     * The kind of pack body `id` goes to: apart where it may not be let go of.
     *
     * @param {number} id
     */
    const kindOf = id=>(apart && mustStay(id, get(id, R_FLAGS)) ? APART : TOGETHER);
    /** The pack open for `shelf`, -1 for none. @param {number} shelf */
    const packOf = shelf=>(shelf === packKind ? pack : otherPack);
    /** Whether bodies go to pack `number` now. @param {number} number */
    const isOpen = number=>number === pack || number === otherPack;
    /** `pack` the one open for `shelf` from now on. @param {number} shelf */
    const turnTo = shelf=>{
        if (shelf !== packKind)
        {
            [pack, otherPack] = [otherPack, pack];
            packKind = shelf;
            packTop = filled.get(pack) ?? 0;
        }
    };
    /** What is left of the part of those that stay, whatever the others hold beside it. */
    const partRoom = ()=>{
        let bytes = apart ? packsOwn : Infinity;
        for (const number of apart ? stayPacks : [])
        {
            bytes -= filled.get(number) ?? 0;
        }
        return bytes;
    };
    /** The bytes those that stay may take of the disk now: any pack's, where they are not apart. */
    const stayRoom = ()=>Math.min(partRoom(), packsMost() - onDiskBytes);

    /**
     * The pack bodies go to with room for `length` more bytes at its top,
     * the next one opened ahead where this one has none: false, counted
     * (`packNotOpen`), where none is open yet. One that stays is refused past their part of it:
     * no pack given up would make it room. What moves from a pack (`moving`) is not, as that pack
     * goes for it.
     *
     * @param {number} length @param {number} shelf  the kind of pack
     * @param {boolean} [moving]
     */
    const packFor = (length, shelf, moving = false)=>{
        const most = packsMost();
        turnTo(shelf);
        if (shelf === APART && !moving && partRoom() < length)
        {
            counts.diskFull++;
            noWay = 'diskFull';
            partRefused = true;
            return false;
        }
        if (onDiskBytes + length > most && !(moving && shelf === APART))
        {
            counts.diskFull++;
            noWay = 'diskFull';
            // Room is made as for a write the disk refused, else the oldest bodies keep the
            // disk and every newer one is lost. None makes room for a body past the whole bound.
            refused ||= length <= most;
            return false;
        }
        if (pack >= 0 && packTop + length <= packBytes)
        {
            return true;
        }
        // Past the packs a run reads back, the disk is full: an index of
        // more would not be read (`openNextPack` opens none).
        if (readyPack === null)
        {
            openNextPack();
            // The next pack is opened as this one is taken, but its open ends on a turn
            // of the loop, which a burst of writes on the keeper's thread does not give
            // (a page-out of many, synchronous): this one takes the bytes past its size,
            // as far as an offset reaches, so a write never meets no pack open once one
            // was. Refused only before any was, or past that.
            if (pack >= 0 && packTop + length <= MOST_PACK_BYTES)
            {
                return true;
            }
            counts.packNotOpen++;
            noWay = 'notOpen';
            return false;
        }
        pack = readyPack.number;
        packs.set(pack, readyPack.file);
        fill(pack, 0);
        durable.set(pack, 0);
        live.set(pack, 0);
        packTop = 0;
        packsTaken++;
        shelf === APART && stayPacks.add(pack);
        readyPack = null;
        openNextPack();
        return true;
    };

    /**
     * Bodies past a sweep's part (`COOL_PASS_BYTES`) on their way to the
     * disk a part at a time, by record: the room each has in its pack, taken
     * whole at the first part and counted live there meanwhile, and how much
     * of it is written. A committed body does not change while it is hot,
     * so its parts are read where it lies while it is read; the copy is the
     * body's only once all of it is written. Anything that could change the
     * body first - written anew, dropped, its room given back, no longer hot
     * - leaves the room dead on the disk.
     *
     * @type {Map<number, { pack: number, at: number, done: number, segment: number, offset: number,
     *     length: number, lanes: Int32Array }>}
     */
    const outgoing = new Map();

    /**
     * Whether record `id`'s body is one the disk should have: a disk to go
     * to, a body with no copy there yet, not kept off it and not dropped.
     *
     * @param {number} id
     */
    const wantsDisk = id=>disk !== null
        && (get(id, R_FLAGS) & (F_NO_DISK | F_ON_DISK | F_DROP)) === 0;

    /**
     * Whether record `id`'s body only waits for a pack to open, no disk having refused it: it
     * stays in memory till then, though it can be made again.
     *
     * @param {number} id
     */
    const awaitsPack = id=>{
        const open = packOf(kindOf(id));
        return readyPack === null && nextPack !== null && !openFailed && wantsDisk(id)
            && (open < 0 || (filled.get(open) ?? 0) + get(id, R_LENGTH) > MOST_PACK_BYTES);
    };
    /** Why record `id`'s body, out of memory now, is not on the disk. @param {number} id */
    const whyNotOut = id=>(wantsDisk(id) ? noWay : 'noDisk');
    /** The disk holds record `id`'s body of `length` now. @param {number} id @param {number} length */
    const copyWritten = (id, length)=>{
        set(id, R_FLAGS, get(id, R_FLAGS) | F_ON_DISK);
        owe(id);
        counts.written++;
        counts.writtenBytes += length;
        bodies.written(id);
        countAlone(id);
    };
    /** The disk refused a write: counted, and room made on it at the next sweep. */
    const writeRefused = ()=>{
        counts.diskFailures++;
        noWay = 'refused';
        refused = true;
    };

    /** Record `id`'s way to the disk, where it had one, given up: its room dead. @param {number} id */
    const giveUpOutgoing = id=>{
        const outgoingNow = outgoing.get(id);
        if (outgoingNow === undefined)
        {
            return;
        }
        outgoing.delete(id);
        addLive(outgoingNow.pack, -outgoingNow.length);
        counts.deadDiskBytes += outgoingNow.length;
    };

    /**
     * Writes up to `most` more bytes of record `id`'s body to the disk, its
     * way there begun where it had none: the bytes written. Its copy is the
     * body's once the last are (`F_ON_DISK`). `state`: the body's, HOT for a
     * sweep's part, MOVING for one held to cool now.
     *
     * @param {number} id @param {number} most @param {number} state
     */
    const writeOutPart = (id, most, state)=>{
        const segment = get(id, R_SEGMENT);
        const offset = bodyAt(id);
        const length = get(id, R_LENGTH);
        let outgoingNow = outgoing.get(id);
        // One rule to begin a way and to go on with it: the body still wants
        // the disk, and is the one the way began with.
        const wanted = wantsDisk(id) && stateOf(stateWordOf(id)) === state;
        if (outgoingNow !== undefined && (!wanted || outgoingNow.segment !== segment
            || outgoingNow.offset !== offset || outgoingNow.length !== length))
        {
            giveUpOutgoing(id);
            outgoingNow = undefined;
        }
        if (outgoingNow === undefined)
        {
            if (!wanted || !packFor(length, kindOf(id)))
            {
                return 0;
            }
            outgoingNow = { pack, at: packTop, done: 0, segment, offset, length,
                lanes: newSum() };
            packTop += length;
            fill(pack, Math.max(packTop, filled.get(pack) ?? 0));
            addLive(pack, length);
            outgoing.set(id, outgoingNow);
        }
        const lacks = length - outgoingNow.done;
        // Whole steps of its sum, but for the last part.
        const part = most >= lacks ? lacks
            : Math.min(lacks, Math.max(SUM_STEP, most - most % SUM_STEP));
        const bytes = memoryAt(offset + outgoingNow.done, part);
        // Its room was counted with the pack's bytes at once: a flush since it began made the
        // disk sure of that room, not of what is written there now.
        const to = outgoingNow.at + outgoingNow.done;
        if ((durable.get(outgoingNow.pack) ?? 0) > to)
        {
            durable.set(outgoingNow.pack, to);
        }
        try
        {
            if (!writeTo(/** @type {DiskFile} */ (packs.get(outgoingNow.pack)),
                outgoingNow.at + outgoingNow.done, bytes))
            {
                throw new Error('cut short');
            }
        }
        catch {
            writeRefused();
            giveUpOutgoing(id);
            return 0;
        }
        addToSum(outgoingNow.lanes, bytes);
        outgoingNow.done += part;
        if (outgoingNow.done === length)
        {
            outgoing.delete(id);
            set(id, R_PACK, outgoingNow.pack);
            set(id, R_PACK_OFFSET, outgoingNow.at);
            setSum(id, endSum(outgoingNow.lanes, length));
            copyWritten(id, length);
        }
        return part;
    };

    /**
     * Appends a body of `length` bytes to the pack bodies go to, flushed
     * where asked: from `view`, or from pack `from` at `fromAt`. Where it
     * wrote them (in `pack`), or `NOT_YET` where the next pack is not open
     * yet, `REFUSED` where the disk failed, counted, and `SOURCE_SHORT` or
     * `SOURCE_FAILED` where the pack copied from held less or threw. Where it
     * wrote them only once they are all written: a body cut short is no
     * body, and the next is written over it.
     *
     * @param {number} length @param {number} shelf  the kind of pack it goes to
     * @param {boolean} flush @param {Uint8Array | null} view
     * @param {DiskFile | null} [from] @param {number} [fromAt] @param {boolean} [moving]
     */
    const append = (length, shelf, flush, view, from = null, fromAt = 0, moving = false)=>{
        if (!packFor(length, shelf, moving))
        {
            return NOT_YET;
        }
        const file = /** @type {DiskFile} */ (packs.get(pack));
        try
        {
            // A disk that wrote less than asked holds no body: what it wrote is
            // written over by the next one.
            const written = view !== null ? writeTo(file, packTop, view)
                : copyTo(file, packTop, /** @type {DiskFile} */ (from), fromAt, length);
            if (written === SOURCE_SHORT || written === SOURCE_FAILED)
            {
                return written;
            }
            if (written !== true)
            {
                writeRefused();
                return REFUSED;
            }
        }
        catch {
            writeRefused();
            return REFUSED;
        }
        const at = packTop;
        packTop += length;
        fill(pack, Math.max(packTop, filled.get(pack) ?? 0));
        if (flush && !flushPack(pack))
        {
            noWay = 'refused';
            refused = true;
            return REFUSED;
        }
        return at;
    };

    /**
     * The sum of record `id`'s body, written now: none for one no index names.
     *
     * @param {number} id @param {Uint8Array} bytes
     */
    const noteSum = (id, bytes)=>{
        (get(id, R_FLAGS) & F_THIS_RUN) === 0 && setSum(id, bodySum(bytes));
    };
    /**
     * Writes a hot body to the disk: true where the disk holds it now. An only
     * copy the next run is to have is flushed, as it may leave memory next, unless the caller
     * flushes the pack itself before anything trusts the copy (`save`).
     *
     * @param {number} id @param {boolean} [flush]
     */
    const writeOut = (id, flush = isKept(get(id, R_FLAGS)))=>{
        if (!wantsDisk(id))
        {
            return (get(id, R_FLAGS) & F_ON_DISK) !== 0;
        }
        if (outgoing.has(id))
        {
            // On its way a part at a time: that way finished, not another begun.
            writeOutPart(id, Infinity, stateOf(stateWordOf(id)));
            return (get(id, R_FLAGS) & F_ON_DISK) !== 0
                && (!flush || flushPack(get(id, R_PACK)));
        }
        const length = get(id, R_LENGTH);
        const bytes = memoryAt(bodyAt(id), length);
        const at = append(length, kindOf(id), flush, bytes);
        if (at < 0)
        {
            return false;
        }
        set(id, R_PACK, pack);
        set(id, R_PACK_OFFSET, at);
        noteSum(id, bytes);
        addLive(pack, length);
        copyWritten(id, length);
        return true;
    };

    /**
     * The disk's copy of a body is no longer its: dead bytes in its pack.
     *
     * @param {number} id
     * @param {boolean} [hasName]  whether its name leads to it: a record retired is no name's
     * @param {Parameters<typeof bodies.copyGone>[1]} [door]  how it went, for the writes unread
     */
    const forgetDisk = (id, hasName = true, door = 'other')=>{
        let copyLost = false;
        if (get(id, R_FLAGS) & F_ON_DISK)
        {
            counts.deadDiskBytes += get(id, R_LENGTH);
            addLive(get(id, R_PACK), -get(id, R_LENGTH));
            bodies.copyGone(id, door);
            copyLost = true;
            if (hasName)
            {
                owe(id);
            }
        }
        set(id, R_FLAGS, get(id, R_FLAGS) & ~(F_ON_DISK | F_DOUBT));
        set(id, R_PACK, -1);
        // A body that had no copy there is counted as it was: nothing asked at each put.
        copyLost && countAlone(id);
    };

    /**
     * Lets go of pack `number`, which no record leads to and no index on the
     * disk names an only copy in: removed where the disk can (opened or not),
     * else cut to nothing and flushed. Out of what is written to at once; it
     * stays `going`, listed, and its bytes counted on the disk until that is
     * done, as its file still holds them; a disk that fails is counted, the
     * file left to the next run.
     *
     * @param {number} number
     */
    const removePack = number=>{
        const file = packs.get(number);
        const remover = disk;
        /** What its file held as this run knew it: reclaimed once the file is gone. */
        const bytes = filled.get(number) ?? 0;
        packs.delete(number);
        live.delete(number);
        durable.delete(number);
        setAside.delete(number);
        if (number === pack)
        {
            pack = -1;
        }
        else if (number === otherPack)
        {
            otherPack = -1;
        }
        counts.packsRemoved++;
        going.add(number);
        /** The file is gone, or holds nothing: the next save need not list it. */
        const gone = ()=>{
            going.delete(number);
            unfill(number);
            packsChanged = true;
            counts.reclaimedBytes += bytes;
        };
        if (remover?.remove === undefined)
        {
            const cut = /** @type {DiskFile} */ (file);
            try
            {
                // Flushed: a cut a crash undid would leave the bytes in a file no index lists.
                cut.truncate(0);
                cut.flush();
                gone();
            }
            catch {
                counts.diskFailures++;
            }
            closeFile(cut);
            return;
        }
        // A handle open on a file keeps it on OPFS: closed first.
        if (file !== undefined)
        {
            closeFile(file);
        }
        Promise.resolve().then(()=>remover.remove?.(packFile(number))).then(gone, ()=>{
            counts.diskFailures++;
        });
    };

    // --- moves --------------------------------------------------------------

    /**
     * Takes a hot body no one reads out of its segment: to the disk where it
     * goes there, away where it can be made again. False where it is read,
     * or is the only copy and the disk cannot take it now.
     *
     * @param {number} id
     */
    const cool = id=>startCooling(id) && finishCooling(id);

    /**
     * The first half of `cool`, for many bodies before any finishes: the
     * body held (HOT to MOVING, which no reader enters) and its copy written
     * where the disk lacks one, not flushed; or, asked away, gone now. False
     * where it is read. `together`: a small one is gathered (`gather`), its copy written by the
     * caller's `writeGathered` before it finishes.
     *
     * @param {number} id @param {boolean} [together]
     */
    const startCooling = (id, together = false)=>{
        if (Atomics.compareExchange(words, recordAt(id) + R_STATE, stateWord(HOT),
            stateWord(MOVING))
            !== stateWord(HOT))
        {
            return false;
        }
        // Asked away while it was read: it goes now, not to the disk.
        if ((get(id, R_FLAGS) & F_DROP) !== 0)
        {
            giveBack(id);
            forgetDisk(id, true, 'dropped');
            set(id, R_FLAGS, 0);
            store(id, GONE);
            wentFor('asked');
            return true;
        }
        if ((get(id, R_FLAGS) & F_ON_DISK) === 0)
        {
            // A way to the disk begun goes on where it is, not again from the start.
            if (outgoing.has(id))
            {
                writeOutPart(id, Infinity, MOVING);
            }
            if (together && refused)
            {
                // As refused ones go, not asked for one by one: a sweep makes room first.
                return true;
            }
            if (together && get(id, R_LENGTH) <= GATHERED_MOST && wantsDisk(id))
            {
                gather(id, get(id, R_LENGTH));
            }
            else if ((get(id, R_FLAGS) & F_ON_DISK) === 0)
            {
                writeOut(id, false);
            }
        }
        return true;
    };

    /**
     * The second half: the pack of an only copy the next run is to have flushed, once for every
     * body a cool wrote there (a pack flushed since is not flushed again), then the
     * body out of memory - cold, or gone where it can be made again; an only
     * copy the disk does not hold, and a body whose pack is still opening, is hot again, and
     * the answer false. So is an `idle` one the disk refused while room may be made there: the
     * sweep that found it idle makes it next, and one after it writes the body.
     *
     * @param {number} id @param {boolean} [idle]  no room is wanted now
     */
    const finishCooling = (id, idle = false)=>{
        if (stateOf(stateWordOf(id)) === GONE)
        {
            return true;
        }
        const stays = mustStay(id, get(id, R_FLAGS));
        if (isKept(get(id, R_FLAGS)) && (get(id, R_FLAGS) & F_ON_DISK) !== 0)
        {
            // A flush that fails forgets the copies it may have lost.
            flushPack(get(id, R_PACK));
        }
        const onDisk = (get(id, R_FLAGS) & F_ON_DISK) !== 0;
        if (!onDisk && (stays || awaitsPack(id)
            || (idle && refused && !packsKept && wantsDisk(id))))
        {
            store(id, HOT);
            return false;
        }
        giveBack(id);
        if (onDisk)
        {
            store(id, COLD);
            counts.cooled++;
        }
        else
        {
            wentFor(whyNotOut(id));
            store(id, GONE);
        }
        return true;
    };

    /**
     * Whether record `id`'s name begins with `prefix`, compared where the
     * name lies.
     *
     * @param {number} id @param {string} prefix
     */
    const namedUnder = (id, prefix)=>{
        const at = nameAt(id);
        if (get(id, R_NAME_LENGTH) < prefix.length)
        {
            return false;
        }
        for (let i = 0; i < prefix.length; i++)
        {
            if (names[at + i] !== prefix.charCodeAt(i))
            {
                return false;
            }
        }
        return true;
    };

    /** The bound (`hotMost`) record `id`'s name lies under, or null. @param {number} id */
    const boundUnder = id=>{
        for (let i = 0; i < hotBounds.length; i++)
        {
            if (namedUnder(id, hotBounds[i].prefix))
            {
                return hotBounds[i];
            }
        }
        return null;
    };
    /** Record `id`'s body, placed now, counted in its name's bound. @param {number} id */
    const countHot = id=>{
        const bound = boundUnder(id);
        bound !== null && hotCount?.count(id, bound, get(id, R_LENGTH));
    };
    /** @param {number} id */
    const tickOf = id=>get(id, R_TICK);
    /** @param {number} since */
    const ageNow = since=>age(tick(), since);
    /** A pack bodies go to with `FLUSH_BYTES` written since its last flush, -1 for none. */
    const flushDue = ()=>{
        const due = (/** @type {number} */ number)=>number >= 0
            && (filled.get(number) ?? 0) - (durable.get(number) ?? 0) >= FLUSH_BYTES;
        return due(pack) ? pack : due(otherPack) ? otherPack : -1;
    };
    /**
     * Body `id` out of memory for its bound: a part of it written where `most` bytes are fewer
     * than it lacks on the disk, and it goes at a later put. One the disk should have goes only
     * once it is there, or where the disk refused it and it can be made again; not for a pack
     * that is not open yet. The bytes written.
     *
     * @param {import('./hot-bounds.js').HotBound} bound @param {number} id @param {number} most
     */
    const coolForBound = (bound, id, most)=>{
        let wrote = 0;
        let lost = false;
        const length = get(id, R_LENGTH);
        if (wantsDisk(id))
        {
            const lacks = length - (outgoing.get(id)?.done ?? 0);
            const refusals = counts.diskFull + counts.diskFailures;
            if (most > 0 && !refused)
            {
                wrote = lacks > most ? writeOutPart(id, most, HOT)
                    : writeOut(id, false) ? lacks : 0;
                if (strict && flushDue() >= 0)
                {
                    flushPack(flushDue());
                }
            }
            if ((get(id, R_FLAGS) & F_ON_DISK) === 0)
            {
                lost = refused || refusals !== counts.diskFull + counts.diskFailures;
                if (!lost)
                {
                    bound.writing = wrote > 0 ? id : bound.writing;
                    return wrote;
                }
            }
        }
        // Where the disk refused it, held and finished with no second write asked of it.
        const gone = lost ? Atomics.compareExchange(words, recordAt(id) + R_STATE,
            stateWord(HOT), stateWord(MOVING)) === stateWord(HOT) && finishCooling(id) : cool(id);
        if (gone)
        {
            bound.cooled++;
            bound.cooledBytes += length;
            bound.dropped += lost ? 1 : 0;
        }
        return wrote;
    };
    /**
     * Room in `bound` for `coming` bytes: the least recently read of its bodies out of memory
     * until it holds them, writing `most` bytes at most. One read, written or an only copy with
     * no disk is passed by, and the bound with it: nothing is refused or waited for.
     *
     * @param {import('./hot-bounds.js').HotBound | null} bound @param {number} coming
     * @param {number} spare  never this record
     * @param {number} [most]
     * @returns {number}  the bytes written
     */
    const holdBound = (bound, coming, spare, most = BOUND_WRITE_BYTES)=>{
        if (bound === null || hotCount === null)
        {
            return 0;
        }
        // What is read from now on is stamped now, not with the last sweep's tick: a body put
        // since that sweep and read would look older than one never read.
        Atomics.store(header, H_TICK, tick());
        if (bound.hot + coming <= bound.most)
        {
            return 0;
        }
        const began = beginHold();
        let wrote = 0;
        const begun = bound.writing;
        if (begun >= 0)
        {
            bound.writing = -1;
            if (outgoing.has(begun) && hotCount.boundOf(begun) === bound
                && canLeave(begun, spare))
            {
                wrote += coolForBound(bound, begun, most);
            }
        }
        for (let listed = false; bound.hot + coming > bound.most;)
        {
            const id = hotCount.next(bound, tickOf);
            if (id >= 0)
            {
                if (canLeave(id, spare) && stateOf(stateWordOf(id)) === HOT)
                {
                    wrote += coolForBound(bound, id, most - wrote);
                }
            }
            else if (listed)
            {
                break;
            }
            else
            {
                hotCount.list(bound, tickOf, ageNow);
                listed = true;
            }
        }
        noteHold('bound', began);
        return wrote;
    };
    /**
     * `holdBound` for a reserve of `name`, before its body is placed: what the name has in
     * memory now goes as the new one comes, unless it is read.
     *
     * @param {string} name @param {number} length
     */
    const holdBoundOf = (name, length)=>{
        const bound = hotBounds.find(one=>name.startsWith(one.prefix)) ?? null;
        if (bound !== null)
        {
            takeLetGo();
            const id = index.find(name);
            const goes = id >= 0 && stateWordOf(id) === stateWord(HOT);
            holdBound(bound, length - (goes ? get(id, R_LENGTH) : 0), id);
        }
    };

    /**
     * Takes record `id`'s body away: false where it is written now, marked to
     * go once committed (`F_DROP`), or read now, its name leading to no body
     * from now on and its room going when its last reader leaves.
     *
     * @param {number} id @param {keyof typeof goneWhy} [why]  what it is counted under
     */
    const drop = (id, why = 'asked')=>{
        const word = stateWordOf(id);
        const state = stateOf(word);
        if (state === WRITING || state === CLAIMED)
        {
            // The body being written was made from what the drop says is old.
            set(id, R_FLAGS, get(id, R_FLAGS) | F_DROP);
            return false;
        }
        if (state === HOT)
        {
            if (Atomics.compareExchange(words, recordAt(id) + R_STATE, stateWord(HOT),
                stateWord(MOVING)) !== stateWord(HOT))
            {
                return dropRead(id);
            }
            giveBack(id);
        }
        else if (state !== COLD)
        {
            return state === GONE;
        }
        forgetDisk(id, true, why === 'evicted' || why === 'old' ? why : 'dropped');
        set(id, R_FLAGS, 0);
        store(id, GONE);
        wentFor(why);
        return true;
    };

    /**
     * Takes away record `id`'s body, which is read now: its name leads to a
     * record of no body from now on, as a name written anew leads to its new
     * one, so no reader finds the body again, the next save says the name
     * gone, and its copy on the disk is dead now. The readers inside finish;
     * the last to leave lets its room go (`RETIRED`). Where the records are
     * full the body is only marked (`F_DROP`), and goes at the sweep after
     * its readers leave. False where its readers are still in it.
     *
     * @param {number} id
     */
    const dropRead = id=>{
        giveUpOutgoing(id);
        forgetDisk(id, false, 'dropped');
        if (replaceRecord(id) < 0)
        {
            set(id, R_FLAGS, get(id, R_FLAGS) | F_DROP);
            counts.dropMarked++;
            return false;
        }
        wentFor('asked');
        if (stateWordOf(id) === stateWord(GONE))
        {
            return true;
        }
        counts.droppedRead++;
        return false;
    };

    /**
     * Brings cold record `id` back into a segment: true where it is hot
     * there now. Refused for room, why is said into `place` as a reserve's
     * is (`P_ID`, negated), the body cold as it was.
     *
     * @param {number} id @param {Int32Array} [place]
     */
    const raiseRecord = (id, place)=>{
        const length = get(id, R_LENGTH);
        // Saved by a run of a larger budget: no segment of this one holds it.
        if (!fits(length))
        {
            counts.raiseFailed++;
            return place !== undefined && refusal(place, REFUSED_LARGE);
        }
        const diskWas = counts.diskFull + counts.diskFailures;
        const notOpenWas = counts.packNotOpen;
        const heldWas = rangesRefused;
        hotCount !== null && holdBound(boundUnder(id), length, id);
        store(id, MOVING);
        const made = room(length);
        const found = made < 0 ? roomPast(id, length, 0) : made;
        const segment = segmentOf(found);
        const offset = offsetOf(found);
        if ((get(id, R_FLAGS) & F_ON_DISK) === 0)
        {
            // A flush failed while room was made, and its copy with it.
            if (found >= 0)
            {
                giveRoom(segment, offset, length);
            }
            set(id, R_FLAGS, 0);
            store(id, GONE);
            counts.lostOnDisk++;
            counts.raiseFailed++;
            return false;
        }
        if (found < 0)
        {
            store(id, COLD);
            counts.raiseFailed++;
            return place !== undefined && refusedFor(place, diskWas, notOpenWas, heldWas, id);
        }
        const one = segmentAt(segment);
        leftRooms?.granted(one.base + offset, one.base + offset + grainsOf(length));
        /** Bytes read, -1 where the disk threw. */
        let read = -1;
        try
        {
            read = readRaised(/** @type {DiskFile} */ (packs.get(get(id, R_PACK))), get(id, R_PACK_OFFSET),
                memoryAt(one.base + offset, length));
        }
        catch {
            // A disk that threw: counted below.
        }
        if (read === length && !bodyWhole(id, memoryAt(one.base + offset, length)))
        {
            // Lost in a power cut: as a pack that holds less than the index says.
            read = 0;
        }
        if (read !== length)
        {
            giveRoom(segment, offset, length);
            counts.raiseFailed++;
            if (read >= 0 && (get(id, R_FLAGS) & F_ONLY_COPY) === 0)
            {
                // The pack holds less than the index says (cut, or removed in
                // the origin): the body is not on the disk any more.
                forgetDisk(id);
                set(id, R_FLAGS, 0);
                store(id, GONE);
                counts.lostOnDisk++;
                return false;
            }
            counts.diskFailures++;
            setAside.add(get(id, R_PACK));
            store(id, COLD);
            return false;
        }
        placeBody(id, segment, offset, length, true);
        hotCount !== null && countHot(id);
        // Brought back now: not taken for idle since the last sweep.
        const at = tick();
        const was = get(id, R_TICK);
        // A body an earlier run left has no tick of this one yet.
        bodies.broughtBack(id, was === 0 ? -1 : age(at, was));
        set(id, R_TICK, at);
        store(id, HOT);
        counts.raised++;
        return true;
    };

    // --- pages put out from where they lie ------------------------------------

    /** The flags a page put out may ask for: the disk for this run only. */
    const PAGE_FLAGS = F_THIS_RUN;

    /**
     * Record `id`'s body, whatever it was, made no body's: given back where
     * it lies in a segment no one reads, or the name led to a new record
     * where it is read or written (the old one theirs until they leave), its
     * disk copy forgotten. The record to write the name's next body in, or -1
     * where the index has no room for a new one.
     *
     * @param {number} id
     */
    const emptyRecord = id=>{
        giveUpOutgoing(id);
        const state = stateOf(stateWordOf(id));
        if (state === GONE && get(id, R_SEGMENT) >= 0)
        {
            giveBack(id);
            counts.abandoned++;
        }
        else if (state === HOT && Atomics.compareExchange(words, recordAt(id) + R_STATE,
            stateWord(HOT), stateWord(MOVING)) === stateWord(HOT))
        {
            giveBack(id);
        }
        else if (state !== GONE && state !== COLD)
        {
            const fresh = replaceRecord(id);
            if (fresh < 0)
            {
                return -1;
            }
            counts.replaced++;
            id = fresh;
        }
        forgetDisk(id, true, 'anew');
        return id;
    };

    /** Whether `views[first]` to `views[last - 1]` lie one after another in one memory. @param {Uint8Array[]} views @param {number} first @param {number} last */
    const together = (views, first, last)=>{
        for (let i = first + 1; i < last; i++)
        {
            if (views[i].buffer !== views[first].buffer
                || views[i].byteOffset !== views[i - 1].byteOffset + views[i - 1].length)
            {
                return false;
            }
        }
        return true;
    };

    /**
     * Pages put out from where they lie (`evict`): the bytes of each of
     * `views` written to the disk as the cold body of the name beside it, in
     * memory the keeper does not place (a machine's RAM), so that the caller
     * may use that memory for something else once it is out. Pages that
     * arrive together are written together: as many as the keeper's piece
     * holds go in one write, from where they lie where they lie one after
     * another. A page is its name's only once all of it is written, and only
     * then is the name's earlier body no longer its; so a page not out leaves
     * the name as it was. The pages out, from the first: the rest are not,
     * the index having no room for a name or the disk not taking them now (a
     * pack not open yet, asked again once `ready`; a disk that failed,
     * counted), and are asked again on their own, nothing written twice.
     *
     * @param {string[]} pageNames @param {Uint8Array[]} views @param {number} flags
     */
    const putOut = (pageNames, views, flags)=>{
        checkFlags(flags);
        if ((flags & ~PAGE_FLAGS) !== 0)
        {
            throw new RangeError(`cache: a page put out asks for ${flags}: only disk 'run'`);
        }
        if (pageNames.length !== views.length)
        {
            throw new RangeError('cache: pages put out need a name each');
        }
        for (let i = 0; i < views.length; i++)
        {
            checkName(pageNames[i]);
            if (!(views[i] instanceof Uint8Array) || views[i].length === 0)
            {
                throw new RangeError(`cache: the page ${pageNames[i]} is no bytes`);
            }
        }
        // Two pages of one name in a batch: which is the name's would be the order's.
        if (new Set(pageNames).size !== pageNames.length)
        {
            throw new RangeError('cache: a name twice in the pages put out');
        }
        if (disk === null)
        {
            return 0;
        }
        const shelf = apart ? APART : TOGETHER;
        let out = 0;
        while (out < views.length)
        {
            turnTo(shelf);
            // As many as one piece holds, the pack they go to and the disk's bound:
            // what is left of the open pack where the first page fits there (the
            // next may not be open yet), else a whole one; a page past any alone,
            // which `packFor` refuses where the disk has no room for it.
            const first = out;
            let last = first + 1;
            let bytes = views[first].length;
            const bound = Math.min(IO_PIECE, stayRoom(),
                pack >= 0 && packTop + bytes <= packBytes ? packBytes - packTop : packBytes);
            while (last < views.length && bytes + views[last].length <= bound)
            {
                bytes += views[last++].length;
            }
            let from = views[first];
            if (last - first > 1 && together(views, first, last))
            {
                from = new Uint8Array(from.buffer, from.byteOffset, bytes);
            }
            else if (last - first > 1)
            {
                from = pieceOf(bytes);
                if (from.length < bytes)
                {
                    counts.diskFailures++;
                    break;
                }
                for (let i = first, at = 0; i < last; at += views[i++].length)
                {
                    from.set(views[i], at);
                }
            }
            // A write cut short or not made leaves nothing: the next is written over it.
            const at = append(bytes, shelf, false, from);
            if (at < 0)
            {
                break;
            }
            for (let i = first, offset = at; i < last; offset += views[i++].length)
            {
                const found = recordOf(pageNames[i]);
                const id = found < 0 ? -1 : emptyRecord(found);
                if (id < 0)
                {
                    // Written for a name the index has no room for: dead, as the rest of the write.
                    counts.refusedRoom++;
                    for (let rest = i; rest < last; rest++)
                    {
                        counts.deadDiskBytes += views[rest].length;
                    }
                    index.committed();
                    return out;
                }
                set(id, R_SEGMENT, -1);
                set(id, R_LENGTH, views[i].length);
                set(id, R_PACK, pack);
                set(id, R_PACK_OFFSET, offset);
                // The only copy, and on the disk: never let go of for room or age.
                set(id, R_FLAGS, flags | F_ONLY_COPY | F_ON_DISK);
                set(id, R_TICK, tick());
                addLive(pack, views[i].length);
                owe(id);
                bodies.anew(id);
                store(id, COLD);
                bodies.written(id);
                counts.pagesOut++;
                counts.pagesOutBytes += views[i].length;
                out++;
            }
            index.committed();
        }
        return out;
    };

    /**
     * `name`'s body read into `view`, wherever the body lies: from the disk
     * where it is cold, from its segment where it is hot. True where `view`
     * holds it now; false where the name has no body, or the disk could not
     * give it back (counted, as a raise is). The body stays where it is.
     *
     * @param {string} name @param {Uint8Array} view
     */
    const readInto = (name, view)=>{
        checkName(name);
        const id = index.find(name);
        if (id < 0)
        {
            return false;
        }
        const state = stateOf(stateWordOf(id));
        if (state !== COLD && state !== HOT)
        {
            return false;
        }
        const length = get(id, R_LENGTH);
        if (!(view instanceof Uint8Array) || view.length !== length)
        {
            throw new RangeError(`cache: ${name} is ${length} bytes, not ${view?.length}`);
        }
        if (state === HOT)
        {
            // Committed and read in place by anyone: the keeper's thread reads it too.
            view.set(memoryAt(bodyAt(id), length));
            counts.pagesIn++;
            return true;
        }
        if ((get(id, R_FLAGS) & F_ON_DISK) === 0)
        {
            return false;
        }
        let read = -1;
        try
        {
            read = readFrom(/** @type {DiskFile} */ (packs.get(get(id, R_PACK))),
                get(id, R_PACK_OFFSET), view);
        }
        catch {
            // A disk that threw: counted below.
        }
        if (read === length && !bodyWhole(id, view))
        {
            view.fill(0);
            counts.raiseFailed++;
            if ((get(id, R_FLAGS) & F_ONLY_COPY) === 0)
            {
                drop(id, 'lost');
                counts.lostOnDisk++;
            }
            return false;
        }
        if (read !== length)
        {
            counts.raiseFailed++;
            counts.diskFailures++;
            setAside.add(get(id, R_PACK));
            return false;
        }
        bodies.readThere(id);
        counts.pagesIn++;
        return true;
    };

    // --- the page file ------------------------------------------------------

    /** @type {ReturnType<typeof createPageFile> | null} */
    let pages = null;
    /** @type {Promise<ReturnType<typeof createPageFile> | null> | null} */
    let pagesOpening = null;
    /** The bound the frames and the packs share: the one given, or less where the disk's room is. */
    let diskMost = diskBytes;
    /** The packs' own, beside all the frames were promised: 0 where the disk has no such room. */
    let packsOwn = 0;
    /** No pack could give its bytes up: not looked for again until a sweep. */
    let packsKept = false;
    /**
     * The packs' bytes at most: their own, or what the frames leave of the bound both share,
     * lent to the packs till the frames come for it.
     */
    const packsMost = ()=>(pages === null ? diskMost
        : Math.max(packsOwn, diskMost - Math.max(pages.bytes(), diskCharged())));
    /**
     * Pack `number`, no body's in it any more, cut to nothing at once: whether it was.
     *
     * @param {number} number
     */
    const cutEmptied = number=>{
        const file = packs.get(number);
        const bytes = filled.get(number) ?? 0;
        if (file === undefined || live.get(number) !== 0 || bytes === 0)
        {
            return false;
        }
        forgetAhead(file);
        try
        {
            file.truncate(0);
        }
        catch {
            counts.diskFailures++;
            return false;
        }
        fill(number, 0);
        durable.set(number, 0);
        counts.gaveWayBytes += bytes;
        return true;
    };
    /**
     * The pack read longest ago whose bodies can all be made again gives them up, its file cut at
     * once: whether one did. An index that still names them finds the file short and skips them.
     *
     * @param {boolean} [must]  for a frame, which cannot wait for another pack to open
     */
    const packGivesWay = (must = true)=>{
        if (packsKept)
        {
            return false;
        }
        // One with no body left waits for a save to let it go: its bytes are had for nothing.
        for (const number of packs.keys())
        {
            if (!isOpen(number) && !namedOnly(number) && cutEmptied(number))
            {
                return true;
            }
        }
        packsKept = !cutEmptied(makeRoomOnDisk(0, must)) && !cutEmptied(makeRoomOnDisk(0, must));
        return !packsKept;
    };
    /**
     * Only copies in packs of their own from now on. Those on the disk already count in their
     * part by the packs they lie in.
     */
    const keepApart = ()=>{
        for (let id = 0; id < header[H_COUNT]; id++)
        {
            const kept = F_ONLY_COPY | F_ON_DISK;
            (get(id, R_FLAGS) & kept) === kept && stayPacks.add(get(id, R_PACK));
        }
        apart = true;
        // The pack open is theirs from here where it holds one.
        packKind = stayPacks.has(pack) ? APART : TOGETHER;
    };
    /** @param {number} diskRoom */
    const openPages = async diskRoom=>{
        const opener = /** @type {Disk} */ (disk);
        try
        {
            const file = timedFile(await opener.open(PAGE_FILE), 'pages');
            if (closed)
            {
                closeFile(file);
                return null;
            }
            try
            {
                file.truncate(0);
            }
            catch (e){
                // Let go of: held open, no later try could open it.
                closeFile(file);
                throw e;
            }
            pagesFile = file;
        }
        catch {
            counts.diskFailures++;
            pagesOpening = null;
            return null;
        }
        const held = onDiskBytes + diskRoom;
        diskMost = Math.min(diskBytes, held);
        // A disk that does not say its room has none to give past the bound.
        packsOwn = Number.isFinite(held)
            ? Math.max(0, held * (1 - ORIGIN_SHARE) - diskPromised) : 0;
        if (Number.isFinite(held + diskPromised))
        {
            keepApart();
        }
        const both = packsOwn > 0 ? Math.max(diskMost, packsOwn + diskPromised) : diskMost;
        pages = createPageFile(pagesFile, { write: writeTo, read: readFrom,
            room(bytes){
                // Sooner by what is to be moved, whose copy is written before its pack goes.
                const past = ()=>onDiskBytes + Math.min(lentToNeeded, packBytes) > both - bytes
                    - /** @type {NonNullable<typeof pages>} */ (pages).bytes();
                // As many as it takes: past the bound where none can, the disk says.
                while (past() && packGivesWay());
            },
            giveWay: ()=>packGivesWay(),
            failed: ()=>{
                counts.diskFailures++;
            } });
        return pages;
    };
    /** @type {DiskFile | null} */
    let pagesFile = null;

    // --- room on the disk ---------------------------------------------------

    /**
     * Takes every body out of pack `number`, so the next save lets go of it:
     * each is written anew at the end of the pack bodies go to, its copy
     * there the disk's (a hot one from its segment, a cold one read from
     * here), or, where `evict` says so and it can be made again, a cold one
     * goes and a hot one forgets its copy (memory holds it). Small ones go many at once. Stops
     * where the disk will not take a body now, or `most` bytes are moved: what is left stays.
     * A body needed goes to the packs that stay while their part has room for it, and past that
     * with the others.
     *
     * @param {number} number @param {boolean} evict @param {number} most
     */
    const empty = (number, evict, most)=>{
        const from = /** @type {DiskFile} */ (packs.get(number));
        let moved = 0;
        for (let id = 0; id < header[H_COUNT] && live.get(number) !== 0; id++)
        {
            if (get(id, R_PACK) !== number || (get(id, R_FLAGS) & F_ON_DISK) === 0)
            {
                continue;
            }
            const state = stateOf(stateWordOf(id));
            if (state !== COLD && state !== HOT)
            {
                // Retired and no name's: its copy here is no one's.
                forgetDisk(id, false, 'anew');
                continue;
            }
            const flags = get(id, R_FLAGS);
            if (evict && !mustStay(id, flags))
            {
                if (state === COLD)
                {
                    drop(id, 'evicted');
                    counts.evicted++;
                }
                else
                {
                    forgetDisk(id, true, 'evicted');
                }
                continue;
            }
            const length = get(id, R_LENGTH);
            if (moved > 0 && moved + length > most)
            {
                break;
            }
            // A hot body is not written while it is hot: memory holds the
            // copy's bytes. A cold one goes from pack to pack a piece at a time.
            const hot = state === HOT ? memoryAt(bodyAt(id), length) : null;
            const small = length <= GATHERED_MOST && !isKept(flags);
            let shelf = kindOf(id);
            if (shelf === APART && !stayPacks.has(number)
                && partRoom() < length + (carried.shelf === APART ? carried.bytes : 0))
            {
                shelf = TOGETHER;
            }
            if (small && (carried.bytes + length > carried.view.length || carried.shelf !== shelf)
                && !moveTogether(number))
            {
                return;
            }
            carried.shelf = small ? shelf : carried.shelf;
            let at = small ? takeAlong(id, hot, from)
                : append(length, shelf, isKept(flags), hot, from, get(id, R_PACK_OFFSET), true);
            const sum = at < 0 || (flags & F_THIS_RUN) !== 0 ? 0
                : !small && hot === null ? endSum(copied, length)
                    : bodySum(hot ?? carried.view.subarray(at, at + length));
            if (at >= 0 && hot === null && (flags & F_DOUBT) !== 0)
            {
                checked(id, sum === sumOf(id));
                if (sum !== sumOf(id))
                {
                    // Not its bytes: what was copied is dead, as the copy here is.
                    counts.deadDiskBytes += small ? 0 : length;
                    at = SOURCE_SHORT;
                }
            }
            if (at === SOURCE_SHORT && (flags & F_ONLY_COPY) === 0)
            {
                // The pack holds less than the index says: the body is gone.
                forgetDisk(id);
                set(id, R_FLAGS, 0);
                store(id, GONE);
                counts.lostOnDisk++;
                continue;
            }
            if (at === SOURCE_SHORT || at === SOURCE_FAILED)
            {
                counts.diskFailures++;
                setAside.add(number);
                break;
            }
            if (at < 0)
            {
                break;
            }
            moved += length;
            if (small)
            {
                carried.ids.push(id);
                carried.sums.push(sum);
                carried.bytes += length;
                continue;
            }
            movedTo(id, number, at, sum);
        }
        moveTogether(number);
    };
    /**
     * Record `id`'s small body put with those that go together, from `hot` memory or pack `from`:
     * where among them, or as `append` answers.
     *
     * @param {number} id @param {Uint8Array | null} hot @param {DiskFile} from
     */
    const takeAlong = (id, hot, from)=>{
        if (carried.view.length === 0)
        {
            carried.view = new Uint8Array(PART_BYTES);
            settleControl();
        }
        const at = carried.bytes;
        const view = carried.view.subarray(at, at + get(id, R_LENGTH));
        if (hot !== null)
        {
            view.set(hot);
            return at;
        }
        try
        {
            return readRaised(from, get(id, R_PACK_OFFSET), view) === view.length ? at
                : SOURCE_SHORT;
        }
        catch {
            return SOURCE_FAILED;
        }
    };
    /**
     * Those that go together written and out of pack `number`, one at a time where the disk has no
     * room for all: whether every one is.
     *
     * @param {number} number
     */
    const moveTogether = number=>{
        const { ids, bytes, view, shelf } = carried;
        const first = ids.length === 0 ? 0 : append(bytes, shelf, false,
            view.subarray(0, bytes), null, 0, true);
        let done = 0;
        for (let i = 0; i < ids.length; i++)
        {
            const length = get(ids[i], R_LENGTH);
            const at = first >= 0 ? first + done
                : append(length, shelf, false, view.subarray(done, done + length), null, 0, true);
            if (at < 0)
            {
                break;
            }
            movedTo(ids[i], number, at, carried.sums[i]);
            done += length;
        }
        ids.length = 0;
        carried.sums.length = 0;
        carried.bytes = 0;
        return done === bytes;
    };
    /**
     * Record `id`'s copy, moved out of pack `number`, lies at `at` of the pack bodies go to.
     *
     * @param {number} id @param {number} number @param {number} at @param {number} sum
     */
    const movedTo = (id, number, at, sum)=>{
        const length = get(id, R_LENGTH);
        addLive(number, -length);
        addLive(pack, length);
        set(id, R_PACK, pack);
        set(id, R_PACK_OFFSET, at);
        setSum(id, sum);
        owe(id);
        counts.compactedBytes += length;
        if (isKept(get(id, R_FLAGS)))
        {
            // Both files written anew: neither names it in the old pack.
            basesOwed = 2;
        }
    };

    /**
     * One pack bodies fill less than `COMPACT_LIVE` of, the emptiest, taken
     * out of (`empty`): its dead bytes are given back at the next save. A
     * pack with none left has nothing to move: it waits for a save to let it
     * go, or for the index files to stop naming an only copy there, and
     * taken it would be taken every time, the next emptiest never.
     *
     * @param {number} most  bytes moved
     */
    const compact = most=>{
        let emptiest = -1;
        for (const [number, bytes] of filled)
        {
            const share = /** @type {number} */ (live.get(number)) / bytes;
            if (!isOpen(number) && packs.has(number) && !setAside.has(number) && bytes > 0
                && share > 0 && share < COMPACT_LIVE
                && (emptiest < 0 || share < /** @type {number} */ (live.get(emptiest))
                    / /** @type {number} */ (filled.get(emptiest))))
            {
                emptiest = number;
            }
        }
        if (emptiest >= 0)
        {
            empty(emptiest, false, most);
        }
    };

    /** Whether an index file names an only copy in pack `number`. @param {number} number */
    const namedOnly = number=>slots.some(slot=>slot.onlyCopies.has(number));
    /**
     * After the disk refused a write: the bodies used longest ago make room
     * for the newer ones, not the other way round. Of the packs that can be
     * emptied without a write, the one whose last used body is the oldest is
     * taken out of, what can be made again in it going (`empty`); a pack
     * holding an only copy is not one of them, since the copy cannot move
     * while the disk refuses, and what went for it would free nothing; nor one
     * an index file names an only copy in, moved out of it since, which the
     * next run reads there till both files are written anew. The
     * pack bodies go to is closed to new ones first where no other can be
     * emptied, so that it can be.
     *
     * @param {number} most  bytes moved
     * @param {boolean} must  a frame waits for the room: the pack open is closed though no other is
     * @returns {number}  the pack taken out of, -1 for none
     */
    const makeRoomOnDisk = (most, must)=>{
        /** @type {Map<number, number>} */
        const lastUsed = new Map();
        /** @type {Set<number>} */
        const held = new Set();
        /**
         * The bytes of bodies needed that are to be moved out of a pack before it goes.
         *
         * @type {Map<number, number>}
         */
        const needed = new Map();
        const at = tick();
        for (let id = 0; id < header[H_COUNT]; id++)
        {
            const number = get(id, R_PACK);
            if (number >= 0 && (get(id, R_FLAGS) & F_ON_DISK) !== 0)
            {
                const idle = age(at, get(id, R_TICK));
                lastUsed.set(number, Math.min(lastUsed.get(number) ?? idle, idle));
                const state = stateOf(stateWordOf(id));
                const flags = get(id, R_FLAGS);
                if (!mustStay(id, flags) || (state !== HOT && state !== COLD))
                {
                    continue;
                }
                if ((flags & F_ONLY_COPY) !== 0 || !apart || stayPacks.has(number))
                {
                    held.add(number);
                }
                else
                {
                    needed.set(number, (needed.get(number) ?? 0) + get(id, R_LENGTH));
                }
            }
        }
        lentToNeeded = 0;
        needed.forEach(bytes=>{
            lentToNeeded += bytes;
        });
        let oldest = -1;
        for (const [number, idle] of lastUsed)
        {
            if (!isOpen(number) && !held.has(number)
                && !needed.has(number) && !namedOnly(number)
                && (oldest < 0 || idle > /** @type {number} */ (lastUsed.get(oldest))))
            {
                oldest = number;
            }
        }
        if (oldest < 0 && packOf(TOGETHER) < 0)
        {
            // One with bodies needed, where the part of those that stay has room for them: the
            // fewest bytes to move for each given back.
            let least = Infinity;
            for (const [number, bytes] of needed)
            {
                const cost = bytes / ((filled.get(number) ?? 0) - bytes);
                if (cost < least && bytes <= partRoom() && !isOpen(number) && !held.has(number)
                    && !namedOnly(number))
                {
                    oldest = number;
                    least = cost;
                }
            }
            oldest >= 0 && empty(oldest, true, must ? Infinity : COMPACT_PASS_BYTES);
            return oldest;
        }
        if (oldest < 0)
        {
            // No other pack can be emptied: this one is closed, to be the next emptied, once
            // another is open. Before that it takes what the disk will.
            turnTo(TOGETHER);
            readyPack === null && openNextPack();
            pack = readyPack === null && !must ? pack : -1;
            return -1;
        }
        empty(oldest, true, most);
        return oldest;
    };

    /**
     * Room in the part of those that stay, once it refused one: the pack of theirs with the most
     * that does not stay - dead, or of bodies needed no more - is taken out of, those that stay
     * moved. A quarter of it at the least, as less would be moved again and again for little.
     */
    const makeRoomInPart = ()=>{
        /** @type {Map<number, number>} */
        const staying = new Map();
        for (let id = 0; id < header[H_COUNT]; id++)
        {
            const flags = get(id, R_FLAGS);
            if ((flags & F_ON_DISK) !== 0 && mustStay(id, flags))
            {
                const number = get(id, R_PACK);
                staying.set(number, (staying.get(number) ?? 0) + get(id, R_LENGTH));
            }
        }
        let best = -1;
        let most = 0;
        for (const number of stayPacks)
        {
            const bytes = filled.get(number) ?? 0;
            const gives = bytes - (staying.get(number) ?? 0);
            // Emptied and named by an index yet, it goes at the saves.
            const goes = !namedOnly(number) || live.get(number) !== 0;
            if (packs.has(number) && number !== packOf(TOGETHER) && !setAside.has(number) && goes
                && gives > most && gives >= bytes * COMPACT_LIVE)
            {
                best = number;
                most = gives;
            }
        }
        if (best >= 0 && best === packOf(APART))
        {
            // Out of the one open once another is: what moves goes there.
            turnTo(APART);
            pack = readyPack === null ? pack : -1;
            readyPack === null && openNextPack();
        }
        if (best >= 0 && !isOpen(best))
        {
            empty(best, true, COMPACT_PASS_BYTES);
            namedOnly(best) || cutEmptied(best);
        }
    };

    // --- the index on the disk -----------------------------------------------

    /**
     * The two files the index is saved to: deltas are appended to the one the last save wrote,
     * and a base begins the other anew where the disk is sure to hold an index in this one, else
     * it is appended here too. So whatever a power cut takes, one file has an index whole: at
     * worst that of the open, or of the last whole save. Each with where its chain ends, up to
     * where a flush made it sure, its last chunk's checksum, and the packs an only copy it
     * names lies in: such a pack stays while either file is the next run's to read.
     *
     * @type {{ file: DiskFile, end: number, sure: number, sum: number, onlyCopies: Set<number> }[]}
     */
    const slots = [];
    /** The file the last whole save wrote, its deltas after it; -1 for none. */
    let current = -1;
    let generation = 0;
    /**
     * Saves still to be bases: one as the keeper opens and after a delta failed, which may have
     * left a torn tail; two once an only copy is kept and after one moved, so each file is
     * written anew and neither names a pack it left.
     */
    let basesOwed = 1;
    /** Bytes of the current file's base and of the deltas after it: past the base, a base. */
    let baseBytes = 0;
    let deltaBytes = 0;

    /**
     * What an index file says, null where it is no whole index. A file the
     * disk fails to read, or reads less of than it holds, throws: it may be
     * the newer index, and a keeper that went on without it would not know
     * the packs it names an only copy in, the pack numbers it gives, nor the
     * generation to save past, so would let go of, write over or outdate
     * what the next run reads.
     *
     * @param {DiskFile} file @param {string} name
     */
    const readIndex = (file, name)=>{
        let bytes;
        try
        {
            bytes = new Uint8Array(file.getSize());
            if (file.read(bytes, { at: 0 }) !== bytes.length)
            {
                throw new Error('read short');
            }
        }
        catch (e){
            throw new Error(`cache: the disk failed to read ${name}`, { cause: e });
        }
        return readIndexFile(bytes, MAX_PACKS, F_ONLY_COPY);
    };

    /**
     * Whether record `id` is in the index: a body hot or cold whose copy on
     * the disk is the next run's.
     *
     * @param {number} id
     */
    const indexed = id=>{
        const state = stateOf(stateWordOf(id));
        return (state === HOT || state === COLD)
            && (get(id, R_FLAGS) & (F_ON_DISK | F_THIS_RUN | F_NO_DISK)) === F_ON_DISK;
    };

    /**
     * The current index file flushed where it is not sure: whether the disk is sure to hold it.
     */
    const settleIndex = ()=>{
        const slot = slots[current];
        if (slot.sure < slot.end)
        {
            try
            {
                slot.file.flush();
                slot.sure = slot.end;
            }
            catch {
                counts.diskFailures++;
                return false;
            }
        }
        return true;
    };

    /** A file of the run before was flushed as the store opens, since `from`. @param {number} from */
    const openFlushed = from=>{
        const took = now() - from;
        counts.openFlushes++;
        counts.openFlushMs += took;
        counts.openFlushMsPeak = Math.max(counts.openFlushMsPeak, took);
    };

    /** What the disk held when the keeper opened: packs, and a record cold for each body. */
    const load = async()=>{
        if (disk === null)
        {
            return;
        }
        for (const name of INDEX_FILES)
        {
            const file = timedFile(await disk.open(name), 'index');
            slots.push({ file, end: 0, sure: 0, sum: 0, onlyCopies: new Set() });
        }
        const files = [...await disk.names?.() ?? []];
        if (files.includes(PAGE_FILE))
        {
            // A run that ended before it closed left it: its frames are no one's.
            try
            {
                await disk.remove?.(PAGE_FILE);
            }
            catch {
                counts.diskFailures++;
            }
        }
        const read = slots.map((slot, at)=>readIndex(slot.file, INDEX_FILES[at]));
        /** The packs either file names. @type {Set<number>} */
        const namedPacks = new Set();
        read.forEach((state, at)=>{
            slots[at].onlyCopies = state?.onlyCopies ?? new Set();
            state?.packs.forEach(number=>namedPacks.add(number));
            state?.onlyCopies.forEach(number=>namedPacks.add(number));
            state?.entries.forEach(entry=>namedPacks.add(entry.pack));
        });
        // A pack file no index names: a run that ended before a save listed a
        // pack it opened left it, and what it holds is no one's.
        /** @type {number[]} */
        const strays = [];
        for (const name of files)
        {
            const number = Number(name.slice(name.indexOf('-') + 1));
            if (packFile(number) === name && !namedPacks.has(number))
            {
                strays.push(number);
            }
        }
        // Numbers given from past the highest either file names or a file
        // holds, not from the count the run before reached: a pack let go of
        // gives its number back, so the numbers a run reads never run out.
        for (const number of [...namedPacks, ...strays])
        {
            nextPackNumber = Math.max(nextPackNumber, number + 1);
        }
        for (const number of strays)
        {
            if (disk.remove === undefined)
            {
                // Cut where it cannot be removed: opened for it.
                const file = await disk.open(packFile(number));
                packs.set(number, timedFile(file, 'pack'));
            }
            removePack(number);
            counts.strayPacks++;
        }
        const chosen = newerIndex(read);
        const saved = read[chosen];
        if (saved === null || saved === undefined)
        {
            return;
        }
        current = chosen;
        slots[chosen].end = saved.end;
        slots[chosen].sum = saved.sum;
        const start = now();
        settleIndex();
        openFlushed(start);
        generation = saved.generation;
        counts.skippedEntries += saved.skipped;
        const withBodies = new Set([...saved.entries.values()].map(entry=>entry.pack));
        for (const number of saved.packs)
        {
            if (disk.remove !== undefined && !withBodies.has(number) && !namedOnly(number))
            {
                // A pack no entry names is let go of by its name, unopened:
                // opening would make again a file the run before removed.
                removePack(number);
                continue;
            }
            const file = await disk.open(packFile(number));
            packs.set(number, timedFile(file, 'pack'));
            fill(number, file.getSize());
            // What the run before left unflushed is flushed over the first turns (`flushOpened`).
            durable.set(number, Math.min(file.getSize(), saved.held.get(number) ?? 0));
            live.set(number, 0);
            if (number > pack)
            {
                pack = number;
            }
        }
        if (pack >= 0)
        {
            packTop = /** @type {number} */ (filled.get(pack));
        }
        for (const [name, { pack: from, offset, length, flags, sum }] of saved.entries)
        {
            // Within its pack's file: the index file checked the rest.
            if (!(offset + length <= (filled.get(from) ?? 0)))
            {
                counts.skippedEntries++;
                continue;
            }
            const id = recordOf(name);
            if (id < 0)
            {
                continue;
            }
            set(id, R_PACK, from);
            set(id, R_PACK_OFFSET, offset);
            set(id, R_LENGTH, length);
            set(id, R_FLAGS, (flags & F_ONLY_COPY) | F_ON_DISK
                | ((flags & DOUBT) !== 0 ? F_DOUBT : 0));
            setSum(id, sum);
            strict ||= (flags & F_ONLY_COPY) !== 0;
            set(id, R_TICK, 0);
            store(id, COLD);
            addLive(from, length);
            counts.loaded++;
        }
        // A pack no body of the index is in holds what the run before wrote
        // for itself (`disk: 'run'`) or let go of: it goes, unless the other
        // file, which a torn save leaves to the next run, names an only copy there.
        for (const number of [...packs.keys()])
        {
            if (live.get(number) === 0 && !namedOnly(number))
            {
                removePack(number);
            }
        }
    };

    /** A turn of the thread's loop. */
    const turn = ()=>new Promise(resolve=>{
        setTimeout(resolve, 0);
    });
    /**
     * The packs a run before left unflushed (its tab died) flushed, so that what is looked at now
     * is sure from then on: within the open for `OPEN_FLUSH_MS`, the rest a pack a turn.
     */
    const flushOpened = async()=>{
        const began = now();
        for (const number of [...packs.keys()])
        {
            if (now() - began >= OPEN_FLUSH_MS)
            {
                await turn();
            }
            if (closed)
            {
                return;
            }
            if (packs.has(number) && durable.get(number) !== filled.get(number))
            {
                const start = now();
                flushPack(number);
                openFlushed(start);
            }
        }
    };

    try
    {
        await load();
        basesOwed = strict ? 2 : 1;
        flushOpened();
        openNextPack();
    }
    catch (e){
        // A file the disk would not open or read: the files opened are let
        // go, nothing on the disk changed, and a pack still opening is let go
        // of where it opens, so the next try finds none of them held.
        closed = true;
        for (const file of [...packs.values(), ...slots.map(slot=>slot.file)])
        {
            closeFile(file);
        }
        throw e;
    }

    // The run's memory's want answered as it rises, not at the next sweep: a thread short
    // of pages waits for it (`withRoom`). Answered
    // on this thread's event loop the turn after, and inside its waits, which that loop
    // cannot reach - whatever thread wants.
    // Never inside itself: a wait of its own work may ask it again.
    let answering = false;
    const answerWant = ()=>{
        if (closed || answering)
        {
            return;
        }
        answering = true;
        // Read before the look: a want risen while it looks is answered by the next.
        const want = arena.wants?.() ?? 0;
        try
        {
            answerDemand();
        }
        finally
        {
            answering = false;
            // Told where it had nothing to give too: a charge refused waits for its word.
            arena.answered?.(want);
        }
    };
    const answerInWait = ()=>{
        answerWant();
        // The frames of a run chosen, too: their space's thread may be this one, asleep.
        arena.putOutChosen?.();
        // This thread waits, so its event loop opens no pack: nothing to wait for here.
        if (wantWaitsForPack && spareSaid > 0)
        {
            spareSaid = 0;
            arena.spare?.(0);
        }
    };
    const unwanted = arena.onWanted?.(answerWant, answerInWait) ?? (()=>{});
    const wantsAt = arena.wantsAt?.();
    const unserved = wantsAt === undefined ? ()=>{}
        : serveWhileWaiting(answerInWait, { bell: wantsAt });

    /**
     * Reservation `id`, placed at `found` and stored writing with `mark`, answered:
     * its writer kept (`newWriter`), its place written into `place`.
     *
     * @param {number} id @param {number} found @param {number} mark @param {Int32Array} place
     * @param {number} writer
     */
    const granted = (id, found, mark, place, writer)=>{
        if (writer > 0)
        {
            writers.set(id, writer);
        }
        else if (writers.size > 0)
        {
            writers.delete(id);
        }
        counts.reserved++;
        const segment = segmentOf(found);
        place[P_ID] = id;
        place[P_SEGMENT] = segment;
        place[P_OFFSET] = placeWord(segmentAt(segment).base + offsetOf(found));
        place[P_MARK] = mark;
        return true;
    };

    /**
     * `owner`'s claim, record `id` in `word`, made its reservation: the body placed
     * at `found` in the claim's record, which goes from claimed to writing in one
     * exchange, so the name is never unclaimed between. Apart from a reserve's own
     * path, which a writer that claimed nothing takes at what it cost before.
     *
     * @param {number} id @param {number} word @param {number} found @param {number} length
     * @param {number} flags @param {Int32Array} place @param {number} owner
     * @param {number} writer
     */
    const placeInClaim = (id, word, found, length, flags, place, owner, writer)=>{
        // A drop while it was claimed says the body made is old.
        set(id, R_FLAGS, flags | (get(id, R_FLAGS) & (F_DROP | F_OWNED)));
        placeBody(id, segmentOf(found), offsetOf(found), length, false);
        set(id, R_LENGTH, length);
        set(id, R_TICK, tick());
        const mark = newMark();
        if (Atomics.compareExchange(words, recordAt(id) + R_STATE, word,
            stateWord(WRITING, mark)) !== word)
        {
            // Taken back meanwhile by the repair of its claimer's gone, from another
            // thread: the room placed goes back here, as no let-go bit names it any more.
            giveBack(id);
            counts.refusedRoom++;
            return refusal(place, REFUSED_RECORD);
        }
        if (grantedGone(id, stateWord(WRITING, mark), owner))
        {
            return refusedGone(place);
        }
        return granted(id, found, mark, place, writer);
    };
    /**
     * A reserve of record `id` refused for room, its name's body as it was (`held`: a
     * hot body held while room was looked for, hot again), why said into `place`: a
     * function of its own, so the path a reserve granted takes stays small enough for
     * the engine to inline its callees into it (a refusal's walk is not on it).
     *
     * @param {number} id @param {boolean} held @param {Int32Array} place
     * @param {number} diskWas @param {number} notOpenWas @param {number} heldWas
     */
    const refusedRoom = (id, held, place, diskWas, notOpenWas, heldWas)=>{
        if (held)
        {
            store(id, HOT);
        }
        counts.refusedRoom++;
        return refusedFor(place, diskWas, notOpenWas, heldWas, id);
    };
    /**
     * Room for record `id` refused, why said into `place` by what the counts were
     * before it was looked for: the memory refused a range though the budget had it
     * (`REFUSED_HELD`), else `whyNoRoom`; a busy refusal says in `P_SEGMENT` the
     * holds that keep it busy (`busyHolds`), a held one the bytes the memory refused
     * (`refusedBytes`). A reserve's refusal and a raise's say
     * it alike.
     *
     * @param {Int32Array} place @param {number} diskWas @param {number} notOpenWas
     * @param {number} heldWas @param {number} id
     */
    const refusedFor = (place, diskWas, notOpenWas, heldWas, id)=>{
        const why = heldWas !== rangesRefused ? REFUSED_HELD
            : whyNoRoom(diskWas, notOpenWas, id);
        if (why === REFUSED_BUSY)
        {
            place[P_SEGMENT] = busyHolds;
        }
        else if (why === REFUSED_HELD)
        {
            place[P_SEGMENT] = refusedBytes;
        }
        return refusal(place, why);
    };
    /**
     * The room found at `found` for record `id` (its state `word` when the reserve
     * looked; `held`, a hot body held while room was looked for) made the
     * reservation, answered into `place`. The second half of `reserve`, a function of
     * its own: each half small enough for the engine to inline its own callees within
     * its budget, which the whole outgrew (a reserve of 1291 bytes of bytecode inlined
     * neither `placeBody` nor its buddy's `own`, 1.4.2's of 1012 did).
     *
     * @param {number} id @param {number} word @param {boolean} held @param {boolean} ownClaim
     * @param {number} found @param {number} length @param {number} flags
     * @param {Int32Array} place @param {number} owner @param {number} writer
     */
    const placeReserved = (id, word, held, ownClaim, found, length, flags, place, owner,
        writer)=>
    {
        if (held)
        {
            if (get(id, R_SEGMENT) >= 0)
            {
                giveBack(id, true);
            }
        }
        else if (stateOf(word) === HOT || stateOf(word) === WRITING
            || (stateOf(word) === CLAIMED && !ownClaim))
        {
            id = replacedFor(id, found, length);
            if (id < 0)
            {
                return refusal(place, REFUSED_RECORD);
            }
        }
        if (ownClaim)
        {
            return placeInClaim(id, word, found, length, flags, place, owner, writer);
        }
        forgetDisk(id, true, 'anew');
        set(id, R_FLAGS, flags);
        store(id, MOVING);
        placeBody(id, segmentOf(found), offsetOf(found), length, false);
        set(id, R_LENGTH, length);
        // Now, not the last sweep's tick, where `abandonAfterMs` takes a reservation back by its
        // age: it counts from when it was made. The commit stamps it anew, and the clock is a
        // twelfth of a small put.
        set(id, R_TICK, abandonAfterMs === Infinity ? header[H_TICK] : tick());
        if (owner !== 0)
        {
            set(id, R_OWNER, owner);
            set(id, R_FLAGS, flags | F_OWNED);
        }
        const mark = nextMark;
        nextMark = nextMark === MAX_MARK ? 1 : nextMark + 1;
        Atomics.store(words, recordAt(id) + R_STATE, stateWord(WRITING, mark));
        // Asked only for a reservation of an identity: a writer of none pays nothing.
        if (owner !== 0 && grantedGone(id, stateWord(WRITING, mark), owner))
        {
            return refusedGone(place);
        }
        // Answered here, not through `granted`: its bytecode would count against the
        // budget the engine inlines `placeBody` within.
        if (writer > 0)
        {
            writers.set(id, writer);
        }
        else if (writers.size > 0)
        {
            writers.delete(id);
        }
        counts.reserved++;
        const segment = segmentOf(found);
        place[P_ID] = id;
        place[P_SEGMENT] = segment;
        place[P_OFFSET] = placeWord(segmentAt(segment).base + offsetOf(found));
        place[P_MARK] = mark;
        return true;
    };
    /**
     * Record `id`, read or written now (or another's claim), left to those inside,
     * its name led to a new record for a body placed at `found`: the new one's id, or
     * -1 where the records are full, the room given back and the refusal counted. Off
     * a reserve's own path, so it stays small enough for the engine to inline its
     * callees into it.
     *
     * @param {number} id @param {number} found @param {number} length
     */
    const replacedFor = (id, found, length)=>{
        const fresh = replaceRecord(id);
        if (fresh < 0)
        {
            giveRoom(segmentOf(found), offsetOf(found), length);
            counts.refusedRoom++;
            return -1;
        }
        counts.replaced++;
        return fresh;
    };
    /** Record `id`, gone with room let go of and not given back yet: given back now. @param {number} id */
    const abandoned = id=>{
        giveBack(id);
        counts.abandoned++;
    };
    /**
     * Whether record `id`, claimed, is `owner`'s claim: off a reserve's own path, so a
     * writer of no identity pays one test of the state for claims.
     *
     * @param {number} id @param {number} owner
     */
    const isOwnClaim = (id, owner)=>owner !== 0 && get(id, R_OWNER) === owner;
    /** A reservation refused, its identity said gone before the grant. @param {Int32Array} place */
    const refusedGone = place=>{
        counts.refusedRoom++;
        return refusal(place, REFUSED_GONE);
    };

    /**
     * A sweep's look at `scanMost` records from where the last stopped, `coolMost` bytes of idle
     * bodies cooled: the records looked at, and in `passBytes` the bytes cooled. `inPart`: it
     * stops where those are up, for the next to go on from there.
     *
     * @param {number} scanMost @param {number} coolMost @param {boolean} inPart
     */
    const sweepRecords = (scanMost, coolMost, inPart)=>{
        settleControl();
        const at = tick();
        Atomics.store(header, H_TICK, at);
        /** Idle bodies held and written, to leave memory once their packs are flushed. @type {number[]} */
        const cooling = [];
        let coolingBytes = 0;
        for (const bound of hotBounds)
        {
            coolingBytes += holdBound(bound, 0, -1, coolMost - coolingBytes);
        }
        // A body larger than a pass, a part of it written in a sweep
        // before: its next part first, so one begun goes on a part a
        // sweep whatever the scan's window holds.
        for (const id of outgoing.keys())
        {
            if (coolingBytes >= coolMost || refused)
            {
                break;
            }
            coolingBytes += writeOutPart(id, coolMost - coolingBytes, HOT);
            if ((get(id, R_FLAGS) & F_ON_DISK) !== 0 && readersOf(stateWordOf(id)) === 0
                && startCooling(id))
            {
                cooling.push(id);
            }
        }
        // A pass of the records from where the last stopped: the ones it
        // did not see keep their state until the scan comes round again.
        const total = header[H_COUNT];
        const from = total === 0 ? 0 : sweepAt % total;
        const scan = Math.min(total, scanMost);
        // A pass that looks at every record gives back every reservation
        // let go of before it, so a reserve after it scans for none. A
        // part of the index cannot say that of the records it did not
        // see: their count stays unclaimed, and the next reserve scans
        // for them. The promise is the next reserve, not the next sweep.
        if (scan === total)
        {
            letGoSeen = Atomics.load(header, H_LET_GO);
        }
        let looked = 0;
        for (const most = inPart ? coolMost : Infinity; looked < scan
            && coolingBytes < most; looked++)
        {
            const id = from + looked < total ? from + looked : from + looked - total;
            counts.sweepRecords++;
            const word = stateWordOf(id);
            const state = stateOf(word);
            // A reservation committed or let go of in the shared words
            // tells the keeper nothing: its writer is forgotten as the
            // sweep passes it, not kept until the writer ends.
            const writing = state === WRITING || state === CLAIMED || state === RETIRED_WRITING;
            if (writers.size > 0 && !writing)
            {
                writers.delete(id);
            }
            if (state === RETIRED)
            {
                takeRetired(id);
                continue;
            }
            if (writing && (get(id, R_FLAGS) & F_HELD) === 0
                && age(at, get(id, R_TICK)) >= abandonAfterMs)
            {
                writers.delete(id);
                if (takeBack(id, word))
                {
                    counts.takenBack++;
                }
                continue;
            }
            if (state === GONE && get(id, R_SEGMENT) >= 0)
            {
                // A reservation let go of without a body.
                giveBack(id);
                Atomics.and(words, index.letGoWordOf(id), ~(1 << (id & 31)));
                counts.abandoned++;
                continue;
            }
            if (state === GONE && get(id, R_NAME) >= 0 && (get(id, R_FLAGS) & F_ON_DISK) === 0
                && !changed.has(id) && entering?.has(id) !== true)
            {
                forgetName(id);
                continue;
            }
            if (state !== HOT && state !== COLD)
            {
                continue;
            }
            if (inPart && state === HOT && cooling.length > 0 && readersOf(word) === 0
                && (get(id, R_FLAGS) & F_FOR_ROOM) === 0
                && age(at, get(id, R_TICK)) >= coldAfterMs
                && coolingBytes + get(id, R_LENGTH) > coolMost)
            {
                // The first the part has no room for: the next part's, not passed by.
                break;
            }
            if (state === HOT && readersOf(word) === 0 && (get(id, R_FLAGS) & F_DROP) !== 0)
            {
                drop(id);
            }
            else if (state === HOT && (get(id, R_FLAGS) & F_FOR_ROOM) === 0
                && age(at, get(id, R_TICK)) >= coldAfterMs && coolingBytes < coolMost
                && get(id, R_LENGTH) > coolMost && (get(id, R_FLAGS) & F_ON_DISK) === 0
                && disk !== null && (get(id, R_FLAGS) & F_NO_DISK) === 0 && !refused)
            {
                // Past a sweep's part: a part a sweep, read meanwhile, and
                // cooled once all of it is on the disk, in the sweep it is.
                coolingBytes += writeOutPart(id, coolMost - coolingBytes, HOT);
                if ((get(id, R_FLAGS) & F_ON_DISK) !== 0 && readersOf(stateWordOf(id)) === 0
                    && startCooling(id))
                {
                    cooling.push(id);
                }
            }
            else if (state === HOT && readersOf(word) === 0
                && (get(id, R_FLAGS) & F_FOR_ROOM) === 0
                && age(at, get(id, R_TICK)) >= coldAfterMs
                // A body larger than a pass is not cooled whole here: its
                // parts go a pass a sweep (`outgoing`), and `cool` writes
                // all of it only for room it is asked for now.
                && (get(id, R_LENGTH) <= coolMost || disk === null
                    || (get(id, R_FLAGS) & (F_ON_DISK | F_NO_DISK)) !== 0)
                && (cooling.length === 0 || coolingBytes + get(id, R_LENGTH) <= coolMost)
                && startCooling(id, true))
            {
                cooling.push(id);
                coolingBytes += get(id, R_LENGTH);
            }
            else if (state === COLD && !mustStay(id, get(id, R_FLAGS))
                && age(at, get(id, R_TICK)) >= goneAfterMs)
            {
                drop(id, 'old');
            }
        }
        sweepAt = total === 0 ? 0 : (from + looked) % total;
        // Each pack the cooled only copies went to flushed once, not once a body.
        writeGathered();
        for (const id of cooling)
        {
            // What was gathered may find no room together where some of it does alone.
            !refused && stateOf(stateWordOf(id)) === MOVING && writeOut(id, false);
        }
        for (const id of cooling)
        {
            finishCooling(id, true);
        }
        passBytes = coolingBytes;
        answerDemand();
        return looked;
    };
    let passBytes = 0;
    /** After a sweep's look: the names packed where half are gone, empty segments let go of. */
    /** The bytes of bodies placed ever, those moved too; and those but the moved as of the last sweep. */
    let cameBytes = 0;
    let cameBefore = 0;
    /** Whether the sweeps move bodies together now; and the storage held as none could be moved. */
    let gathering = false;
    let gatheredAt = -1;
    /** The room nobody asked for (`QUIET_BYTES`), a part of it a sweep. */
    const tidyRoom = ()=>{
        const came = cameBytes - counts.movedBytes;
        const quiet = came - cameBefore <= QUIET_BYTES;
        cameBefore = came;
        if (!reaching || !quiet)
        {
            gathering = false;
            return;
        }
        const bare = keeper.freeInsideBytes() + keeper.freeEndBytes();
        const placed = keeper.placedBytes();
        const over = bare - Math.max(SLACK_BYTES, placed / 8);
        if (over >= holdUnit)
        {
            heldAt = segmentStorage();
            giveFree(gaveBack, Math.min(over, IDLE_GIVES));
        }
        const between = heldBytes - placed - bare;
        gathering = between * (gathering ? 4 : 2) > between + placed
            && segmentStorage() !== gatheredAt;
        if (gathering)
        {
            const was = counts.movedBytes;
            packPages(noneEnough, 0, IDLE_STEP);
            gatheredAt = counts.movedBytes === was ? segmentStorage() : -1;
        }
    };
    /** @type {Enough} */
    const noneEnough = ()=>false;
    const sweepTidy = ()=>{
        const deadUnits = header[H_NAMES] - namedUnits;
        if (deadUnits >= PACK_NAMES_UNITS && deadUnits >= namedUnits)
        {
            packNames(namesAt, namesRoom);
        }
        leftRooms?.look();
        // An own segment went with its body.
        letGoEmpty(releaseAfterMs);
        // A body read or written as none could go tells nobody that it was left.
        spareRefusedAt = -1;
        tidyRoom();
        answerDemand();
    };
    /**
     * Room on the disk after a refusal, or live bytes of one pack moved.
     *
     * @param {number} most  bytes moved
     */
    const sweepDisk = most=>{
        packsKept = false;
        pages?.cut();
        if (partRefused)
        {
            partRefused = false;
            makeRoomInPart();
        }
        if (refused)
        {
            refused = false;
            // Cut at once: freed by a save alone, every sweep before it would empty one more.
            packGivesWay(false);
        }
        else if (saving === null)
        {
            // Not under a save in parts: a body it has entered already would lie elsewhere.
            compact(most);
        }
    };
    /** A sweep in parts under way: what is left of its look, the packs it flushes. */
    /** @type {{ records: number, bytes: number, packs: number[] | null } | null} */
    let sweeping = null;

    /** One part of the sweep under way, or of a new one: whether more of it is left. */
    const sweepNext = ()=>{
        sweeping ??= { records: Math.min(header[H_COUNT], SWEEP_PASS_RECORDS),
            bytes: COOL_PASS_BYTES, packs: null };
        if (sweeping.packs === null)
        {
            const looked = sweepRecords(Math.min(PART_RECORDS, sweeping.records),
                Math.min(PART_BYTES, sweeping.bytes), true);
            sweeping.records -= looked;
            sweeping.bytes -= passBytes;
            if (sweeping.records <= 0 || sweeping.bytes <= 0 || (looked === 0 && passBytes === 0))
            {
                sweeping.packs = [...packs.keys()];
                sweepTidy();
            }
            return true;
        }
        if (strict && flushNext(sweeping.packs))
        {
            return true;
        }
        sweeping = null;
        sweepDisk(PART_BYTES);
        return false;
    };
    /**
     * The next pack of `numbers` with bytes not flushed, flushed: whether there was one.
     *
     * @param {number[]} numbers
     */
    const flushNext = numbers=>{
        for (let number = numbers.pop(); number !== undefined; number = numbers.pop())
        {
            if (packs.has(number) && durable.get(number) !== filled.get(number))
            {
                flushPack(number);
                return true;
            }
        }
        return false;
    };

    /**
     * The save under way: its step; the record it is at; whether every body went out; the packs
     * to flush and whether a flush failed; its chunk as it is made and as it is written,
     * `done` bytes of it; the file it goes to, where in it, and whether flushed whole; the packs
     * its entries name an only copy in, and those let go of after it.
     *
     * @typedef {{ step: 'bodies' | 'packs' | 'enter' | 'finish' | 'write' | 'sync' | 'done',
     *     id: number,
     *     count: number, whole: boolean, failed: boolean, packs: number[], asBase: boolean,
     *     target: number, at: number, synced: boolean,
     *     writer: ReturnType<typeof chunkWriter> | null, ids: IterableIterator<number> | null,
     *     onlyCopies: Set<number>, out: Uint8Array, done: number, leaving: number[] }} Saving
     */
    /** @type {Saving | null} */
    let saving = null;
    /** What the chunks of what changed are made in, one after another. @type {ReturnType<typeof chunkWriter> | null} */
    let deltas = null;
    /**
     * The index file flushed where it grew long with no flush to make it sure, so that the next
     * base may begin the other: as a save finds `nothing` to write, or at `SETTLE_NOW_BYTES`
     * whatever it finds. Whether it was, that part's all.
     *
     * @param {boolean} nothing
     */
    const indexDue = nothing=>{
        const slot = slots[current];
        if (slot === undefined || slot.sure > 0
            || slot.end < (nothing ? SETTLE_BYTES : SETTLE_NOW_BYTES))
        {
            return false;
        }
        const began = now();
        const settled = settleIndex();
        counts.indexSettled++;
        counts.indexSettledMsPeak = Math.max(counts.indexSettledMsPeak, now() - began);
        // From here a base may begin the other file: due now, whatever the deltas are.
        basesOwed = settled ? Math.max(basesOwed, 1) : basesOwed;
        return settled;
    };
    /** Whether the disk is sure to hold record `id`'s copy. @param {number} id */
    const sure = id=>get(id, R_PACK_OFFSET) + get(id, R_LENGTH)
        <= (durable.get(get(id, R_PACK)) ?? 0);
    /**
     * The save under way over, not made: what it entered is owed again.
     */
    const saveFailed = ()=>{
        for (const id of entering ?? [])
        {
            changed.add(id);
        }
        entering = null;
        saving = null;
        return false;
    };
    /** Small bodies gathered for one write, and their bytes carried. @type {number[]} */
    let gathered = [];
    let gatheredBytes = 0;
    let gatheredKind = TOGETHER;
    /** And those of the other kind of pack, waiting as they are. */
    const gatheredAside = { ids: /** @type {number[]} */ ([]), bytes: 0 };
    /** `gathered` those that go to packs of `shelf`. @param {number} shelf */
    const gatherFor = shelf=>{
        if (shelf !== gatheredKind)
        {
            const { ids, bytes } = gatheredAside;
            gatheredAside.ids = gathered;
            gatheredAside.bytes = gatheredBytes;
            gathered = ids;
            gatheredBytes = bytes;
            gatheredKind = shelf;
        }
    };
    /**
     * The bodies gathered written one after another in one write, each its record's copy then: a
     * write of its own each took a private window's save of 4,000 bodies 700 ms, as each crosses
     * to another process there. Whether they were.
     */
    const writeOneKind = ()=>{
        if (gathered.length === 0)
        {
            return true;
        }
        const piece = pieceOf(gatheredBytes);
        let whole = piece.length === gatheredBytes;
        if (whole)
        {
            for (let i = 0, at = 0; i < gathered.length; i++)
            {
                const length = get(gathered[i], R_LENGTH);
                piece.set(memoryAt(bodyAt(gathered[i]), length), at);
                at += length;
            }
            let at = append(gatheredBytes, gatheredKind, false, piece);
            whole = at >= 0;
            for (let i = whole ? 0 : gathered.length; i < gathered.length; i++)
            {
                const id = gathered[i];
                const length = get(id, R_LENGTH);
                set(id, R_PACK, pack);
                set(id, R_PACK_OFFSET, at);
                noteSum(id, memoryAt(bodyAt(id), length));
                addLive(pack, length);
                copyWritten(id, length);
                at += length;
            }
        }
        gathered.length = 0;
        gatheredBytes = 0;
        return whole;
    };
    /** `writeOneKind` for both kinds. */
    const writeGathered = ()=>{
        const whole = writeOneKind();
        gatherFor(apart ? 1 - gatheredKind : gatheredKind);
        return writeOneKind() && whole;
    };
    /** Body `id` of `length` bytes gathered, those of its kind before it written first where they fill a piece. */
    const gather = (/** @type {number} */ id, /** @type {number} */ length)=>{
        gatherFor(kindOf(id));
        const whole = gatheredBytes + length <= Math.min(IO_PIECE, packBytes)
            || writeOneKind();
        gathered.push(id);
        gatheredBytes += length;
        return whole;
    };
    /**
     * Hot bodies the disk lacks written, from record `one.id` on, `bytes` and `records` at most:
     * whether all are.
     *
     * @param {Saving} one @param {number} bytes @param {number} records
     */
    const saveBodies = (one, bytes, records)=>{
        let writes = bytes;
        for (let looks = records; one.id < one.count; one.id++, looks--)
        {
            if (looks <= 0 || writes <= 0)
            {
                one.whole = writeGathered() && one.whole;
                return false;
            }
            const { id } = one;
            // A body for this run only, or never on the disk, is no next run's: not written
            // for it, and not named in its index.
            if (stateOf(stateWordOf(id)) !== HOT
                || (get(id, R_FLAGS) & (F_ON_DISK | F_THIS_RUN | F_NO_DISK)) !== 0)
            {
                continue;
            }
            const lacks = get(id, R_LENGTH) - (outgoing.get(id)?.done ?? 0);
            if (lacks <= Math.min(writes, GATHERED_MOST) && !outgoing.has(id))
            {
                one.whole = gather(id, lacks) && one.whole;
                writes -= lacks;
                continue;
            }
            if (lacks > writes)
            {
                one.whole = writeGathered() && one.whole;
                const wrote = writes < bytes ? 0 : writeOutPart(id, writes, HOT);
                if (writes < bytes || wrote > 0)
                {
                    // The rest of it at the next part, or all where this one wrote others.
                    return false;
                }
                one.whole = false;
                continue;
            }
            // Only no one may write it meanwhile: the keeper's thread is the one placing, and a
            // reader does not write. Each pack is flushed once after, not once a body.
            one.whole = writeOut(id, false) && one.whole;
            writes -= lacks;
        }
        one.whole = writeGathered() && one.whole;
        return true;
    };
    /** Record `id`'s entry added to the chunk of `one`. @param {Saving} one @param {number} id */
    const enterRecord = (one, id)=>{
        const hasEntry = indexed(id);
        const from = get(id, R_PACK);
        const flags = hasEntry ? get(id, R_FLAGS) & (F_ONLY_COPY | F_DOUBT) : 0;
        /** @type {ReturnType<typeof chunkWriter>} */ (one.writer).entry(hasEntry ? from : -1,
            hasEntry ? get(id, R_PACK_OFFSET) : 0, hasEntry ? get(id, R_LENGTH) : 0,
            (flags & F_ONLY_COPY) | ((flags & F_DOUBT) !== 0 ? DOUBT : 0),
            hasEntry ? sumOf(id) : 0, names, nameAt(id), get(id, R_NAME_LENGTH));
        if ((flags & F_ONLY_COPY) !== 0)
        {
            one.onlyCopies.add(from);
        }
    };
    /**
     * The records' entries added to the chunk, `records` of them at most: whether all are. Where
     * this save flushes, one whose copy the disk may not hold yet - written since the packs were
     * flushed - has its pack flushed first, that part's last.
     *
     * @param {Saving} one @param {number} records
     */
    const saveEntries = (one, records)=>{
        for (let looks = records; looks > 0; looks--)
        {
            let id = one.id;
            if (one.ids !== null)
            {
                const next = one.ids.next();
                if (next.done)
                {
                    return true;
                }
                id = next.value;
            }
            else if (one.id++ >= header[H_COUNT])
            {
                return true;
            }
            let flushed = false;
            if ((strict || records === Infinity) && indexed(id) && !sure(id))
            {
                // One that fails forgets the copies it may have lost: entered as it is then.
                flushPack(get(id, R_PACK));
                flushed = true;
            }
            if (one.ids !== null || indexed(id))
            {
                enterRecord(one, id);
            }
            if (flushed && records !== Infinity)
            {
                return false;
            }
        }
        return false;
    };
    /** The chunk of `one` made of its entries. @param {Saving} one */
    const finishEntries = one=>{
        // Packs no record leads to and neither file, once this one is
        // written, names an only copy in: let go of after it.
        const other = slots[1 - one.target].onlyCopies;
        one.leaving = one.leaving.filter(number=>!one.onlyCopies.has(number)
            && !other.has(number));
        // Listed: every pack whose file may be on the disk, those let go
        // of until it is gone and the one still opening too; a file no
        // index lists would be no run's to let go of.
        const listed = [...packs.keys(), ...going];
        for (const number of [readyPack?.number ?? -1, opening])
        {
            if (number >= 0)
            {
                listed.push(number);
            }
        }
        // Spent though the write fails: a chunk the disk took without a
        // flush may be read all the same, and a later one of the same
        // generation would tie with it, the next run taking either.
        generation++;
        one.out = /** @type {ReturnType<typeof chunkWriter>} */ (one.writer).finish({
            kind: one.asBase ? BASE : DELTA, generation, nextPack: nextPackNumber, packs: listed,
            held: listed.map(number=>durable.get(number) ?? 0),
            after: one.at === 0 ? 0 : slots[one.target].sum });
        one.writer = null;
        heldOwed = false;
        // The packs as listed; one more from now on is the next save's to say.
        packsChanged = false;
    };
    /**
     * `bytes` more of the chunk written to its file, or the file flushed where this save flushes.
     * Throws where the disk does not take it.
     *
     * @param {Saving} one @param {number} bytes
     */
    const writeChunk = (one, bytes)=>{
        const slot = slots[one.target];
        const ended = ()=>(one.done === one.out.length ? 'done' : 'write');
        if (one.step === 'sync')
        {
            // As it goes, a long one: half a chunk is none, whatever of it the disk holds.
            slot.file.flush();
            one.step = ended();
            one.synced = one.step === 'done';
            return;
        }
        if (one.done === 0 && one.at === 0)
        {
            slot.sure = 0;
            slot.file.truncate(0);
        }
        const part = one.out.subarray(one.done, Math.min(one.out.length, one.done + bytes));
        if (slot.file.write(part, { at: one.at + one.done }) !== part.length)
        {
            throw new Error('written short');
        }
        one.done += part.length;
        one.step = (strict || bytes === Infinity)
            && (one.done === one.out.length || one.done % FLUSH_BYTES === 0) ? 'sync' : ended();
    };
    /** Its file holds the chunk of `one`: the index from now on. @param {Saving} one */
    const savedNow = one=>{
        const { length } = one.out;
        counts.saved++;
        counts.savedBytes += length;
        const slot = slots[one.target];
        slot.onlyCopies = one.onlyCopies;
        if (one.asBase)
        {
            current = one.target;
            baseBytes = length;
            deltaBytes = 0;
            basesOwed = Math.max(0, basesOwed - 1);
            counts.wholeSaves++;
        }
        else
        {
            deltaBytes += length;
        }
        slot.end = one.at + length;
        slot.sure = one.synced ? slot.end : slot.sure;
        slot.sum = new DataView(one.out.buffer, one.out.byteOffset + length - 4).getUint32(0, true);
        entering = null;
        saving = null;
        for (const number of one.leaving)
        {
            // Nothing is written to it since, nor led to: it was not the pack bodies go to.
            if (packs.has(number) && !isOpen(number) && live.get(number) === 0)
            {
                removePack(number);
            }
        }
        return one.whole;
    };
    /**
     * One step of the save under way, or of a new one, `bytes` written and `records` entered at
     * most: null while more is left, then whether the disk holds all there was as it began.
     *
     * @param {number} bytes @param {number} records
     * @returns {boolean | null}
     */
    const saveNext = (bytes, records)=>{
        if (disk === null || slots.length === 0)
        {
            return false;
        }
        saving ??= { step: 'bodies', id: 0, count: header[H_COUNT], whole: true,
            failed: false, packs: [], asBase: false, target: 0, at: 0, synced: false,
            writer: null, ids: null,
            onlyCopies: new Set(), out: new Uint8Array(0), done: 0, leaving: [] };
        const one = saving;
        if (one.step === 'bodies')
        {
            // Flushed as it goes, in parts: at the end it would be one long one.
            if (strict && bytes !== Infinity && flushDue() >= 0)
            {
                flushPack(flushDue());
                return null;
            }
            if (saveBodies(one, bytes, records))
            {
                one.step = 'packs';
                one.packs = [...packs.keys()];
            }
            return null;
        }
        if (one.step === 'packs')
        {
            // Every pack, past one that fails too: each failure distrusts the
            // bodies of its own pack, and only those.
            const flushes = strict || bytes === Infinity;
            const failures = counts.diskFailures;
            const more = flushes && flushNext(one.packs);
            one.failed ||= counts.diskFailures !== failures;
            if (more)
            {
                return null;
            }
            if (one.failed)
            {
                // An index naming bodies the disk may not hold is not written.
                return saveFailed();
            }
            const baseDue = basesOwed > 0 || current < 0 || deltaBytes > baseBytes;
            const nothing = !baseDue && changed.size === 0 && !packsChanged;
            if (indexDue(nothing))
            {
                return null;
            }
            if (nothing && !(flushes && heldOwed))
            {
                // The index on the disk says all there is.
                saving = null;
                return (!flushes || settleIndex()) && one.whole;
            }
            one.asBase = baseDue;
            const anew = one.asBase && (current < 0 || slots[current].sure > 0);
            one.target = current < 0 ? (generation + 1) % 2 : anew ? 1 - current : current;
            one.at = anew ? 0 : slots[one.target].end;
            // Each entry's words and its name, of a byte a unit most often.
            one.writer = one.asBase ? chunkWriter(named * 22 + namedUnits + 4096)
                : (deltas ??= chunkWriter()).again();
            one.onlyCopies = anew ? new Set() : new Set(slots[current].onlyCopies);
            // As its entries begin: a pack left later may be named by one entered before.
            one.leaving = [...packs.keys()].filter(number=>!isOpen(number)
                && live.get(number) === 0);
            entering = changed;
            changed = new Set();
            one.id = 0;
            one.ids = one.asBase ? null : entering.values();
            one.step = 'enter';
            return null;
        }
        if (one.step === 'enter')
        {
            one.step = saveEntries(one, records === Infinity ? records : PART_ENTRIES) ? 'finish'
                : 'enter';
            return null;
        }
        if (one.step === 'finish')
        {
            finishEntries(one);
            one.step = 'write';
            return null;
        }
        try
        {
            writeChunk(one, bytes);
        }
        catch {
            counts.diskFailures++;
            // A delta cut short may have left a torn tail: the next save writes a base, into the
            // other file or over that tail. A base that failed leaves
            // the next one to this file again, so the whole one is never
            // the one written over. The file may hold what it held or what
            // was written: the packs either names an only copy in stay.
            basesOwed = Math.max(basesOwed, 1);
            const slot = slots[one.target];
            slot.onlyCopies = new Set([...slot.onlyCopies, ...one.onlyCopies]);
            packsChanged = true;
            return saveFailed();
        }
        return one.step === 'done' ? savedNow(one) : null;
    };

    /** A save whole, after the one in parts under way, whose entries are no more this one's. */
    const saveAll = ()=>{
        const toItsEnd = ()=>{
            let whole = saveNext(Infinity, Infinity);
            while (whole === null)
            {
                whole = saveNext(Infinity, Infinity);
            }
            return whole;
        };
        saving !== null && toItsEnd();
        return toItsEnd();
    };

    /**
     * What a reader on the keeper's own thread calls it by
     * (`createReader({ shared: keeper.shared, keeper: keeper.calls })`), as a
     * remote client's `keeper` is on another: made once. A raise not waited
     * on is made at once, as nothing else on this thread would make it; its
     * packs open on a turn of this thread's loop (`ownThread`).
     *
     * @type {import('./reader.js').KeeperCalls}
     */
    const calls = {
        ownThread: true,
        reserve: (name, length, flags, place, owner)=>keeper.reserve(name, length, flags, place,
            owner),
        claim: (name, owner, place)=>keeper.claim(name, owner, place),
        raise: (name, place)=>keeper.raise(name, place),
        raiseLater: name=>{
            keeper.raise(name);
        },
        raiseAsync: async(name, place)=>keeper.raise(name, place),
        drop: name=>{
            keeper.drop(name);
        },
        coolNow: name=>keeper.coolNow(name),
        release: prefix=>keeper.release(prefix),
        need: name=>keeper.need(name),
        needNoMore: name=>keeper.needNoMore(name),
    };
    /** What is needed now (`need`): the names, those with no body, and the bodies' bytes. */
    const neededNow = ()=>{
        const held = { names: needs.size, missing: 0, hotBytes: 0, coldBytes: 0 };
        for (const name of needs.keys())
        {
            const id = index.find(name);
            const state = id < 0 ? GONE : stateOf(stateWordOf(id));
            const bytes = state === HOT || state === COLD ? get(id, R_LENGTH) : 0;
            held.missing += state === HOT || state === COLD ? 0 : 1;
            held[state === HOT ? 'hotBytes' : 'coldBytes'] += bytes;
        }
        return held;
    };
    /** Record `id`'s name. @param {number} id */
    const nameOf = id=>{
        const at = nameAt(id);
        return String.fromCharCode(...names.subarray(at, at + get(id, R_NAME_LENGTH)));
    };
    /** Record `id`'s name before its first `/`, '' for one of none. @param {number} id */
    const spaceOf = id=>{
        const at = nameAt(id);
        const end = names.subarray(at, at + get(id, R_NAME_LENGTH)).indexOf(0x2f);
        return end < 0 ? '' : String.fromCharCode(...names.subarray(at, at + end));
    };
    /**
     * What `figures()` answers has for its prototype: how many bodies a reader is in now - read,
     * or kept (`Reader.keep`), so one kept and never let go of stays here - found by a walk of
     * every record when it is asked for, as a count kept would cost each read two more writes.
     */
    const enteredNow = {
        get entered(){
            let entered = 0;
            for (let id = 0; id < header[H_COUNT]; id++)
            {
                const word = stateWordOf(id);
                entered += readersOf(word) > 0 && (stateOf(word) === HOT
                    || stateOf(word) === RETIRED) ? 1 : 0;
            }
            return entered;
        },
    };
    const keeper = {
        shared,

        /**
         * What a reader on the keeper's own thread calls it by (`calls` above).
         */
        calls,

        /**
         * Room for `bytes` more in the account, beside the segments: what a
         * take of another kind that did not fit asks for (`openAccount`'s
         * `room`); true where the account has it now.
         *
         * @param {number} bytes
         */
        makeRoom,
        /**
         * Settles once no pack is opening: true where a body can go to the
         * disk now (a pack is open to append to, or opened ahead), false
         * where there is no disk, it is closed, or the pack failed to open
         * (`diskFailures`). The packs open behind a promise, as files do on
         * OPFS: what a run puts and saves before then stays in memory alone.
         *
         * @returns {Promise<boolean>}
         */
        ready: async()=>{
            await nextPack?.catch(()=>{});
            return disk !== null && (pack >= 0 || otherPack >= 0 || readyPack !== null);
        },

        /**
         * The run's page file, opened once: where a space's frames go (`openFrames({ pageFile })`),
         * each in a slot of 64 KiB used again once it is dropped. The disk's bound (`diskBytes`)
         * is one for it and the packs, its frames first: bodies that can be made again leave the
         * disk for them. Of this run alone. Null where there is no disk or it would not open the
         * file (`diskFailures`; asked again, it is tried again).
         *
         * @param {{ diskRoom?: number }} [options]  `diskRoom`: the bytes the disk has left now,
         *     where the host knows them and gave no `diskBytes`: the bound is they and what the
         *     packs hold already
         * @returns {Promise<ReturnType<typeof createPageFile> | null>}
         */
        openPageFile({ diskRoom = Infinity } = {}){
            if (!(diskRoom >= 0))
            {
                throw new RangeError(`cache: a disk with room for ${diskRoom} bytes`);
            }
            return disk === null ? Promise.resolve(null) : pagesOpening ??= openPages(diskRoom);
        },

        /** A writer of its own for a thread that reserves (its channel, its worker). */
        newWriter: ()=>++lastWriter,

        /**
         * `writer` is gone - its worker ended, nothing of it runs: what it
         * reserved and did not commit, and the memory it held, taken back.
         * Said only once it has stopped: a writer still writing would write
         * into the room given to the next.
         *
         * @param {number} writer
         */
        writerGone(writer){
            for (const [id, whose] of writers)
            {
                if (whose !== writer)
                {
                    continue;
                }
                writers.delete(id);
                const word = stateWordOf(id);
                const state = stateOf(word);
                if ((state === WRITING || state === CLAIMED || state === RETIRED_WRITING)
                    && takeBack(id, word))
                {
                    counts.takenBack++;
                }
            }
        },

        /**
         * Room for `name`'s body of `length` bytes: true with the record,
         * where to write (the memory's offset) and the reservation's mark in
         * `place` (`P_ID`...), or false with why counted. The writer
         * stores the record hot (`commit`) once it has written. `flags` is
         * the word `reserveFlags` makes; with `F_HELD`, memory the writer
         * keeps writing and reading in place, never committed and never taken
         * back by `abandonAfterMs` (`Reader.hold`).
         *
         * A name `owner` claimed (`claim`) has its body placed in the claim's
         * record, so the name is being made from the claim to the commit; a
         * name another claimed is written anew, as one being written is.
         *
         * @param {string} name @param {number} length @param {number} flags
         * @param {Int32Array} place
         * @param {number} [owner]  the identity reserving (`R_OWNER`), whose gone takes the
         *     reservation back; 0 for none
         * @param {number} [writer]  whose it is (`newWriter`),
         *     taken back as it goes; 0 the keeper's thread
         * @returns {boolean}
         */
        reserve(name, length, flags, place, owner = 0, writer = 0){
            checkName(name);
            checkReserve(length, flags);
            if (owner !== 0)
            {
                checkOwner(owner);
            }
            // Refused before anything is moved for it.
            if (!fits(length))
            {
                counts.refusedLarge++;
                return refusal(place, REFUSED_LARGE);
            }
            const heldWas = rangesRefused;
            let id = indexWants > 0 ? recordMade(name) : recordOf(name);
            if (id < 0)
            {
                counts.refusedRoom++;
                // No record for want of the memory's room to grow the index: held, as a
                // segment refused is, not the index full.
                if (heldWas === rangesRefused)
                {
                    return refusal(place, REFUSED_RECORD);
                }
                place[P_SEGMENT] = refusedBytes;
                return refusal(place, REFUSED_HELD);
            }
            const diskWas = counts.diskFull + counts.diskFailures;
            const notOpenWas = counts.packNotOpen;
            const word = stateWordOf(id);
            const state = stateOf(word);
            // The asker's own claim: its record stays claimed, no one's to enter
            // and the repair's alone to take, until it is the reservation.
            const ownClaim = state === CLAIMED && isOwnClaim(id, owner);
            // The body the name has may be written over in place now: a part
            // of it on its way to the disk would be half the old one's.
            giveUpOutgoing(id);
            // Reservations let go of without a body keep their room until here.
            takeLetGo();
            if (state === GONE && get(id, R_SEGMENT) >= 0)
            {
                abandoned(id);
            }
            // A hot body no one is in is held while room is found, so that a
            // reservation refused leaves the name's body as it was.
            const held = state === HOT && Atomics.compareExchange(words, recordAt(id) + R_STATE,
                stateWord(HOT), stateWord(MOVING)) === stateWord(HOT);
            const memory = (flags & F_HELD) !== 0;
            memory && lowRoomFor(length);
            const zeroed = memory && (flags & F_ZERO) !== 0;
            if (zeroed)
            {
                zeroAsked = true;
                zeroAt.length = 0;
            }
            // Room as it is; then the old body's own block, where no other
            // body need go; then the oldest bodies; then the old body's block
            // with those beside it gone. The name's own body is not cooled for
            // it, and given back only where the new one is placed for sure.
            const writtenOver = held && !memory;
            let found = -1;
            if (writtenOver)
            {
                found = placeNow(length, flags);
                if (found < 0)
                {
                    found = reuse(id, length, false);
                }
            }
            if (found < 0)
            {
                found = room(length, id, flags);
            }
            if (found < 0 && writtenOver)
            {
                found = reuse(id, length, true);
            }
            if (zeroed)
            {
                zeroAsked = false;
                flags &= ~F_ZERO;
            }
            if (found < 0)
            {
                found = roomPast(id, length, flags);
            }
            if (found < 0)
            {
                return refusedRoom(id, held, place, diskWas, notOpenWas, heldWas);
            }
            if (zeroed)
            {
                // Watched no more before the zeros go there, which were told as another's write.
                const at = segmentAt(segmentOf(found)).base + offsetOf(found);
                leftRooms?.granted(at, at + grainsOf(length));
                clearHeld(found, length);
            }
            return placeReserved(id, word, held, ownClaim, found, length, flags, place, owner,
                writer);
        },

        /**
         * `name` claimed for `owner`, an identity, where it has no body and no
         * one makes it: true with the claim's record and mark in `place`, its
         * segment -1 (no room until the owner reserves the body: its length is
         * not known yet); false with why (`REFUSED_MAKING`, another's claim or a
         * reservation not committed; `REFUSED_THERE`, a body hot, cold or being
         * moved; `REFUSED_RECORD`, no record for the name). Throws for a name
         * holding memory (`hold`), which nothing makes. The claim is lifted by
         * the owner's put of the name or its give-up (`Reader.abandon`), by the
         * repair of its gone, and as a reservation is taken back - `writerGone`,
         * `abandonAfterMs`, a release of its prefix.
         *
         * @param {string} name @param {number} owner @param {Int32Array} place
         * @param {number} [writer]  as `reserve`'s
         * @returns {boolean}
         */
        claim(name, owner, place, writer = 0){
            checkName(name);
            checkOwner(owner);
            if (owner === 0)
            {
                throw new RangeError('cache: a claim is an identity\'s, not owner 0');
            }
            const id = recordOf(name);
            if (id < 0)
            {
                counts.claimsRefused++;
                return refusal(place, REFUSED_RECORD);
            }
            const state = stateOf(stateWordOf(id));
            if (state === WRITING && (get(id, R_FLAGS) & F_HELD) !== 0)
            {
                throw new RangeError(`cache: ${name} holds memory, which nothing makes`);
            }
            if (state !== GONE)
            {
                counts.claimsRefused++;
                return refusal(place, state === CLAIMED || state === WRITING ? REFUSED_MAKING
                    : REFUSED_THERE);
            }
            if (get(id, R_SEGMENT) >= 0)
            {
                // A reservation let go of: its room back first, as a reserve does.
                giveBack(id);
                counts.abandoned++;
            }
            // Its owner lies in the word of a copy's place on the disk, which it has none of.
            forgetDisk(id);
            set(id, R_FLAGS, F_OWNED);
            set(id, R_LENGTH, 0);
            set(id, R_OWNER, owner);
            // Its age (`oldestClaimMs`, `abandonAfterMs`) from now.
            set(id, R_TICK, tick());
            const mark = newMark();
            Atomics.store(words, recordAt(id) + R_STATE, stateWord(CLAIMED, mark));
            noteClaim(id);
            if (grantedGone(id, stateWord(CLAIMED, mark), owner))
            {
                counts.claimsRefused++;
                return refusal(place, REFUSED_GONE);
            }
            if (writer > 0)
            {
                writers.set(id, writer);
            }
            else if (writers.size > 0)
            {
                writers.delete(id);
            }
            counts.claims++;
            place[P_ID] = id;
            place[P_SEGMENT] = -1;
            place[P_OFFSET] = 0;
            place[P_MARK] = mark;
            return true;
        },

        /**
         * Brings `name`'s cold body back into a segment: true where it is hot
         * there now. False where the name has no body, the disk could not give
         * it back, or there was no room: for room, why is said into `place`
         * (`P_ID`, negated: `REFUSED_*`, as a reserve's), which is 0 otherwise.
         *
         * @param {string} name @param {Int32Array} [place]
         */
        raise(name, place){
            checkName(name);
            if (place !== undefined)
            {
                place[P_ID] = 0;
            }
            const id = index.find(name);
            if (id < 0)
            {
                return false;
            }
            const state = stateOf(stateWordOf(id));
            if (state !== COLD)
            {
                return state === HOT;
            }
            // Its room is placed as a reserve's is, after what readers let go of.
            takeLetGo();
            const began = beginHold();
            const raised = raiseRecord(id, place);
            noteHold('raise', began);
            return raised;
        },

        /**
         * {@internal} The bytes `[from, from + bytes)` of the arena's memory given back as far
         * as they can be now, whole pages, the bodies there moved to free places elsewhere
         * (`figures().moved`), cooled where there is none: what a place wanted by its address
         * is made of.
         *
         * @param {number} from @param {number} bytes
         */
        clearPlace(from, bytes){
            if (!closed)
            {
                clearPlace(from, bytes);
            }
        },

        /**
         * The owner's word that `name`'s body will not be needed soon: it goes
         * cold now, not after `coldAfterMs` - to the disk, an only copy written
         * first, or away where it can be made again and the disk policy says so.
         * True where it is cold (or gone) now, a body cold already too. False,
         * and counted (`coolNowRefused`), where it is read or written now, kept
         * (`Reader.keep`), held memory, or an only copy the disk cannot take; and,
         * not counted, where the name has no body.
         *
         * @param {string} name
         */
        coolNow(name){
            checkName(name);
            const id = index.find(name);
            if (id < 0)
            {
                return false;
            }
            const word = stateWordOf(id);
            if (stateOf(word) === COLD)
            {
                return true;
            }
            // A record the name left: no body, nothing refused.
            if (stateOf(word) === GONE)
            {
                return false;
            }
            if (stateOf(word) !== HOT || readersOf(word) !== 0
                || (get(id, R_FLAGS) & F_HELD) !== 0 || !cool(id))
            {
                counts.coolNowRefused++;
                return false;
            }
            counts.cooledNow++;
            return true;
        },

        /**
         * Writes `view`'s bytes to the disk as `name`'s cold body, from where
         * they lie in memory the keeper does not place: a page of a machine's
         * RAM put out, whose memory the caller may use for something else
         * once this answers true. Any body the name had before is no longer
         * its. `flags`: 0, or `reserveFlags({ disk: 'run' })` for a page of
         * this run only, which the saved index leaves out; a page is the
         * only copy, never let go of for room or age, until dropped
         * (`drop`) or put out anew. False where the index has no room for
         * the name or the disk would not take it now (a pack not open yet:
         * asked again once `ready`): the page is not out, the memory it lies
         * in still holds it, and any body the name had is still its.
         * Synchronous, on the keeper's thread, as `save` is; the pack is
         * flushed by the next save.
         *
         * @param {string} name @param {Uint8Array} view @param {number} [flags]
         */
        evict(name, view, flags = 0){
            return putOut([name], [view], flags) === 1;
        },

        /**
         * `evict` for pages that go out together (a page-out of many): as
         * many as the keeper's piece of 1 MiB holds are written in one write,
         * from where they lie where they lie one after another. The pages out,
         * counted from the first: those after are not, and are asked again on
         * their own (after `ready` where the next pack was not open). A name
         * twice is refused.
         *
         * @param {string[]} pageNames @param {Uint8Array[]} views @param {number} [flags]
         */
        evictAll(pageNames, views, flags = 0){
            return putOut(pageNames, views, flags);
        },

        /**
         * Reads `name`'s body into `view`, as long as the body, wherever it
         * lies: from the disk where it is cold (a page put out, read back to
         * its own place), from its segment where it is hot. True where `view`
         * holds it now; false for a name with no body, or a disk that could
         * not give it back. The body stays the name's until dropped or put
         * out anew. Synchronous, on the keeper's thread.
         *
         * @param {string} name @param {Uint8Array} view
         */
        restore(name, view){
            return readInto(name, view);
        },

        /**
         * Takes `name`'s body away: true where it is gone now; false where it
         * is written, and goes once committed, or read, found by no reader
         * from now on and gone once its last reader leaves.
         *
         * @param {string} name
         */
        drop(name){
            checkName(name);
            const id = index.find(name);
            return id < 0 || drop(id);
        },

        /**
         * `name`'s body stays somewhere from now on, till `needNoMore`: it goes cold as any, but
         * only with its copy on the disk, and stays in memory where the disk refuses it, its
         * policy has it none or there is none; no copy there goes for age or room. For a body
         * that could be made again, but not when it is wanted. It holds for a name of no body
         * yet and for each put under it after; a drop drops the body all the same. Counted by
         * name, of this keeper alone: nothing of it is saved.
         *
         * @param {string} name
         */
        need(name){
            checkName(name);
            const times = needs.get(name) ?? 0;
            needs.set(name, times + 1);
            const id = times === 0 ? index.find(name) : -1;
            id >= 0 && sayNeeded(id, true);
            if (id >= 0 && apart && (get(id, R_FLAGS) & F_ON_DISK) !== 0
                && !stayPacks.has(get(id, R_PACK)))
            {
                lentToNeeded += get(id, R_LENGTH);
            }
        },

        /** One `need` of `name` over. @param {string} name */
        needNoMore(name){
            const times = needs.get(name) ?? 0;
            if (times === 0)
            {
                throw new Error(`cache: ${name} is not needed: a need ended twice, or never begun`);
            }
            if (times > 1)
            {
                needs.set(name, times - 1);
                return;
            }
            needs.delete(name);
            const id = index.find(name);
            id >= 0 && sayNeeded(id, false);
        },

        /**
         * What is held under `prefix` counted from now on as each body comes and goes, so that
         * `under(prefix)` answers it with no walk: for one asked often. A name is compared
         * with the prefixes once, at its first body. Answers what ends it.
         *
         * @param {string} prefix @returns {() => void}
         */
        countUnder(prefix){
            checkName(prefix);
            return bodies.count(prefix);
        },

        /**
         * The bodies under `prefix` brought back from the disk since `countUnder` counts it: how
         * often, how many for the first time, and how long before each was last read. Null for a
         * prefix not counted.
         *
         * @param {string} prefix
         */
        broughtBackUnder(prefix){
            checkName(prefix);
            return bodies.backOf(prefix);
        },

        /**
         * What this run wrote to the disk under `prefix` since `countUnder` counts it, and of it
         * what left the disk unread: written for nothing, but for a later run where a save named
         * it. What is on the disk still and not read is in neither. Null for a prefix not counted.
         *
         * @param {string} prefix
         */
        diskWritesUnder(prefix){
            checkName(prefix);
            return bodies.writesOf(prefix);
        },

        /**
         * What the room bodies take in memory is held for, by space - a name's part before its
         * first `/`, '' for one of none: a walk of every record, for a report or a tool that
         * asks how much of the cache is in use, not for a timer.
         *
         * Each body's room is in one of `held` (memory held, or a body being written), `kept` (a
         * reader is in it now, or keeps it) and `byAge`: how long ago it was last read or put,
         * within each of `agesMs` and longer, to a sweep. Of `byAge`'s sum, `onDisk` leaves
         * memory with nothing written and `onlyCopy` is written first; the rest is written too
         * where its disk policy has it, else made again. `stay` is what `idle: 'stay'` keeps
         * past `coldAfterMs`.
         *
         * @param {number[]} [agesMs]  ascending
         * @returns {Record<string, { bodies: number, held: number, kept: number,
         *     byAge: number[], onDisk: number, onlyCopy: number, stay: number }>}
         */
        inMemoryFor(agesMs = [10_000, 30_000, 60_000]){
            if (!agesMs.every((ms, i)=>ms > (i === 0 ? 0 : agesMs[i - 1])))
            {
                throw new RangeError(`cache: ages ${agesMs.join(', ')}, not each past the last`);
            }
            const at = tick();
            /** @type {ReturnType<typeof keeper.inMemoryFor>} */
            const spaces = {};
            for (let id = 0; id < header[H_COUNT]; id++)
            {
                const word = stateWordOf(id);
                const state = stateOf(word);
                const segment = get(id, R_SEGMENT);
                if (segment < 0 || state === GONE || state === COLD)
                {
                    continue;
                }
                const one = segmentAt(segment);
                const bytes = one.buddy === null ? one.size : grainsOf(get(id, R_LENGTH));
                const flags = get(id, R_FLAGS);
                const space = spaces[spaceOf(id)] ??= {
                    bodies: 0, held: 0, kept: 0, byAge: new Array(agesMs.length + 1).fill(0),
                    onDisk: 0, onlyCopy: 0, stay: 0 };
                space.bodies++;
                if ((flags & F_HELD) !== 0 || (state !== HOT && state !== RETIRED))
                {
                    space.held += bytes;
                    continue;
                }
                if (readersOf(word) > 0)
                {
                    space.kept += bytes;
                    continue;
                }
                const ms = age(at, get(id, R_TICK));
                let past = 0;
                while (past < agesMs.length && ms >= agesMs[past])
                {
                    past++;
                }
                space.byAge[past] += bytes;
                space.onDisk += (flags & F_ON_DISK) !== 0 ? bytes : 0;
                space.onlyCopy += (flags & (F_ON_DISK | F_ONLY_COPY)) === F_ONLY_COPY ? bytes : 0;
                space.stay += (flags & F_FOR_ROOM) !== 0 ? bytes : 0;
            }
            return spaces;
        },

        /**
         * The bodies that lie on the homes of a program's frames now, the largest first, `most` of
         * them: each one's name, its first byte, its length, and what keeps it there - `held` for
         * its writer (`Reader.hold`), `read` by as many as `readers` says (a `keep` and a lend are
         * reads), `written` now, `alone` with no copy to come back from, or `free` to leave. For a
         * report: a walk of every record.
         *
         * @param {number} [most]
         * @returns {BodyOnHomes[]}
         */
        onHomes(most = 16){
            const from = arena.homesFrom ?? 0;
            const end = arena.homesEnd?.() ?? 0;
            /** @type {BodyOnHomes[]} */
            const found = [];
            const count = end > from ? header[H_COUNT] : 0;
            for (let id = 0; id < count; id++)
            {
                const word = stateWordOf(id);
                const state = stateOf(word);
                if (state === GONE || claimOnly(id, state) || get(id, R_SEGMENT) < 0)
                {
                    continue;
                }
                const at = bodyAt(id);
                const length = get(id, R_LENGTH);
                if (at >= end || at + length <= from)
                {
                    continue;
                }
                const flags = get(id, R_FLAGS);
                const writes = state === WRITING || state === RETIRED_WRITING;
                const inside = writes ? 0 : readersOf(word);
                found.push({ name: nameOf(id), at, length, readers: inside,
                    by: writes ? (flags & F_HELD) !== 0 ? 'held' : 'written'
                        : inside > 0 ? 'read' : mustStay(id, flags) ? 'alone' : 'free' });
            }
            return found.sort((a, b)=>b.length - a.length).slice(0, most);
        },

        /**
         * What is held under the names that begin with `prefix` - an owner's,
         * when its names are its own (`texels/<root>/`): the bodies and their
         * bytes, every record of such a name that is not gone counted, one a
         * name was written anew over and is still read included. Of them, the
         * bytes of those in memory (`hotBytes`, as `figures` counts them) and
         * of the blocks they take there (`placedBytes`): what the owner's
         * bodies cost the segments, their rounding the difference.
         *
         * A walk of every record and its name, but for a prefix that `countUnder` counts.
         *
         * @param {string} prefix
         * @returns {{ bodies: number, bytes: number, hotBytes: number, placedBytes: number }}
         */
        under(prefix){
            checkName(prefix);
            const known = bodies.of(prefix, givenUp());
            if (known !== null)
            {
                return { bodies: known.hot + known.cold, bytes: known.hotBytes + known.coldBytes,
                    hotBytes: known.hotBytes, placedBytes: known.placedBytes };
            }
            let found = 0;
            let bytes = 0;
            let hotBytes = 0;
            let placedBytes = 0;
            for (let id = 0; id < header[H_COUNT]; id++)
            {
                const state = stateOf(stateWordOf(id));
                // A claim is no body yet.
                if (state !== GONE && !claimOnly(id, state) && namedUnder(id, prefix))
                {
                    const length = get(id, R_LENGTH);
                    found++;
                    bytes += length;
                    if (state === HOT || state === WRITING || state === RETIRED
                        || state === RETIRED_WRITING)
                    {
                        hotBytes += length;
                        // As it lies: a segment of its own is its pages
                        // whatever its length (written anew smaller in it).
                        const segment = get(id, R_SEGMENT);
                        placedBytes += segment >= 0 && segmentAt(segment).buddy === null
                            ? segmentAt(segment).size : grainsOf(length);
                    }
                }
            }
            return { bodies: found, bytes, hotBytes, placedBytes };
        },

        /**
         * Lets go of every body under the names that begin with `prefix`, as
         * an owner that goes takes what it held with it, or a reader asks
         * (`Reader.dropPrefix`): what was there, and how many of those are
         * still read (found by no one, they go once no one reads them, as a
         * `drop` of each leaves them). What it reserved and never
         * committed, or holds, is taken back at once.
         *
         * @param {string} prefix
         * @returns {{ bodies: number, bytes: number, waiting: number }}
         */
        release(prefix){
            checkName(prefix);
            // Reservations let go of, this owner's among them: their room back now.
            takeLetGo();
            let gone = 0;
            let bytes = 0;
            let waiting = 0;
            for (let id = 0; id < header[H_COUNT]; id++)
            {
                const word = stateWordOf(id);
                let state = stateOf(word);
                if (state === GONE || !namedUnder(id, prefix))
                {
                    continue;
                }
                // A claim is no body: the owner going takes it back, as it does a
                // reservation.
                if (claimOnly(id, state))
                {
                    takeBack(id, word);
                    continue;
                }
                gone++;
                bytes += get(id, R_LENGTH);
                // A reservation the owner made and never committed, and memory
                // it held, are its alone and nobody reads them: the owner
                // going is their writer going, so their room comes back now,
                // as one held past abandonAfterMs does, and a late commit fails.
                if (state === WRITING || state === RETIRED_WRITING)
                {
                    if (takeBack(id, word))
                    {
                        continue;
                    }
                    // Committed since it was looked at, and maybe read: a body now.
                    state = stateOf(stateWordOf(id));
                    if (state === GONE)
                    {
                        continue;
                    }
                }
                // A name written anew is another record's now: its old body
                // goes when its readers leave, by no drop.
                if (state === RETIRED || state === RETIRED_WRITING || !drop(id))
                {
                    waiting++;
                }
            }
            counts.released += gone;
            counts.releasedBytes += bytes;
            return { bodies: gone, bytes, waiting };
        },

        /**
         * The clock moves; idle bodies go cold, long idle cold ones go, bodies
         * asked away go once no one reads them, records retired and left go
         * back for other names, reservations held past `abandonAfterMs` are
         * taken back, segments empty long enough are let go but one. A pass
         * looks at `SWEEP_PASS_RECORDS` records from where the last stopped
         * and cools `COOL_PASS_BYTES` of idle bodies; the rest at the sweeps
         * after, so that one call holds the keeper's thread for a part of the
         * index whatever it holds.
         */
        sweep(){
            const began = beginHold();
            sweeping = null;
            sweepRecords(SWEEP_PASS_RECORDS, COOL_PASS_BYTES, false);
            sweepTidy();
            for (const number of strict ? [...packs.keys()] : [])
            {
                flushPack(number);
            }
            sweepDisk(COMPACT_PASS_BYTES);
            noteHold('sweep', began);
        },

        /**
         * `sweep` a part at a time: one part done of the sweep under way, or of a new one; true
         * while more of it is left, for the next turn of the host's loop. A part writes 256 KiB
         * and looks at 4096 records at most, or flushes one pack; the parts of a sweep do
         * together what `sweep` does.
         *
         * @returns {boolean}
         */
        sweepPart(){
            const began = beginHold();
            const more = sweepNext();
            noteHold('sweepPart', began);
            return more;
        },

        /**
         * Writes the hot bodies the disk lacks and the index of all it holds,
         * for the next run to find: true where the disk holds them all now.
         */
        save(){
            const began = beginHold();
            const whole = saveAll();
            noteHold('save', began);
            return whole;
        },

        /**
         * `save` a part at a time: one part done of the save under way, or of a new one. Null
         * while more of it is left, for the next turn of the host's loop; then what `save`
         * answers. A part writes 256 KiB or enters 1024 records at most, or flushes one file.
         * What is put or changed once it began may be the next one's. Written, not flushed, but
         * where an only copy is kept for the next run: a tab that dies loses nothing of it, a
         * power cut may, and the next run tells what it lost (`body-sum.js`).
         *
         * @returns {boolean | null}
         */
        savePart(){
            const began = beginHold();
            const step = saving?.step ?? 'bodies';
            const most = holdPeak.savePart;
            const whole = saveNext(PART_BYTES, PART_RECORDS);
            noteHold('savePart', began);
            savePartStep = holdPeak.savePart > most ? step : savePartStep;
            return whole;
        },

        /**
         * Saves, then lets go of every file, the pack still opening too:
         * true where the save was whole. Again, what the first close said.
         */
        close(){
            if (closed)
            {
                return closedWhole;
            }
            const whole = keeper.save();
            sweeping = null;
            closed = true;
            closedWhole = whole;
            unwanted();
            unserved();
            // Closed, it answers no want any more.
            spareSaid = 0;
            arena.spare?.(0);
            disk = null;
            // Memory's only from here: a hot body the disk held stays until it
            // can be made again or is let go, an only copy for good; a cold one
            // is the next run's, on the disk, and no body of this run any more.
            // A cold only copy no whole save names where it lies (the save
            // failed, or it is this run's) would be no one's: it is brought
            // back first, room made from what can be made again.
            /** @type {number[]} */
            const unnamed = [];
            for (let id = 0; id < header[H_COUNT]; id++)
            {
                if (stateOf(stateWordOf(id)) !== COLD)
                {
                    set(id, R_FLAGS, get(id, R_FLAGS) & ~F_ON_DISK);
                    set(id, R_PACK, -1);
                }
                else if ((get(id, R_FLAGS) & F_ONLY_COPY) !== 0 && (!indexed(id)
                    || changed.has(id)))
                {
                    unnamed.push(id);
                }
            }
            for (const id of unnamed)
            {
                if (raiseRecord(id))
                {
                    set(id, R_FLAGS, get(id, R_FLAGS) & ~F_ON_DISK);
                    set(id, R_PACK, -1);
                }
                else if (stateOf(stateWordOf(id)) === COLD)
                {
                    counts.lostAtClose++;
                }
            }
            for (let id = 0; id < header[H_COUNT]; id++)
            {
                if (stateOf(stateWordOf(id)) === COLD)
                {
                    set(id, R_FLAGS, 0);
                    set(id, R_PACK, -1);
                    store(id, GONE);
                }
            }
            for (const file of [...packs.values(), ...slots.map(slot=>slot.file),
                ...readyPack ? [readyPack.file] : []])
            {
                closeFile(file);
            }
            if (pagesFile !== null)
            {
                pages?.close();
                closeFile(pagesFile);
                pagesFile = null;
            }
            packs.clear();
            live.clear();
            filled.clear();
            onDiskBytes = 0;
            // A way to the disk begun leads to a pack closed: no way now.
            outgoing.clear();
            durable.clear();
            setAside.clear();
            changed.clear();
            slots.length = 0;
            readyPack = null;
            // The disk's piece: nothing is read or written any more.
            if (ioScratchAt >= 0)
            {
                giveRange(ioScratchAt, ioScratchBytes);
                ioScratchAt = -1;
                ioScratchBytes = 0;
            }
            settleControl();
            return whole;
        },

        /**
         * The bytes the bodies in memory take there, their blocks' and own segments' whole
         * (`figures().placedBytes`): a walk of the segments alone, making nothing, for a
         * caller that asks on a timer or a frame.
         */
        placedBytes(){
            let bytes = 0;
            for (let at = 0; at < segments.length; at++)
            {
                const one = segments[at];
                if (one)
                {
                    bytes += one.buddy === null ? one.size : buddyOf(at).used();
                }
            }
            return bytes;
        },

        /**
         * What the segments hold past the bodies' blocks (`segmentBytes` less `placedBytes`),
         * in three numbers: the whole pages of the memory free between bodies
         * (`freeInsideBytes`), those free past the last body of each segment (`freeEndBytes`) -
         * both given first where room is wanted - and what is free in pages a body lies in too
         * (`holeBytes`), an own segment's rounding to a page among it.
         */
        freeInsideBytes(){
            let bytes = 0;
            for (let at = 0; at < segments.length; at++)
            {
                if (segments[at] && segmentAt(at).buddy !== null)
                {
                    bytes += buddyOf(at).freeSpans(holdUnit, insideOf(at));
                }
            }
            return bytes;
        },
        freeEndBytes(){
            let bytes = 0;
            for (let at = 0; at < segments.length; at++)
            {
                if (segments[at] && segmentAt(at).buddy !== null)
                {
                    bytes += heldPast(at, insideOf(at));
                }
            }
            return bytes;
        },
        holeBytes(){
            return heldBytes - keeper.placedBytes() - keeper.freeInsideBytes()
                - keeper.freeEndBytes();
        },

        /** Of `placedBytes`, those the bodies do not fill (`figures().roundingBytes`). */
        roundingBytes(){
            let bytes = 0;
            for (let at = 0; at < segments.length; at++)
            {
                const one = segments[at];
                if (one)
                {
                    bytes += one.buddy === null ? one.size - one.length : buddyOf(at).wasted();
                }
            }
            return bytes;
        },

        /**
         * Hot bytes, segments, cold bytes and what was done, for the report:
         * `segments` and `segmentBytes` those holding memory, `segmentsMade`
         * and `segmentsLetGo` every one taken and given back.
         */
        figures(){
            // The disk's count kept as it changed, checked against its sum: a site that
            // changed a pack's bytes past `fill` breaks the disk bound unseen otherwise.
            const summed = [...filled.values()].reduce((sum, bytes)=>sum + bytes, 0);
            if (summed !== onDiskBytes)
            {
                throw new Error(`cache: ${onDiskBytes} bytes counted on the disk, its packs`
                    + ` hold ${summed}`);
            }
            const { hot, hotBytes, cold, coldBytes } = /** @type {import('./body-counts.js')
                .BodyCount} */ (bodies.of(null, givenUp()));
            const { claiming, oldest } = claimsNow();
            const sharedOnes = [...liveSegments, ...heldSegments];
            const shares = sharedOnes.map(buddyOf);
            const ownSegments = /** @type {NonNullable<typeof segments[0]>[]} */ (
                segments.filter(one=>one?.buddy === null));
            const figures = {
                records: header[H_COUNT], names: named, freeRecords: free.length, hot, hotBytes,
                cold,
                coldBytes,
                // Every one held holds memory of the budget's: none is taken ahead.
                segments: sharedOnes.length + ownSegments.length,
                segmentBytes: heldBytes,
                placedBytes: keeper.placedBytes(),
                roundingBytes: keeper.roundingBytes(),
                // The root, the chunks of records and of names, the table, the disk's
                // piece, the room lists and the account, as the memory holds them.
                indexBytes: controlTaken,
                indexRefused,
                // Ranges the memory refused (a segment, its growth, its lists, the index):
                // no contiguous pages, where the account had the budget.
                rangesRefused,
                refusedBytes: Math.abs(refusedBytes),
                // The memory held, by the first part of its names.
                held: Object.fromEntries([...heldBy].map(([name, one])=>[name, { ...one }])),
                // The piece of the memory the disk's pieces go through.
                ioScratchBytes,
                writerReservations: writers.size,
                // Claims held now (`claim`), and how long the oldest has been held,
                // in the keeper's clock: one never lifted shows here.
                claiming,
                oldestClaimMs: oldest < 0 ? null : oldest,
                // Claims and reservations of threads said gone, taken back by another
                // thread (the repair of a gone, or a claim that found its claimer gone).
                takenBackGone: Atomics.load(header, H_TAKEN_BACK),
                // The shared segments' room lists, 9 bytes a grain: within `indexBytes`.
                metadataBytes: shares.reduce((sum, one)=>sum + one.metadataBytes(), 0),
                // The list of the oldest bodies: 12 bytes a record it has room for.
                listBytes: oldestKeys.byteLength + oldestTicks.byteLength,
                // What each body is counted as (`countUnder`): 13 bytes a record there is room for.
                countBytes: bodies.bytes(),
                // All of the keeper's own memory, charged to its kind beside the segments.
                controlBytes: control.held(),
                packs: packs.size,
                // Let go of, the file not gone yet: removal pending, or failed and
                // left to the next run.
                going: going.size,
                packsSetAside: setAside.size,
                diskBytes: onDiskBytes,
                /** What the packs may take of the disk now, and the page file's own figures. */
                diskMostBytes: packsMost(),
                pageFile: pages?.figures() ?? null,
                liveDiskBytes: [...live.values()].reduce((sum, bytes)=>sum + bytes, 0),
                ...counts,
                // Why the bodies counted in `gone` went, a count a reason.
                goneWhy: { ...goneWhy },
                // The pages it last said it may give, and whether that was as it had given less
                // than was wanted.
                spareSaid, spareRefused: spareRefusedAt >= 0,
                roomRefusal: roomRefusal === null ? null : { ...roomRefusal },
                needed: neededNow(),
                // Only copies in memory with none on the disk, as they lie: they cannot leave
                // but by a write there.
                aloneBytes: aloneBytes + stuckBytes,
                ...leftRooms === null ? {} : { watched: leftRooms.counts() },
                // Bodies brought back from the disk, by how long before each was last read.
                broughtBack: bodies.backOf(null),
                // What this run wrote to the disk, and of it what left it with no read there.
                diskWrites: /** @type {import('./body-counts.js').DiskWrites} */ (
                    bodies.writesOf(null)),
                // By bounded prefix (`hotMost`): its bodies' bytes in memory now and the most
                // there were, those past its bound as none could go, the bodies that went for
                // it, and of them those dropped as the disk refused them.
                // The longest hold of its thread by each kind of its work, in ms: a save whole or
                // a part of one, a sweep whole or a part, a prefix's bodies cooled for its bound, a
                // body brought back, bodies cooled for room.
                holdMsPeak: { ...holdPeak },
                holdMsTotal: { ...holdTotal },
                // And the longest call of the disk within each: which, on what, its ms and bytes.
                holdDiskPeak: { ...holdCalls },
                slowDiskCalls: { overMs: [...CALL_MS], read: [...slowCalls.read],
                    write: [...slowCalls.write], flush: [...slowCalls.flush],
                    truncate: [...slowCalls.truncate] },
                holdRoomPeak: roomPeakWork === null ? null : { ...roomPeakWork },
                // What the longest part of a save was at (`savePart`'s steps), '' before any.
                savePartStep,
                hotMost: Object.fromEntries(hotBounds.map(one=>[one.prefix, { most: one.most,
                    hotBytes: one.hot, hotBytesPeak: one.peak,
                    pastBytes: Math.max(0, one.hot - one.most), cooled: one.cooled,
                    cooledBytes: one.cooledBytes, dropped: one.dropped }])),
                // Entries of threads said gone: taken out of their records, or left
                // half made (`entered.js`).
                ...entries?.figures() ?? { entriesTakenOut: 0, entriesUndecided: 0 },
                account: account.figures(),
            };
            return /** @type {typeof figures & { readonly entered: number }} */ (
                Object.assign(Object.create(enteredNow), figures));
        },
    };
    if (hotCount !== null)
    {
        // Around the reserve, not in it: a keeper of no bound pays nothing for them.
        const { reserve } = keeper;
        keeper.reserve = (name, length, flags, place, owner, writer)=>{
            if (typeof name === 'string' && length > 0 && fits(length))
            {
                holdBoundOf(name, length);
            }
            const placed = reserve(name, length, flags, place, owner, writer);
            placed && countHot(place[P_ID]);
            return placed;
        };
    }
    // Its own memory counted from the start, not from its first sweep.
    settleControl();
    // What no walk of a segment's pages may meet: a reach past what its room lists cover. One no
    // longer than a page holds that page from its take, and is not walked by pages.
    reaching && watchSegments.opened?.(keeper, ()=>{
        const past = [...liveSegments, ...heldSegments].map(segmentAt)
            .find(one=>one.buddy !== null && one.reach > one.cover);
        return past === undefined ? null
            : `a segment reaches ${past.reach} bytes, its room lists ${past.cover}`;
    });
    return keeper;
}

/** @typedef {Awaited<ReturnType<typeof openKeeper>>} Keeper */
