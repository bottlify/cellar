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
 * An eviction unmaps the frame at once (FRAME_CHECK and FRAME_OUT, the null
 * frame) and writes its bytes out only once no thread holds a delta read before
 * (`quiet`): a region running on writes the page nobody has been given yet, and
 * the write is kept. A generation per frame makes an eviction or a restore that
 * outlived a free, a remap or a cancel do nothing.
 */

import { deadlineOf, mayWait, sharedOnly, waitFor, wake, whole } from './bell.js';
import { FRAME_BYTES, FRAME_CHECK, FRAME_CLOSED, FRAME_OUT, FRAME_TRIMMED, deltaOf,
    isUnmapped, mapFrame, markSeams } from './frame-table.js';
import { PAGE_BYTES, pagesAccountBytes } from './pages.js';

/** A frame's state, the low bits of its state word; the pins on it above them. */
const FREE = 0;
const RESIDENT = 1;
/** Unmapped for eviction, its page still its own, written out once quiet. */
const EVICTING = 2;
const WRITING = 3;
const ON_DISK = 4;
const RESTORING = 5;
/**
 * Mapped, its contents let go of (`discard`, an offer taken): no page, the next
 * access backs it with a zeroed one as `map` does.
 */
const ZERO = 6;
const KIND = 7;
/** Offered (`offer`), and lost once its contents went while offered: in the state word. */
const OFFERED = 8;
const LOST = 16;
const PIN = 32;

/*
 * The header's words, the frames in each state and the pins kept as they
 * change, the counters (`COUNTERS`); then each frame's words, then each page's.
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
/** The frames in each state, `K_AT + state`. */
const K_AT = 10;
const COUNTERS = /** @type {const} */ ([
    'mapped', 'freed', 'pins', 'releases', 'badReleases', 'trimmed', 'touched', 'evictions',
    'pagesOut', 'pagesIn', 'cancelled', 'stale', 'evictFailed', 'restoreFailed', 'refused',
    'realFaults', 'later', 'undropped', 'waitTimedOut', 'looked', 'recovered',
    'locksBroken', 'pinsAtGone', 'discarded', 'discardPinned', 'offered', 'reclaimedLost',
]);
const C_AT = K_AT + 7;
const HEAD_WORDS = C_AT + COUNTERS.length;
/** @param {(typeof COUNTERS)[number]} name */
const C = name=>C_AT + COUNTERS.indexOf(name);

const F_STATE = 0;
const F_GEN = 1;
const F_STAMP = 2;
const F_PAGE = 3;
/**
 * The quiet ticket an eviction waits on (`EVICTING`); the id of the opening that
 * writes or reads the frame (`WRITING`, `RESTORING`), for `gone`.
 */
const F_TICKET = 4;
const FRAME_WORDS = 5;

/** The frame a page holds, plus one; 0 for none. */
const P_OWNER = 0;
/**
 * The ticket its giving back waits on; 0 for none; the giver's id, negative, while
 * it gives it.
 */
const P_GIVE = 1;
const PAGE_WORDS = 2;

/** How long a thread waits for another's write or read of a frame before it says so. */
const BUSY_WAIT_MS = 30_000;

/**
 * The bytes the state of `count` frames over an account of `pageCount` pages
 * (`Pages.count`) takes, beside their table.
 *
 * @param {number} count @param {number} pageCount
 */
export const framesBytes = (count, pageCount)=>(HEAD_WORDS + count * FRAME_WORDS
    + pageCount * PAGE_WORDS) * 4;

/**
 * What a fault, a map or a view comes to: `ok` - done, access again (a fault's
 * frame is mapped now); `real` - not a frame this space backs, or FRAME_CHECK
 * only for a page its owner closed: the caller's own fault; `later` - room is on
 * its way: leave the section, `settle`, ask again; `failed` - not possible: no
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
 * Refuses, before anything is written, frames whose parts would write over
 * each other: the pages' account or quiet's words not of this memory, or the
 * frames' state `[at, at + bytes)` over the table, the pages' account, quiet's
 * words or the pages handed out. A host's mistake here would otherwise
 * corrupt another part's bytes in silence; checked once, at open.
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
        && (!(quiet.memory instanceof SharedArrayBuffer)
            || quiet.at + quiet.bytes > memory.buffer.byteLength
            || Atomics.load(new Int32Array(quiet.memory, quiet.at, 2), 1)
                !== Atomics.load(new Int32Array(memory.buffer, quiet.at, 2), 1)))
    {
        throw new RangeError('frames: quiet\'s words are not in the memory');
    }
    /** @type {[string, number, number][]} */
    const parts = [['the pages\' account', pages.at, pagesAccountBytes(pages.count)],
        ['quiet\'s words', quiet.at, quiet.bytes],
        ['the table', table.byteOffset, table.byteLength],
        ['the pages', pages.first * PAGE_BYTES, pages.count * PAGE_BYTES]];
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
 * Opens the frames of a virtual space. Every thread that maps, reads or faults
 * opens them the same way over the same memory.
 *
 * @param {Object} options
 * @param {WebAssembly.Memory} options.memory  the one memory
 * @param {import('./frame-table.js').FrameTable} options.table  the frame table, a view of
 *     `memory`, one entry a frame of the space (65 536 at most: 4 GiB)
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
 * @param {boolean} [options.debug]  views revoked at `release`, so a use after it throws
 */
export function openFrames({ memory, table, at, nullFrame, base = 0, pages, quiet,
    pageFile = null, prefix = 'frames/', debug = false })
{
    sharedOnly(memory.buffer, 'frames');
    const count = table.length;
    const ram = pages.count;
    if (!(count > 0 && count <= 0x10000 && Number.isInteger(at) && at >= 0 && at % 4 === 0
        && at + framesBytes(count, ram) <= memory.buffer.byteLength
        && Number.isInteger(base) && base % FRAME_BYTES === 0 && base >= 0
        && Number.isInteger(nullFrame) && nullFrame >= 0 && nullFrame % FRAME_BYTES === 0))
    {
        throw new RangeError(`frames: ${count} frames, their state at ${at}, base ${base},`
            + ` the null frame at ${nullFrame}`);
    }
    apart(memory, table, at, framesBytes(count, ram), pages, quiet);
    const words = new Int32Array(memory.buffer, at, framesBytes(count, ram) / 4);
    const said = Atomics.compareExchange(words, H_COUNT, 0, count);
    if (said !== 0 && said !== count)
    {
        throw new RangeError(`frames: the state at ${at} is of ${said} frames, not ${count}`);
    }
    // A table of another memory: the state's count read through the table's
    // buffer is not the count just said. (One of the same layout holding the
    // same count there passes: a check, not a proof.)
    if (table.buffer !== memory.buffer && (at + 4 * (H_COUNT + 1) > table.buffer.byteLength
        || Atomics.load(new Int32Array(table.buffer, at, H_COUNT + 1), H_COUNT) !== count))
    {
        throw new RangeError('frames: the table is no view of the memory as it is now');
    }
    const PAGES_AT = HEAD_WORDS + count * FRAME_WORDS - pages.first * PAGE_WORDS;
    const canWait = mayWait();
    /**
     * This opening's id, its pages' opening's (`Pages.id`): what its lock holds, its
     * busy frames say and its pages taken and not placed say, so one `gone` reaches
     * them all.
     */
    const id = pages.id;
    /** @param {number} frame @param {number} word */
    const fw = (frame, word)=>HEAD_WORDS + frame * FRAME_WORDS + word;
    /** @param {number} page @param {number} word */
    const pw = (page, word)=>PAGES_AT + page * PAGE_WORDS + word;
    /** @param {number} frame */
    const stateOf = frame=>Atomics.load(words, fw(frame, F_STATE));
    /** @param {number} frame @param {number} word @param {number} value */
    const put = (frame, word, value)=>{
        Atomics.store(words, fw(frame, word), value);
    };
    /** @param {number} frame @param {number} word */
    const get = (frame, word)=>Atomics.load(words, fw(frame, word));
    /** Whether state `state` is one room is made from first: offered, resident, unpinned. @param {number} state */
    const takeableNow = state=>(state === (RESIDENT | OFFERED) ? 1 : 0);
    /** A state word without its offer's flags: its kind and its pins. @param {number} frame */
    const flagless = frame=>stateOf(frame) & ~(OFFERED | LOST);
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
        const was = stateOf(frame);
        put(frame, F_STATE, state);
        Atomics.sub(words, K_AT + (was & KIND), 1);
        Atomics.add(words, K_AT + (state & KIND), 1);
        if ((state ^ was) >= PIN)
        {
            Atomics.add(words, H_PINS, (state >>> 5) - (was >>> 5));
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
        wake(words, fw(frame, F_STATE), H_SLEEPS);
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
        Atomics.store(words, pw(page, P_OWNER), frame + 1);
    };
    /** @param {number} page */
    const physicalOf = page=>page * FRAME_BYTES - base;
    /** @param {number} page */
    const bytesOfPage = page=>new Uint8Array(memory.buffer, page * FRAME_BYTES, FRAME_BYTES);
    /** @param {number} frame @param {number} generation */
    const nameOf = (frame, generation)=>`${prefix}${frame}.${generation >>> 0}`;

    // Held around a few stores of one frame's words and entries: never over a wait,
    // the disk or a scan. A spin with no pause: the holder only stores words.
    const lock = ()=>{
        while (Atomics.compareExchange(words, H_LOCK, 0, id) !== 0)
        {
            // Spun.
        }
    };
    const unlock = ()=>{
        Atomics.store(words, H_LOCK, 0);
    };
    /**
     * @template T @param {() => T} work @returns {T}
     */
    const locked = work=>{
        lock();
        try
        {
            return work();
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
        mapTo(frame, get(frame, F_PAGE), (Atomics.load(table, frame) & FRAME_CLOSED) | trimmed);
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
        Atomics.add(words, H_GIVING, 1);
        own(page, -1);
    };
    // The frames `[from, from + length)` lies in, left here by `rangeOf`: no array
    // made for a pin or a view.
    let rangeFirst = 0;
    let rangeCount = 0;
    /** @param {number} from @param {number} length */
    const rangeOf = (from, length)=>{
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
     * Pages for the `length` frames from `first`, one run where it can be: after the
     * page of the frame before it, else any run, else page by page. As many as were
     * there, with whether each was given before.
     *
     * @param {number} first @param {number} length
     * @returns {{ page: number, given: boolean }[]}
     */
    const takeFor = (first, length)=>{
        const before = first > 0 && (stateOf(first - 1) & KIND) === RESIDENT
            ? get(first - 1, F_PAGE) : -1;
        const run = (before >= 0 ? pages.takeAt(before + 1, length) : null)
            ?? (length > 1 ? pages.takeRun(length) : null);
        if (run !== null)
        {
            return Array.from({ length }, (_, k)=>({ page: run.page + k,
                given: run.given.includes(run.page + k) }));
        }
        /** @type {{ page: number, given: boolean }[]} */
        const got = [];
        for (let k = 0; k < length; k++)
        {
            const one = pages.take();
            if (one === null)
            {
                break;
            }
            got.push(one);
        }
        return got;
    };

    /**
     * Frame `frame` unmapped for eviction, where it is resident and not pinned: its
     * page written out once quiet (`writeOut`), by the first thread with a page file
     * that settles after it (`settle`); or, not `write`, its contents let go of - the
     * page given back once quiet with nothing written, the frame zero (`ZERO`). Under
     * the lock. Whether it began.
     *
     * @param {number} frame @param {boolean} [write]
     */
    const beginEvict = (frame, write = true)=>{
        if (flagless(frame) !== RESIDENT || (write && pageFile === null))
        {
            return false;
        }
        mapFrame(table, nullFrame, frame, -1,
            FRAME_OUT | (Atomics.load(table, frame) & FRAME_CLOSED));
        if (!write)
        {
            put(frame, F_GEN, get(frame, F_GEN) + 1);
            giveWhenQuiet(get(frame, F_PAGE));
            setZero(frame);
            return true;
        }
        // The ticket after the entry is stored: who enters later sees it unmapped.
        put(frame, F_TICKET, quiet.ticket());
        kindTo(frame, EVICTING);
        count1('evictions');
        return true;
    };
    /**
     * Frame `frame`, its contents let go of, zero from now on: lost, where it was
     * offered. Under the lock.
     *
     * @param {number} frame
     */
    const setZero = frame=>{
        const state = stateOf(frame);
        setState(frame, (state & ~KIND) | ZERO | ((state & OFFERED) !== 0 ? LOST : 0));
        count1('discarded');
    };
    /**
     * `beginEvict` under a lock of its own; not `write`, a frame busy or on the disk
     * is let go of too: a write going on is stale and drops what it wrote, a read
     * going on is stale, a copy on the disk is dropped (named in `dropped`).
     *
     * @param {number} frame @param {boolean} [write] @param {string[]} [dropped]
     */
    const evictOne = (frame, write = true, dropped = [])=>{
        lock();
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
                    giveWhenQuiet(get(frame, F_PAGE));
                }
                else if (kind === ON_DISK || kind === RESTORING)
                {
                    dropped.push(nameOf(frame, generation));
                }
                // WRITING: its writer finds its generation gone, gives the page back
                // and drops what it wrote; RESTORING: its reader finds it stale.
                setZero(frame);
                begun = true;
            }
        }
        unlock();
        return begun;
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
        lock();
        const generation = get(frame, F_GEN);
        const page = get(frame, F_PAGE);
        const started = flagless(frame) === EVICTING;
        if (started)
        {
            put(frame, F_TICKET, id);
            kindTo(frame, WRITING);
        }
        unlock();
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
        lock();
        const freed = get(frame, F_GEN) !== generation;
        if (freed || written)
        {
            // Given first, its record after, the state last: a thread that ends between
            // any two leaves what `repair` reads right. Freed while it was written: past
            // quiet, nobody maps the page.
            pages.give(page);
            own(page, -1);
        }
        if (!freed && written)
        {
            kindTo(frame, ON_DISK);
            count1('pagesOut');
        }
        else if (!freed)
        {
            remap(frame, 0);
            kindTo(frame, RESIDENT);
            count1('evictFailed');
        }
        unlock();
        if (freed)
        {
            count1('stale');
            if (written)
            {
                pageFile?.drop(name);
            }
        }
    };

    /**
     * Does the work that waited for quiet and may be done now, whichever thread asked
     * for it: pages given back, and - where this thread has a page file - frames
     * written out. Walks the RAM's pages, and only where such work waits. How much of
     * it still waits, of every thread's.
     */
    const settle = ()=>{
        if (Atomics.load(words, H_GIVING) > 0)
        {
            for (let page = pages.first; page < pages.first + ram; page++)
            {
                const ticket = Atomics.load(words, pw(page, P_GIVE));
                if (ticket > 0 && quiet.passed(ticket))
                {
                    // The giver named in the word while it gives: one that ends between
                    // is finished by `gone`, never lost.
                    lock();
                    if (Atomics.compareExchange(words, pw(page, P_GIVE), ticket, -id) === ticket)
                    {
                        pages.give(page);
                        Atomics.store(words, pw(page, P_GIVE), 0);
                        Atomics.sub(words, H_GIVING, 1);
                    }
                    unlock();
                }
            }
        }
        if (pageFile !== null && inState(EVICTING) > 0)
        {
            for (let page = pages.first; page < pages.first + ram; page++)
            {
                const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
                if (frame >= 0 && flagless(frame) === EVICTING
                    && quiet.passed(get(frame, F_TICKET)))
                {
                    writeOut(frame);
                }
            }
        }
        return Atomics.load(words, H_GIVING) + inState(EVICTING);
    };

    /**
     * The clock: from its hand, `most` pages of the RAM looked at at most, each under
     * the lock alone. A resident frame not pinned is trimmed where it is not - a
     * second chance - and, where `wanted` > 0, evicted where it still is (or at once,
     * `force`: frames used again as fast as they are trimmed), until `wanted`
     * evictions began. How many began.
     *
     * @param {number} wanted @param {number} most @param {boolean} [force]
     */
    const clock = (wanted, most, force = false)=>{
        const pass = Atomics.load(words, H_PASS);
        let begun = 0;
        let looked = 0;
        // A trim looks at all it was given; room, until it is begun.
        const enough = wanted === 0 ? Infinity : wanted;
        for (; looked < most && begun < enough; looked++)
        {
            const page = pages.first + Atomics.add(words, H_HAND, 1) % ram;
            const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
            if (frame < 0 || flagless(frame) !== RESIDENT)
            {
                continue;
            }
            lock();
            if (flagless(frame) === RESIDENT && get(frame, F_PAGE) === page)
            {
                if ((Atomics.load(table, frame) & FRAME_TRIMMED) === 0 && !force)
                {
                    remap(frame, FRAME_TRIMMED);
                    put(frame, F_STAMP, pass);
                    count1('trimmed');
                }
                else if (wanted > 0)
                {
                    begun += beginEvict(frame) ? 1 : 0;
                }
            }
            unlock();
        }
        count1('looked', looked);
        return begun;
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
        let free = pages.free();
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
                if (frame >= 0 && stateOf(frame) === (RESIDENT | OFFERED))
                {
                    takeable--;
                    begun += evictOne(frame, false) ? 1 : 0;
                }
            }
            count1('looked', looked);
            settle();
            free = pages.free();
        }
        if (free < wanted)
        {
            // Twice round the RAM at most, the first lap trimming what the second evicts;
            // a third takes any frame not pinned, where all were used again meanwhile.
            const laps = clock(wanted - free, 2 * ram);
            begun += laps < wanted - free ? laps + clock(wanted - free - laps, ram, true) : laps;
            settle();
            free = pages.free();
        }
        if (free >= wanted)
        {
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
        if (!canWait)
        {
            count1('later');
            return 'later';
        }
        if (waitFor(words, fw(frame, F_STATE), state, H_SLEEPS, deadlineOf(BUSY_WAIT_MS))
            === 'timed-out')
        {
            count1('waitTimedOut');
            return 'failed';
        }
        return 'ok';
    };

    /**
     * Frames read back from the page file and mapped, those of the `length` from
     * `first` that are on the disk: pages taken as one run where they can be.
     *
     * @param {number} first @param {number} length @returns {FrameAnswer}
     */
    const restore = (first, length)=>{
        if (pageFile === null)
        {
            count1('restoreFailed');
            return 'failed';
        }
        /** The generation of each frame taken to read back, -1 for one not on the disk. */
        const generations = locked(()=>Array.from({ length }, (_, k)=>{
            if (flagless(first + k) !== ON_DISK)
            {
                return -1;
            }
            // Its reader named before it is busy: an opening gone is found by it.
            put(first + k, F_TICKET, id);
            kindTo(first + k, RESTORING);
            return get(first + k, F_GEN);
        }));
        const wanted = generations.filter(one=>one !== -1).length;
        if (wanted === 0)
        {
            return 'ok';
        }
        const got = takeFor(first, wanted);
        if (got.length < wanted)
        {
            for (const one of got)
            {
                pages.give(one.page);
            }
            // Back to the disk's state, as they were, and room made for them.
            locked(()=>generations.forEach((generation, k)=>{
                if (generation !== -1 && get(first + k, F_GEN) === generation)
                {
                    kindTo(first + k, ON_DISK);
                }
            }));
            const room = makeRoom(wanted);
            return room === 'ok' ? restore(first, length) : room;
        }
        // Each page its frame's while it is read, the reader named: an opening gone
        // mid-read is found by its pages (`gone`).
        lock();
        for (let k = 0, next = 0; k < length; k++)
        {
            if (generations[k] !== -1 && get(first + k, F_GEN) === generations[k])
            {
                put(first + k, F_PAGE, got[next].page);
                put(first + k, F_TICKET, id);
                own(got[next].page, first + k);
                pages.placed(got[next].page);
            }
            next += generations[k] === -1 ? 0 : 1;
        }
        unlock();
        /** @type {FrameAnswer} */
        let answer = 'ok';
        for (let k = 0, next = 0; k < length; k++)
        {
            if (generations[k] === -1)
            {
                continue;
            }
            const frame = first + k;
            const page = got[next++].page;
            const name = nameOf(frame, generations[k]);
            let read = false;
            try
            {
                read = pageFile.restore(name, bytesOfPage(page));
            }
            catch {
                // Said below.
            }
            lock();
            // Freed meanwhile (its copy maybe dropped before it was read): nothing
            // failed, the frame is just not this read's any more.
            const stale = get(frame, F_GEN) !== generations[k] || flagless(frame) !== RESTORING;
            if (!stale && read)
            {
                mapTo(frame, page, Atomics.load(table, frame) & FRAME_CLOSED);
                kindTo(frame, RESIDENT);
                // A generation of its own: the next eviction's copy is not the one this
                // thread drops below, after the lock is let go.
                put(frame, F_GEN, generations[k] + 1);
                count1('pagesIn');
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
            if (!stale && !read)
            {
                kindTo(frame, ON_DISK);
                count1('restoreFailed');
                answer = 'failed';
            }
            unlock();
            if (!stale && read)
            {
                // The copy on the disk is of no use now: the frame is in memory.
                pageFile.drop(name);
            }
            count1('stale', stale ? 1 : 0);
        }
        return answer;
    };

    /**
     * Pins the frames of `[first, first + length)`, each read back first where it is
     * on the disk: `ok` with every one pinned and resident, else none pinned. A
     * resident range makes nothing.
     *
     * @param {number} first @param {number} length @returns {FrameAnswer}
     */
    const pinFrames = (first, length)=>{
        for (;;)
        {
            /** The first frame not pinnable now, or -1, and what it is. */
            let blocked = -1;
            let blockedState = 0;
            lock();
            for (let frame = first; frame < first + length && blocked < 0; frame++)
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
                    blocked = frame;
                    blockedState = state;
                }
            }
            if (blocked < 0)
            {
                for (let frame = first; frame < first + length; frame++)
                {
                    if ((Atomics.load(table, frame) & FRAME_TRIMMED) !== 0)
                    {
                        remap(frame, 0);
                    }
                    setState(frame, stateOf(frame) + PIN);
                }
                unlock();
                count1('pins', length);
                return 'ok';
            }
            unlock();
            const kind = blockedState & KIND;
            if (kind === FREE)
            {
                count1('realFaults');
                return 'real';
            }
            /** @type {FrameAnswer} */
            let got;
            if (kind === ZERO)
            {
                got = frames.map(blocked * FRAME_BYTES, FRAME_BYTES);
            }
            else if (kind === ON_DISK)
            {
                // The run of frames on the disk from it read back together.
                let end = blocked + 1;
                while (end < first + length && (stateOf(end) & KIND) === ON_DISK)
                {
                    end++;
                }
                got = restore(blocked, end - blocked);
            }
            else
            {
                got = waitBusy(blocked, blockedState);
            }
            if (got !== 'ok')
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
     * Where the run of pages from virtual `address` ends, `end` at most: the frames
     * after its own whose pages follow one another.
     *
     * @param {number} address @param {number} end
     */
    const runEnd = (address, end)=>{
        // Shifts, not divisions: a quotient may be a double made on the heap.
        let reach = ((address >>> 16) + 1) * FRAME_BYTES;
        while (reach < end && get(reach >>> 16, F_PAGE) === get((reach >>> 16) - 1, F_PAGE) + 1)
        {
            reach += FRAME_BYTES;
        }
        return Math.min(reach, end);
    };

    /**
     * The threads that hold back the oldest work waiting for quiet (`Quiet.holders`):
     * none where nothing waits. A wait that never ends names its thread here. Walks
     * the RAM's pages, only where work waits.
     */
    const heldBy = ()=>{
        let oldest = 0;
        if (Atomics.load(words, H_GIVING) > 0 || inState(EVICTING) > 0)
        {
            for (let page = pages.first; page < pages.first + ram; page++)
            {
                const giving = Atomics.load(words, pw(page, P_GIVE));
                const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
                const evicting = frame >= 0 && flagless(frame) === EVICTING
                    ? get(frame, F_TICKET) : 0;
                for (const ticket of [giving, evicting])
                {
                    oldest = ticket === 0 ? oldest : oldest === 0 ? ticket
                        : quiet.older(oldest, ticket);
                }
            }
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
        for (let frame = 0; frame < count; frame++)
        {
            const state = stateOf(frame);
            const kind = state & KIND;
            const page = get(frame, F_PAGE);
            const entry = Atomics.load(table, frame);
            // Its page still its own: recorded, taken as it was, and not on its way back.
            const kept = owns(page, frame) && stillOurs(page, dead)
                && Atomics.load(words, pw(page, P_GIVE)) === 0;
            const deads = (kind === WRITING || kind === RESTORING)
                && get(frame, F_TICKET) === dead;
            let now = state;
            if (kind === RESIDENT || kind === EVICTING)
            {
                if (!kept)
                {
                    // Its unmap or its discard was cut short: finished - unmapped, or
                    // still mapped with its contents gone, as its entry says.
                    letGo(frame, page);
                    now = (entry & FRAME_OUT) === 0 ? FREE
                        : ZERO | ((state & OFFERED) !== 0 ? OFFERED | LOST : 0);
                }
                else if (kind === RESIDENT && ((entry & FRAME_OUT) !== 0
                    || ((frame * FRAME_BYTES + deltaOf(entry)) >>> 0) !== physicalOf(page)))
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
                if (kept)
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
                letGo(frame, page);
                now = state - RESTORING + ON_DISK;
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
            const outBits = FRAME_OUT | (Atomics.load(table, frame) & FRAME_CLOSED);
            if ((now & KIND) === FREE && !isUnmapped(Atomics.load(table, frame), frame, nullFrame))
            {
                mapFrame(table, nullFrame, frame, -1);
            }
            else if (((now & KIND) === ON_DISK || (now & KIND) === RESTORING
                || (now & KIND) === ZERO) && (Atomics.load(table, frame) & FRAME_OUT) === 0)
            {
                mapFrame(table, nullFrame, frame, -1, outBits);
            }
            wake(words, fw(frame, F_STATE), H_SLEEPS);
        }
        // A page recorded as a frame's that is not that frame's page, or by no frame.
        for (let page = pages.first; page < pages.first + ram; page++)
        {
            const frame = Atomics.load(words, pw(page, P_OWNER)) - 1;
            if (frame >= 0 && get(frame, F_PAGE) !== page)
            {
                letGo(frame, page);
            }
        }
        // The counts made again from the words.
        const kinds = [0, 0, 0, 0, 0, 0, 0];
        let pinned = 0;
        let pins = 0;
        let offered = 0;
        let takeable = 0;
        for (let frame = 0; frame < count; frame++)
        {
            const state = stateOf(frame);
            kinds[state & KIND]++;
            pinned += state >= PIN ? 1 : 0;
            pins += state >>> 5;
            offered += (state & OFFERED) !== 0 ? 1 : 0;
            takeable += takeableNow(state);
        }
        Atomics.store(words, H_OFFERED, offered);
        Atomics.store(words, H_TAKEABLE, takeable);
        kinds[FREE] -= count;
        kinds.forEach((one, kind)=>Atomics.store(words, K_AT + kind, one));
        Atomics.store(words, H_PINNED, pinned);
        Atomics.store(words, H_PINS, pins);
        let giving = 0;
        for (let page = pages.first; page < pages.first + ram; page++)
        {
            giving += Atomics.load(words, pw(page, P_GIVE)) !== 0 ? 1 : 0;
        }
        Atomics.store(words, H_GIVING, giving);
        markSeams(table, 0, count - 1);
        return changed;
    };

    /**
     * Whether frame `frame` is one `map` backs: not mapped, or mapped with its
     * contents let go of (`ZERO`) - the one way a frame comes to a zeroed page.
     *
     * @param {number} frame
     */
    const backable = frame=>flagless(frame) === FREE || flagless(frame) === ZERO;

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
            const end = rangeFirst + rangeCount;
            for (let frame = rangeFirst; frame < end;)
            {
                if (!backable(frame))
                {
                    frame++;
                    continue;
                }
                if (flagless(frame) === FREE
                    && !isUnmapped(Atomics.load(table, frame), frame, nullFrame))
                {
                    count1('refused');
                    return 'failed';
                }
                let last = frame + 1;
                while (last < end && backable(last))
                {
                    last++;
                }
                const got = takeFor(frame, last - frame);
                lock();
                for (let k = 0; k < got.length; k++)
                {
                    const placed = frame + k;
                    const { page, given } = got[k];
                    // Another thread mapped it meanwhile: the page is not needed.
                    if (!backable(placed))
                    {
                        pages.give(page);
                        continue;
                    }
                    if (given)
                    {
                        bytesOfPage(page).fill(0);
                    }
                    put(placed, F_PAGE, page);
                    own(page, placed);
                    pages.placed(page);
                    put(placed, F_GEN, get(placed, F_GEN) + 1);
                    mapTo(placed, page, 0);
                    kindTo(placed, RESIDENT);
                    count1('mapped');
                }
                unlock();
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
            lock();
            let done = true;
            for (let frame = first; frame < end && done; frame++)
            {
                done = stateOf(frame) < PIN;
            }
            for (let frame = done ? first : end; frame < end; frame++)
            {
                const kind = stateOf(frame) & KIND;
                if (kind === FREE)
                {
                    continue;
                }
                const generation = get(frame, F_GEN);
                put(frame, F_GEN, generation + 1);
                mapFrame(table, nullFrame, frame, -1);
                if (kind === RESIDENT || kind === EVICTING)
                {
                    giveWhenQuiet(get(frame, F_PAGE));
                }
                else if (kind === ON_DISK || kind === RESTORING)
                {
                    dropped.push(nameOf(frame, generation));
                }
                // WRITING: its writer gives the page back and drops what it wrote.
                setState(frame, FREE);
                count1('freed');
            }
            unlock();
            if (!done)
            {
                count1('refused');
                return false;
            }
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
            const state = stateOf(frame);
            const kind = state & KIND;
            if (kind === FREE)
            {
                count1('realFaults');
                return 'real';
            }
            if (kind === ON_DISK)
            {
                return restore(frame, 1);
            }
            if (kind === ZERO)
            {
                return frames.map(frame * FRAME_BYTES, FRAME_BYTES);
            }
            if (kind === WRITING || kind === RESTORING)
            {
                return waitBusy(frame, state);
            }
            lock();
            const now = stateOf(frame) & KIND;
            const entry = Atomics.load(table, frame);
            /** @type {FrameAnswer} */
            let answer = 'ok';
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
                answer = 'real';
            }
            // Else changed meanwhile by another thread: access again.
            unlock();
            return answer;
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
         * @param {number} from @param {number} length
         */
        release(from, length){
            rangeOf(from, length);
            const end = rangeFirst + rangeCount;
            lock();
            let done = true;
            for (let frame = rangeFirst; frame < end && done; frame++)
            {
                done = stateOf(frame) >= PIN;
            }
            for (let frame = done ? rangeFirst : end; frame < end; frame++)
            {
                setState(frame, stateOf(frame) - PIN);
            }
            unlock();
            if (!done)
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
                const piece = new Uint8Array(memory.buffer,
                    get(address >>> 16, F_PAGE) * FRAME_BYTES + (address & 0xffff), end - address);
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
         * @param {number} address
         */
        where: address=>get(address >>> 16, F_PAGE) * FRAME_BYTES + (address & 0xffff),
        /**
         * Where the run of pages from `address` ends, `end` at most: the frames
         * after its own whose pages follow one another. For a pinned range.
         */
        runEnd,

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
            lock();
            for (let frame = rangeFirst, end = rangeFirst + rangeCount; frame < end; frame++)
            {
                const state = stateOf(frame);
                if ((state & KIND) !== FREE && (state & OFFERED) === 0)
                {
                    setState(frame, state | OFFERED);
                    offered++;
                }
            }
            unlock();
            count1('offered', offered);
            return offered;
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
            lock();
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
            unlock();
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
                    || (Atomics.load(table, frame) & FRAME_TRIMMED) === 0
                    || get(frame, F_STAMP) - pass >= 0)
                {
                    continue;
                }
                const stamp = get(frame, F_STAMP);
                let k = stamps.length;
                while (k > 0 && stamps[k - 1] - stamp > 0)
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
            for (const frame of chosen)
            {
                begun += evictOne(frame) ? 1 : 0;
            }
            settle();
            return begun;
        },

        settle,

        /** This opening's id: what the host keeps for `gone`, and the lock says (`lockedBy`). */
        id,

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
            if (opening === id || !(Number.isInteger(opening) && opening > 0))
            {
                throw new RangeError(`frames: opening ${opening} is not another's`);
            }
            // Died holding the lock: a section of its was cut short somewhere. Died
            // anywhere, a step of its may be: the repair is the same.
            if (Atomics.compareExchange(words, H_LOCK, opening, 0) === opening)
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
            const figures = /** @type {Record<(typeof COUNTERS)[number], number>} */ (
                Object.fromEntries(COUNTERS.map(name=>[name, Atomics.load(words, C(name))])));
            return { ...figures, resident: inState(RESIDENT), evicting: inState(EVICTING),
                writing: inState(WRITING), onDisk: inState(ON_DISK),
                restoring: inState(RESTORING), zero: inState(ZERO),
                offeredNow: Atomics.load(words, H_OFFERED),
                takeableNow: Atomics.load(words, H_TAKEABLE), pinned: Atomics.load(words, H_PINNED),
                pinsNow: Atomics.load(words, H_PINS), giving: Atomics.load(words, H_GIVING),
                pass: Atomics.load(words, H_PASS), lockedBy: Atomics.load(words, H_LOCK),
                heldBy: heldBy(), pages: pages.figures() };
        },
    };
    return frames;
}

/** @typedef {ReturnType<typeof openFrames>} Frames */
