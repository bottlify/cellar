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
 * so every thread that opens the frames sees and changes one state with
 * Atomics, under one short lock word that is never held over a wait or the
 * disk. A thread keeps only its own pending work (`quiet`).
 *
 * Wasm has no accessed bit, so use is learnt as a system without one learns
 * it: a trim pass marks a bounded batch of frames FRAME_TRIMMED (FRAME_CHECK with it), and
 * the next access to one takes the slow path, whose `fault` clears it - no
 * disk. A frame still trimmed at a later pass was not used since: it is
 * evicted first, oldest first. A pinned frame is never trimmed or evicted.
 *
 * An eviction unmaps the frame at once (FRAME_CHECK and FRAME_OUT, the null frame) and
 * writes its bytes out only once no thread holds a delta read before
 * (`quiet`): a region running on writes the page nobody has been given yet,
 * and the write is kept. A generation per frame makes an eviction or a
 * restore that outlived a free, a remap or a cancel do nothing.
 */

import { deadlineOf, mayWait, waitFor, wake } from './bell.js';
import { FRAME_BYTES, FRAME_CHECK, FRAME_CLOSED, FRAME_OUT, FRAME_TRIMMED, isUnmapped,
    mapFrame } from './frame-table.js';

/*
 * The header's words, then the counters (`COUNTERS`), then each frame's words,
 * then a word a page of the account: the ticket of its giving back, 0 for none.
 */
const H_COUNT = 0;
const H_LOCK = 1;
const H_SLEEPS = 2;
const H_PASS = 3;
const H_HAND = 4;
/** Pages given back once quiet, not yet. */
const H_GIVING = 5;
/** Frames unmapped for eviction, not yet written out. */
const H_EVICTING = 6;
const COUNTERS = /** @type {const} */ ([
    'mapped', 'freed', 'pins', 'releases', 'badReleases', 'trimmed', 'touched', 'evictions',
    'pagesOut', 'pagesIn', 'cancelled', 'stale', 'evictFailed', 'restoreFailed', 'refused',
    'realFaults', 'later', 'undropped', 'waitTimedOut',
]);
const C_AT = 8;
const HEAD_WORDS = C_AT + COUNTERS.length;

const F_STATE = 0;
const F_GEN = 1;
const F_STAMP = 2;
const F_PAGE = 3;
/** The quiet ticket an eviction waits on (`EVICTING`). */
const F_TICKET = 4;
const FRAME_WORDS = 5;

/** A frame's state, the low bits of its state word; the pins on it above them. */
const FREE = 0;
const RESIDENT = 1;
/** Unmapped for eviction, its page still its own, written out once quiet. */
const EVICTING = 2;
const WRITING = 3;
const ON_DISK = 4;
const RESTORING = 5;
const KIND = 15;
const PIN = 16;

/** How long a thread waits for another's write or read of a frame before it says so. */
const BUSY_WAIT_MS = 30_000;

/**
 * The bytes the state of `count` frames over an account of `pageCount` pages
 * (`Pages.count`) takes, beside their table.
 *
 * @param {number} count @param {number} pageCount
 */
export const framesBytes = (count, pageCount)=>(HEAD_WORDS + count * FRAME_WORDS + pageCount)
    * 4;

/**
 * What a fault, a map or a view comes to: `ok` - done, access again (a fault's
 * frame is mapped now); `real` - not a frame this space backs, or FRAME_CHECK only for
 * a page its owner closed: the caller's own fault; `later` - room is being made
 * (an eviction waits until no thread holds an old delta): leave the section,
 * `settle`, ask again; `failed` - not possible: no room and nothing to evict,
 * the page file refused, or a frame another thread had busy did not come back
 * in time; counted.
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
    const count = table.length;
    if (!(count > 0 && count <= 0x10000 && Number.isInteger(at) && at >= 0 && at % 4 === 0
        && at + framesBytes(count, pages.count) <= memory.buffer.byteLength
        && Number.isInteger(base) && base % FRAME_BYTES === 0 && base >= 0
        && Number.isInteger(nullFrame) && nullFrame >= 0 && nullFrame % FRAME_BYTES === 0))
    {
        throw new RangeError(`frames: ${count} frames, their state at ${at}, base ${base},`
            + ` the null frame at ${nullFrame}`);
    }
    const words = new Int32Array(memory.buffer, at, HEAD_WORDS + count * FRAME_WORDS
        + pages.count);
    /** Where the pages' giving tickets begin among `words`. */
    const GIVES = HEAD_WORDS + count * FRAME_WORDS;
    const said = Atomics.compareExchange(words, H_COUNT, 0, count);
    if (said !== 0 && said !== count)
    {
        throw new RangeError(`frames: the state at ${at} is of ${said} frames, not ${count}`);
    }
    const canWait = mayWait();
    /** @param {number} frame @param {number} word */
    const fw = (frame, word)=>HEAD_WORDS + frame * FRAME_WORDS + word;
    /** @param {number} frame */
    const stateOf = frame=>Atomics.load(words, fw(frame, F_STATE));
    /** @param {number} frame @param {number} word @param {number} value */
    const put = (frame, word, value)=>{
        Atomics.store(words, fw(frame, word), value);
    };
    /** @param {number} frame @param {number} word */
    const get = (frame, word)=>Atomics.load(words, fw(frame, word));
    /** @param {(typeof COUNTERS)[number]} name @param {number} [by] */
    const count1 = (name, by = 1)=>{
        Atomics.add(words, C_AT + COUNTERS.indexOf(name), by);
    };
    /** A frame's state changed: whoever waits on it looks again. @param {number} frame @param {number} state */
    const setState = (frame, state)=>{
        put(frame, F_STATE, state);
        wake(words, fw(frame, F_STATE), H_SLEEPS);
    };
    /** @param {number} page */
    const physicalOf = page=>page * FRAME_BYTES - base;
    /** @param {number} page */
    const bytesOfPage = page=>new Uint8Array(memory.buffer, page * FRAME_BYTES, FRAME_BYTES);
    /** @param {number} frame @param {number} generation */
    const nameOf = (frame, generation)=>`${prefix}${frame}.${generation >>> 0}`;

    // Held around a few stores of one frame's words and entries: never over a wait.
    const lock = ()=>{
        while (Atomics.compareExchange(words, H_LOCK, 0, 1) !== 0)
        {
            // Spun: the holder only stores words.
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
     * A page given back once no thread holds a delta that led to it: its ticket kept
     * in the memory, so whichever thread settles after the quiet gives it.
     *
     * @param {number} page
     */
    const giveWhenQuiet = page=>{
        Atomics.add(words, H_GIVING, 1);
        Atomics.store(words, GIVES + page - pages.first, quiet.ticket());
    };
    /** A frame leaves `EVICTING`, its write-out no longer waited for. @param {number} frame @param {number} state */
    const leaveEvicting = (frame, state)=>{
        Atomics.sub(words, H_EVICTING, 1);
        setState(frame, state);
    };
    /**
     * The work that waited for quiet and may be done now, by this thread whoever
     * asked for it: pages given back, and - where this thread has a page file -
     * frames written out. How much still waits, of every thread's.
     */
    const settle = ()=>{
        if (Atomics.load(words, H_GIVING) > 0)
        {
            for (let k = 0; k < pages.count; k++)
            {
                const ticket = Atomics.load(words, GIVES + k);
                if (ticket !== 0 && quiet.passed(ticket)
                    && Atomics.compareExchange(words, GIVES + k, ticket, 0) === ticket)
                {
                    pages.give(pages.first + k);
                    Atomics.sub(words, H_GIVING, 1);
                }
            }
        }
        if (pageFile !== null && Atomics.load(words, H_EVICTING) > 0)
        {
            for (let frame = 0; frame < count; frame++)
            {
                if (stateOf(frame) === EVICTING && quiet.passed(get(frame, F_TICKET)))
                {
                    writeOut(frame, get(frame, F_GEN), get(frame, F_PAGE));
                }
            }
        }
        return Atomics.load(words, H_GIVING) + Atomics.load(words, H_EVICTING);
    };
    /**
     * The frames `[from, from + length)` lies in: the first and how many.
     *
     * @param {number} from @param {number} length
     */
    const framesOf = (from, length)=>{
        if (!(Number.isInteger(from) && Number.isInteger(length) && length > 0 && from >= 0
            && from + length <= count * FRAME_BYTES))
        {
            throw new RangeError(`frames: ${length} bytes at ${from} in a space of ${count}`
                + ' frames');
        }
        const first = Math.floor(from / FRAME_BYTES);
        return [first, Math.ceil((from + length) / FRAME_BYTES) - first];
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
     * that settles after it (`settle`). Under the lock. Whether it began.
     *
     * @param {number} frame
     */
    const beginEvict = frame=>{
        const state = stateOf(frame);
        if (state !== RESIDENT || pageFile === null)
        {
            return false;
        }
        mapFrame(table, nullFrame, frame, -1,
            FRAME_OUT | (Atomics.load(table, frame) & FRAME_CLOSED));
        // The ticket after the entry is stored: who enters later sees it unmapped.
        put(frame, F_TICKET, quiet.ticket());
        Atomics.add(words, H_EVICTING, 1);
        setState(frame, EVICTING);
        count1('evictions');
        return true;
    };

    /**
     * The page of frame `frame` written to the page file, no thread holding its old
     * delta now: the frame on the disk and its page given back; mapped again where
     * the page file refused (counted), so its bytes are never lost. Nothing where a
     * free, a cancel or a remap came first, but what is left of it given back.
     *
     * @param {number} frame @param {number} generation @param {number} page
     */
    const writeOut = (frame, generation, page)=>{
        const started = locked(()=>{
            // Another thread's settle took it first, or it was cancelled or freed.
            if (get(frame, F_GEN) !== generation || stateOf(frame) !== EVICTING)
            {
                return false;
            }
            leaveEvicting(frame, WRITING);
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
            if (get(frame, F_GEN) !== generation)
            {
                return true;
            }
            if (written)
            {
                // Given before the state says so: a thread that finds no frame on its
                // way out finds the page free.
                pages.give(page);
                setState(frame, ON_DISK);
                count1('pagesOut');
            }
            else
            {
                mapTo(frame, page, Atomics.load(table, frame) & FRAME_CLOSED);
                setState(frame, RESIDENT);
                count1('evictFailed');
            }
            return false;
        });
        if (freed)
        {
            // Freed while it was written: past quiet, nobody maps the page.
            count1('stale');
            pages.give(page);
            if (written)
            {
                pageFile?.drop(name);
            }
        }
    };

    /**
     * Up to `wanted` frames evicted to make room: those trimmed at an earlier pass and
     * untouched since, oldest first; then any resident one not pinned, from the
     * clock's hand. How many began.
     *
     * @param {number} wanted
     */
    const evictCold = (wanted, anyResident = false)=>{
        const pass = Atomics.load(words, H_PASS);
        /** @type {number[]} */
        const chosen = [];
        /** @type {number[]} */
        const stamps = [];
        for (let frame = 0; frame < count; frame++)
        {
            if (stateOf(frame) !== RESIDENT || (Atomics.load(table, frame) & FRAME_TRIMMED) === 0)
            {
                continue;
            }
            const stamp = get(frame, F_STAMP);
            if (stamp - pass >= 0)
            {
                continue;
            }
            // The `wanted` oldest kept in order: a short list, not one a frame.
            let k = stamps.length;
            while (k > 0 && stamps[k - 1] - stamp > 0)
            {
                k--;
            }
            if (k < wanted)
            {
                chosen.splice(k, 0, frame);
                stamps.splice(k, 0, stamp);
                chosen.length = Math.min(chosen.length, wanted);
                stamps.length = chosen.length;
            }
        }
        let started = 0;
        lock();
        try
        {
            for (const frame of chosen)
            {
                started += beginEvict(frame) ? 1 : 0;
            }
            const most = anyResident ? count : 0;
            for (let looked = 0; started < wanted && looked < most; looked++)
            {
                const frame = Atomics.add(words, H_HAND, 1) % count;
                started += beginEvict(frame) ? 1 : 0;
            }
        }
        finally
        {
            unlock();
        }
        return started;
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
        if (pages.free() >= wanted)
        {
            return 'ok';
        }
        evictCold(wanted - pages.free(), true);
        settle();
        // Pages another thread gave back since the look above are room too: a page
        // given is counted given before its eviction leaves the frame's state.
        if (!roomComing() && pages.free() < wanted)
        {
            count1('refused');
            return 'failed';
        }
        return pages.free() >= wanted ? 'ok' : laterSaid();
    };
    /**
     * Whether room is on its way that does not wait on a thread that may never run
     * again: a page whose giving back any thread's settle does, a frame waiting to be
     * written out where this thread has a page file to do it, a frame a thread is
     * writing or reading now (resident, and so evictable, once read).
     */
    const roomComing = ()=>{
        if (Atomics.load(words, H_GIVING) > 0
            || (pageFile !== null && Atomics.load(words, H_EVICTING) > 0))
        {
            return true;
        }
        for (let frame = 0; frame < count; frame++)
        {
            const kind = stateOf(frame) & KIND;
            if (kind === WRITING || kind === RESTORING)
            {
                return true;
            }
        }
        return false;
    };
    /** @returns {FrameAnswer} */
    const laterSaid = ()=>{
        count1('later');
        return 'later';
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
            return laterSaid();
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
        /** The frames taken to read back, and their generations. */
        const generations = locked(()=>Array.from({ length }, (_, k)=>{
            if (stateOf(first + k) !== ON_DISK)
            {
                return -1;
            }
            setState(first + k, RESTORING);
            return get(first + k, F_GEN);
        }));
        /** Frames taken given back to the disk's state, as they were. @param {number} from */
        const putBack = from=>locked(()=>{
            for (let k = from; k < length; k++)
            {
                if (generations[k] !== -1 && get(first + k, F_GEN) === generations[k])
                {
                    setState(first + k, ON_DISK);
                }
            }
        });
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
            putBack(0);
            const room = makeRoom(wanted);
            if (room !== 'ok')
            {
                return room;
            }
            // Room made: taken again from the start, by a thread that may find it gone.
            return restore(first, length);
        }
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
            // Freed meanwhile (its copy maybe dropped before it was read): nothing
            // failed, the frame is just not this read's any more.
            const came = locked(()=>{
                if (get(frame, F_GEN) !== generations[k] || stateOf(frame) !== RESTORING)
                {
                    count1('stale');
                    return 'stale';
                }
                if (!read)
                {
                    setState(frame, ON_DISK);
                    count1('restoreFailed');
                    return 'failed';
                }
                put(frame, F_PAGE, page);
                // A generation of its own: the next eviction's copy is not the one this
                // thread drops below, after the lock is let go.
                put(frame, F_GEN, generations[k] + 1);
                mapTo(frame, page, Atomics.load(table, frame) & FRAME_CLOSED);
                setState(frame, RESIDENT);
                count1('pagesIn');
                return 'mapped';
            });
            if (came === 'mapped')
            {
                // The copy on the disk is of no use now: the frame is in memory.
                pageFile.drop(name);
            }
            else
            {
                // Never mapped: nobody holds it.
                pages.give(page);
                answer = came === 'failed' ? 'failed' : answer;
            }
        }
        return answer;
    };

    /**
     * Pins the frames of `[first, first + length)`, each read back first where it is
     * on the disk: `ok` with every one pinned and resident, else none pinned.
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
            try
            {
                for (let k = 0; k < length && blocked < 0; k++)
                {
                    const frame = first + k;
                    const state = stateOf(frame);
                    if ((state & KIND) === EVICTING)
                    {
                        // Its page is still its own: mapped again, the eviction stale.
                        mapTo(frame, get(frame, F_PAGE),
                            Atomics.load(table, frame) & FRAME_CLOSED);
                        put(frame, F_GEN, get(frame, F_GEN) + 1);
                        leaveEvicting(frame, RESIDENT);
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
                        const entry = Atomics.load(table, frame);
                        if ((entry & FRAME_TRIMMED) !== 0)
                        {
                            mapTo(frame, get(frame, F_PAGE), entry & FRAME_CLOSED);
                        }
                        setState(frame, stateOf(frame) + PIN);
                    }
                    count1('pins', length);
                    return 'ok';
                }
            }
            finally
            {
                unlock();
            }
            const kind = blockedState & KIND;
            if (kind === FREE)
            {
                count1('realFaults');
                return 'real';
            }
            /** @type {FrameAnswer} */
            let got;
            if (kind === ON_DISK)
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
            const [first, frameCount] = framesOf(from, length);
            for (let frame = first; frame < first + frameCount;)
            {
                if (stateOf(frame) !== FREE)
                {
                    frame++;
                    continue;
                }
                if (!isUnmapped(Atomics.load(table, frame), frame, nullFrame))
                {
                    count1('refused');
                    return 'failed';
                }
                let end = frame + 1;
                while (end < first + frameCount && stateOf(end) === FREE)
                {
                    end++;
                }
                const got = takeFor(frame, end - frame);
                lock();
                try
                {
                    got.forEach((one, k)=>{
                        const placed = frame + k;
                        // Another thread mapped it meanwhile: the page is not needed.
                        if (stateOf(placed) !== FREE)
                        {
                            pages.give(one.page);
                            return;
                        }
                        if (one.given)
                        {
                            bytesOfPage(one.page).fill(0);
                        }
                        put(placed, F_PAGE, one.page);
                        put(placed, F_GEN, get(placed, F_GEN) + 1);
                        mapTo(placed, one.page, 0);
                        setState(placed, RESIDENT);
                        count1('mapped');
                    });
                }
                finally
                {
                    unlock();
                }
                if (got.length < end - frame)
                {
                    const room = makeRoom(end - frame - got.length);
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
         * Takes the pages from the whole frames of `[from, from + length)`: each
         * unmapped at once, its page given back once no thread holds its old delta,
         * its copy on the disk dropped. False, and nothing changed, where a frame of
         * it is pinned.
         *
         * @param {number} from @param {number} length
         */
        unmap(from, length){
            const [first, frameCount] = framesOf(from, length);
            /** @type {string[]} */
            const dropped = [];
            const done = locked(()=>{
                for (let frame = first; frame < first + frameCount; frame++)
                {
                    if (stateOf(frame) >= PIN)
                    {
                        count1('refused');
                        return false;
                    }
                }
                for (let frame = first; frame < first + frameCount; frame++)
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
                    if (kind === EVICTING)
                    {
                        leaveEvicting(frame, FREE);
                    }
                    else
                    {
                        setState(frame, FREE);
                    }
                    count1('freed');
                }
                return true;
            });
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
            return done;
        },

        /**
         * The slow path's call for frame `frame`, whose entry had FRAME_CHECK: `ok` where it
         * was trimmed (now marked used, no disk) or paged out (now read back and
         * mapped), or was busy and is not now - access again; `real` where it is not
         * mapped here or only a page its owner closed holds FRAME_CHECK; `later`, `failed`
         * as `FrameAnswer` says. Blocks while it is read back.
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
            if (kind === WRITING || kind === RESTORING)
            {
                return waitBusy(frame, state);
            }
            return locked(()=>{
                const now = stateOf(frame) & KIND;
                const entry = Atomics.load(table, frame);
                if (now === EVICTING)
                {
                    mapTo(frame, get(frame, F_PAGE), entry & FRAME_CLOSED);
                    put(frame, F_GEN, get(frame, F_GEN) + 1);
                    leaveEvicting(frame, RESIDENT);
                    count1('cancelled');
                    return 'ok';
                }
                if (now === RESIDENT && (entry & FRAME_TRIMMED) !== 0)
                {
                    mapTo(frame, get(frame, F_PAGE), entry & FRAME_CLOSED);
                    count1('touched');
                    return 'ok';
                }
                if (now === RESIDENT && (entry & FRAME_CHECK) !== 0)
                {
                    count1('realFaults');
                    return 'real';
                }
                // Changed meanwhile by another thread: access again.
                return 'ok';
            });
        },

        /**
         * Pins the frames of `[from, from + length)`: each read back first where it is
         * paged out, then never trimmed or evicted until released - by any thread
         * (`release`). `ok` with all pinned, else none.
         *
         * @param {number} from @param {number} length @returns {FrameAnswer}
         */
        pin(from, length){
            const [first, frameCount] = framesOf(from, length);
            return pinFrames(first, frameCount);
        },

        /**
         * Lets go of one pin on each frame of `[from, from + length)`, taken by any
         * thread: false, nothing changed and counted (`badReleases`), where a frame
         * of it holds none.
         *
         * @param {number} from @param {number} length
         */
        release(from, length){
            const [first, frameCount] = framesOf(from, length);
            const done = locked(()=>{
                for (let frame = first; frame < first + frameCount; frame++)
                {
                    if (stateOf(frame) < PIN)
                    {
                        count1('badReleases');
                        return false;
                    }
                }
                for (let frame = first; frame < first + frameCount; frame++)
                {
                    setState(frame, stateOf(frame) - PIN);
                }
                count1('releases', frameCount);
                return true;
            });
            const sets = revokers.get(`${from}:${length}`);
            if (done && sets !== undefined)
            {
                const oldest = /** @type {(() => void)[]} */ (sets.shift());
                if (sets.length === 0)
                {
                    revokers.delete(`${from}:${length}`);
                }
                for (const one of oldest)
                {
                    one();
                }
            }
            return done;
        },

        /**
         * The bytes of `[from, from + length)` of the space for plain JS: the frames
         * pinned (read back where paged out) and their bytes answered where they lie
         * - one view where the frames follow one another in the memory, else one
         * piece a run, never a copy. Valid until `release(from, length)`; a view kept
         * after that reads whatever the page holds next (`debug` revokes them, so a
         * use throws). Or the answer that is not `ok`.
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
            /** @type {Uint8Array[]} */
            const pieces = [];
            const buffer = memory.buffer;
            for (let address = from; address < from + length;)
            {
                const frame = Math.floor(address / FRAME_BYTES);
                let end = (frame + 1) * FRAME_BYTES;
                while (end < from + length && get(end / FRAME_BYTES, F_PAGE)
                    === get(end / FRAME_BYTES - 1, F_PAGE) + 1)
                {
                    end += FRAME_BYTES;
                }
                end = Math.min(end, from + length);
                const offset = get(frame, F_PAGE) * FRAME_BYTES + address - frame * FRAME_BYTES;
                pieces.push(new Uint8Array(buffer, offset, end - address));
                address = end;
            }
            if (!debug)
            {
                return pieces;
            }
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
            const sets = revokers.get(`${from}:${length}`);
            if (sets === undefined)
            {
                revokers.set(`${from}:${length}`, [revoke]);
            }
            else
            {
                sets.push(revoke);
            }
            return shown;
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
         * resident frames not pinned evicted now, not when a trim finds them cold.
         * How many began (written out once quiet, at a `settle` of this thread).
         *
         * @param {number} from @param {number} length
         */
        evictNow(from, length){
            const [first, frameCount] = framesOf(from, length);
            const started = locked(()=>{
                let evicted = 0;
                for (let frame = first; frame < first + frameCount; frame++)
                {
                    evicted += beginEvict(frame) ? 1 : 0;
                }
                return evicted;
            });
            settle();
            return started;
        },

        /**
         * One trim pass: up to `limit` resident frames not pinned, from where the last
         * pass stopped, marked FRAME_TRIMMED (FRAME_CHECK with it), so the next access to each
         * says it is used (`fault`). How many were trimmed.
         *
         * @param {number} limit
         */
        trim(limit){
            const pass = Atomics.add(words, H_PASS, 1) + 1;
            let trimmed = 0;
            lock();
            try
            {
                for (let looked = 0; looked < count && trimmed < limit; looked++)
                {
                    const frame = Atomics.add(words, H_HAND, 1) % count;
                    const entry = Atomics.load(table, frame);
                    if (stateOf(frame) !== RESIDENT || (entry & FRAME_TRIMMED) !== 0)
                    {
                        continue;
                    }
                    mapTo(frame, get(frame, F_PAGE), (entry & FRAME_CLOSED) | FRAME_TRIMMED);
                    put(frame, F_STAMP, pass);
                    trimmed++;
                }
            }
            finally
            {
                unlock();
            }
            count1('trimmed', trimmed);
            return trimmed;
        },

        /**
         * Up to `limit` frames trimmed at an earlier pass and not used since evicted,
         * oldest first: how many began (written out once quiet).
         *
         * @param {number} limit
         */
        evictCold(limit){
            const begun = evictCold(limit);
            settle();
            return begun;
        },

        /**
         * Does the work that waited for quiet and may be done now, whichever thread
         * asked for it: pages given back, and frames written out where this thread
         * has a page file. How much of it still waits, every thread's.
         */
        settle,

        /**
         * Runs `work` under the frames' lock: a caller that maps a frame itself
         * (`mapFrame`, a body of the cache mapped into the space) writes the table
         * under it, as these frames do.
         *
         * @template T @param {() => T} work @returns {T}
         */
        locked,

        /**
         * What the frames are now and what was done, read from the memory: every
         * thread's figures are the same. `pinned` frames and `pins` on them now (one
         * taken and never released stays here), and the counts since the first open.
         */
        figures(){
            const figures = /** @type {Record<(typeof COUNTERS)[number], number>} */ (
                Object.fromEntries(COUNTERS.map((name, k)=>[name, Atomics.load(words, C_AT + k)])));
            const states = [0, 0, 0, 0, 0, 0];
            let pinned = 0;
            let pins = 0;
            let trimmedNow = 0;
            for (let frame = 0; frame < count; frame++)
            {
                const state = stateOf(frame);
                states[state & KIND]++;
                pinned += state >= PIN ? 1 : 0;
                pins += Math.floor(state / PIN);
                trimmedNow += (Atomics.load(table, frame) & FRAME_TRIMMED) !== 0
                    && (state & KIND) === RESIDENT ? 1 : 0;
            }
            return { ...figures, resident: states[RESIDENT], evicting: states[EVICTING],
                writing: states[WRITING], onDisk: states[ON_DISK], restoring: states[RESTORING],
                pinned, pinsNow: pins, trimmedNow, giving: Atomics.load(words, H_GIVING),
                pass: Atomics.load(words, H_PASS) };
        },
    };
    return frames;
}

/** @typedef {ReturnType<typeof openFrames>} Frames */
