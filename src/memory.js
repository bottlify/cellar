/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * memory - a run's one shared memory as one object, laid out by Cellar alone.
 *
 * `createMemory` makes the `WebAssembly.Memory` on the run's thread and writes
 * Cellar's head at its start; `openMemory` reads that head on every other
 * thread. No host computes an offset: what lies where is written once, in the
 * head's directory, and read back from it.
 *
 *     word 0  magic ("CELM")      word 4  hot, in 64 KiB pages
 *     word 1  layout              word 5  limit, in 64 KiB pages
 *     word 2  address bits (32)   word 6  the keeper's root's page, 0 for none yet
 *     word 3  directory bytes     word 7  the places' lock: its holder's id
 *     word 8  the frame table's entry bytes over this memory, 4 or 8
 *     word 9  pages of runs a host gave by hand, found as the run was given back
 *     word 10 the keeper's opener's id: its keeper and pages are that thread's
 *     word 11 the open keeper's mark: its pages carry it, no other keeper's do
 *     word 12 the first page of small ranges with a grain free, 0 for none
 *     word 13 the keepers opened so far, each one's mark made from it
 *     byte 64 the directory: where each part of the head lies, as JSON text
 *
 * The parts, each on a line of its own after the head's first page: the
 * threads' identities, the pages' account with its spaces, the accounts' words,
 * the small ranges' lists and the runs of pages placed. The pages after the head
 * are the account's; a keeper's arena takes them, frames map them, and `place`
 * gives ranges of them.
 *
 * `place(bytes)` gives a range for a primitive: a small one as a span of a segment
 * of the account's pages (`spans.js`, over the one allocator Cellar has for blocks
 * of a power of two, its head kept in the memory's head so any thread gives a range
 * back), and a large one as a run of whole pages, recorded by the page it starts
 * with its holder - a record a page, so runs have no cap but the pages. `spans(bytes)`
 * places spans in a run of their own, recorded as spans, which the same repair
 * visits. Each range is its placing thread's: `give(at)` returns it, `close()`
 * returns every one the thread placed, and a thread said gone has its returned by
 * the repair every opening of the memory gives its identities. `place(bytes, {
 * reaching: true })` gives a run of the address room past the RAM (`reserve`), which
 * holds a page of the account for each of its pages only once `reach` says it reached.
 */

import { WrongLayout, alignUp, bufferReaching, bufferTo,
    isBufferOf, viewReaching, zero }
    from './bytes.js';
import { Fenced, GONE_BOUND_MS, LockHeld, identitiesBytes, lockForRepair, lockOwned,
    openIdentities, unlockOwned } from './identity.js';
import { NAMED, PAGE_BYTES, SETTLE_MS, namedMark, openPages, pageArena, pagesAccountBytes }
    from './pages.js';
import { entryBytesFor } from './frame-table.js';
import { adoptMemory, isShared, newMemory } from './memory64.js';
import { accountBytes, createAccountMemory, openAccount } from './account.js';
import { growSpans } from './spans-grown.js';
import { holdLife, lifeName, lifeOver } from './thread-life.js';
import { SPANS_STEP, spansBytes, spansHeadBytes, spansOver, spansWithin, writeSpansHead }
    from './spans.js';
import { GRAIN } from './buddy.js';
import { NoRoom, createReader } from './reader.js';
import { readText, writeText } from './text.js';
import { doorbellBytes, openDoorbell, tellNoMore, tellsIn, whole } from './bell.js';
import { createLinkMemory, linkBytes, openLink } from './link.js';
import { WATCH_BYTES } from './left-pages.js';
import { PLACE_GRAIN, PLACE_REACH } from './shared.js';
import { RUN_MAGIC, markRun } from './same-memory.js';

const MAGIC = RUN_MAGIC;
const LAYOUT = 8;
/**
 * Where the homes of a space's frames begin (`window`): room below them for what never moves, as
 * the tables a translator keeps for a process, 85 MiB of one host's. The same place for every run
 * of a RAM of 512 MiB and more, a quarter up a smaller one.
 */
const HOMES_AT = 128 * 1024 * 1024;
const H_MAGIC = 0;
const H_LAYOUT = 1;
const H_ADDRESS = 2;
const H_DIRECTORY = 3;
const H_HOT = 4;
const H_LIMIT = 5;
/**
 * The keeper's root as the page it starts (its arena's ranges are whole pages):
 * 0 for none, an opener's id negated while it opens one. A byte address past 2 GiB
 * would read back as an opener's.
 */
const H_KEEPER_ROOT = 6;
const H_LOCK = 7;
const H_ENTRY_BYTES = 8;
/** Pages of runs found given by another hand as the run was given back (`giveRun`). */
const H_FOREIGN_PAGES = 9;
/**
 * The id of the thread that claimed the keeper (its root -id) and opened it: the
 * keeper and its arena's pages are its, and its gone ends them where its close
 * did not.
 */
const H_KEEPER_OPENER = 10;
/** The mark of the open keeper's pages: one an opening, so no keeper's end meets another's pages. */
const H_KEEPER_MARK = 11;
/**
 * The first small page with a grain free (`KIND_SMALL`): its record's index and one more, 0 for
 * none. Under the places' lock, as the list after it.
 */
const H_SMALL_PAGES = 12;
/** The keepers opened so far: each opening's mark is made from it. */
const H_KEEPER_SERIAL = 13;
/** Words 14 and 15 are the run's mark (`same-memory.js`). */
const DIRECTORY_AT = 64;
/** The head's first page holds its words and the directory; the parts follow. */
const PARTS_AT = 4096;
/**
 * The most addresses, `hot` and `reserve` together, Cellar's words name: a place
 * word's reach (`PLACE_REACH`, 2 TiB), the shortest of them. What an engine makes
 * is its own bound, said where it refuses the memory (`newMemory`).
 */
const ADDRESSES_MOST = PLACE_REACH;
/**
 * A run's record, by the page it starts: its length in pages, its holder's id (0
 * for no run), its kind - a plain range, or spans (`spans(bytes)`), which the
 * memory's repair visits - and the mark of its name (`namedMark`), 0 for none. A record a page
 * of the account and of the room, so a run never lacks one and a give finds its own by its page.
 */
const RUN_WORDS = 6;
const KIND_SPANS = 1;
/**
 * A step of spans that grow (`growSpans`): spans in the list of a first run, which is `KIND_SPANS`
 * and has the most they may take in its sixth word. The fifth word of each is the next step's
 * record, one more, 0 for none; a step's sixth, when it was found empty.
 */
const KIND_STEP = -1;
/** How long a place in spans that grow waits for a step, in ms: a sound's thread is one. */
const STEP_WAIT_MS = 1;
/**
 * A page of small ranges, taken once the head's segment has no block for one: spans any thread's
 * place and give reach under the places' lock. Full, its kind is this, else this, one, and the
 * word of the next in the list of those with a grain free (`H_SMALL_PAGES`).
 */
const KIND_SMALL = 2;
/** The bytes such a page holds beside its spans' head: 124 grains, at most half of the page in one. */
const SMALL_ROOM = PAGE_BYTES - 4 * GRAIN;
const SMALL_MOST = PAGE_BYTES / 2;
/** Such pages a place looks at before it takes another: the last given in come first. */
const SMALL_LOOKS = 16;

/**
 * What `createMemory` is asked for.
 *
 * @typedef {Object} MemoryOptions
 * @property {{ hot: number, limit?: number, reserve?: number, window?: number, whole?: boolean,
 *     cacheFloor?: number, resident?: number }} memory  hot: the
 *     RAM, the shared memory's bytes, up to what the engine makes; limit: the commit limit, hot and
 *     the page file's room on the disk, `hot` to `hot + min(2 * hot, half the disk's room)`, that
 *     most by default; one out of it is switched to the nearest allowed, said on the console;
 *     reserve: the address room past the RAM that places charged as they are reached lie
 *     in (`place`'s `reaching`), 0 by default, rounded up to whole 64 KiB pages - the
 *     memory's addresses, hot and reserve together, up to 2 TiB (Cellar's words) and what
 *     the engine makes, a memory64 past 4 GiB; window: how many bytes of one space's
 *     frames lie each at its own place in the RAM (`openFrames`' `window`), 0 by default: as many
 *     as asked for or as the RAM has past the first 128 MiB (past a quarter of a smaller one);
 *     whole: the memory made as long as it may ever be, and never grown, for an engine that writes
 *     every page a memory grows by and none of one made so (JavaScriptCore). Refused by the engine
 *     it grows as any, said on the console. The pages written are as many either way;
 *     cacheFloor: the bytes of the RAM that are the cache's whatever a program wants, 0 by default
 *     and rounded up to whole pages: no program has them while the cache holds fewer, and the
 *     commit limit is less by them from the start
 * @property {number} [threads]  the identities, a thread each (64)
 * @property {number} [spaces]  the spaces of frames the pages' account has words for (64)
 * @property {{ slots?: number }} [readers]  each thread's long holds of the keeper's
 *     bodies at most (64)
 * @property {Record<string, { limit: number, kinds: Record<string, number> }>} [accounts]
 *     accounts by name, their words in the head (`createAccountMemory`)
 * @property {number} [small]  the bytes of the segment small ranges are placed in (1 MiB):
 *     a power of two; a range of a quarter of it or less is placed there
 * @property {boolean} [watchLeft]  each page given back filled with a pattern and looked at as it
 *     is taken again, on every thread: a write by who had it is said on the console, with who
 *     gave it and what was written (`left-pages.js`). For a hunt
 * @property {number} [diskRoom]  what the disk has room for, where the host knows it; in a
 *     browser it is asked of `navigator.storage`
 */

/**
 * The disk's room the limit is held to: what the host said, or what a browser's
 * storage has left, or none known (Infinity).
 *
 * @param {number | undefined} said
 */
const diskRoomOf = async said=>{
    if (said !== undefined)
    {
        return said;
    }
    const storage = /** @type {any} */ (globalThis).navigator?.storage;
    if (typeof storage?.estimate !== 'function')
    {
        return Infinity;
    }
    const { quota = Infinity, usage = 0 } = await storage.estimate();
    return quota - usage;
};

/**
 * The key of the one message `attach` posts: no host's message has it.
 */
const ENVELOPE = '@bottlify/cellar attach';
/** How long `attach` and `joined` wait for each other by default. */
const JOIN_MS = 30_000;
/** Some milliseconds of this thread's event loop. */
const moment = ()=>new Promise(resolve=>setTimeout(resolve, 4));
/** How long `end` waits for a browser's worker to have ended; its part is given back only then. */
const THREAD_ENDS_MS = 10_000;
/** How long `leave` waits for a worker to have closed its part. */
const LEAVE_MS = 10_000;

/** @param {number} bytes */
const gib = bytes=>`${(bytes / 2 ** 30).toFixed(2)} GiB`;

/**
 * The run's memory, made on the run's thread: a promise, as a browser is asked
 * what its disk has room for. Every size out of its range is refused at once,
 * naming the rule and the numbers.
 *
 * @param {MemoryOptions} options
 * @returns {Promise<MemoryHandle>}
 */
export async function createMemory(options){
    // Both in whole pages, rounded up: the head and the pages' account count pages.
    const asks = options.memory?.hot;
    const hot = typeof asks === 'number' ? Math.ceil(asks / PAGE_BYTES) * PAGE_BYTES : NaN;
    if (!(hot > 0))
    {
        throw new RangeError(`memory: hot RAM of ${options.memory?.hot} bytes`);
    }
    const reserving = options.memory.reserve ?? 0;
    const reserve = Math.ceil(whole('memory', 'a reserve\'s bytes', reserving, 0,
        ADDRESSES_MOST) / PAGE_BYTES) * PAGE_BYTES;
    if (hot + reserve > ADDRESSES_MOST)
    {
        throw new RangeError(`memory: hot RAM of ${gib(hot)} and a reserve of ${gib(reserve)}:`
            + ` past the ${gib(ADDRESSES_MOST)} of addresses a place word of Cellar's names`
            + ` (${PLACE_REACH / PLACE_GRAIN} grains of ${PLACE_GRAIN} bytes)`);
    }
    const said = options.memory?.limit;
    // Numbers only: a limit or a disk's room of no number is refused by name, not
    // switched to a rule it cannot be held to.
    if (said !== undefined && !(typeof said === 'number' && Number.isFinite(said)))
    {
        throw new RangeError(`memory: a limit of ${String(said)} bytes: a finite number`);
    }
    if (options.diskRoom !== undefined && !(typeof options.diskRoom === 'number'
        && options.diskRoom >= 0))
    {
        throw new RangeError(`memory: a disk's room of ${String(options.diskRoom)} bytes:`
            + ' a number of 0 or more');
    }
    // The rule is hot <= limit <= hot + min(2 * hot, half the disk's room). Half is chosen:
    // the files a program writes share the disk with its frames and cannot leave it for them,
    // so each has a part, and a small one is said from the start, not found out later. A limit
    // not given is its most where the disk's room is known: a page file of twice the RAM
    // where the disk has the room. Where it is not known (node, no `diskRoom`), no page
    // file is: the limit not given is the RAM, never a promise of pages a disk nobody
    // named would hold. One out of the rule is the nearest it allows, said once on the
    // console: the run starts, and the host sees what it got.
    const room = Math.floor(await diskRoomOf(options.diskRoom) / PAGE_BYTES) * PAGE_BYTES;
    const half = Math.floor(Math.max(room, 0) / 2 / PAGE_BYTES) * PAGE_BYTES;
    const most = hot + Math.min(2 * hot, half);
    const asked = said !== undefined ? Math.ceil(said / PAGE_BYTES) * PAGE_BYTES
        : Number.isFinite(room) ? most : hot;
    const limit = Math.min(Math.max(asked, hot), most);
    if (limit !== asked)
    {
        console.error(`memory: a limit of ${gib(asked)} for ${gib(hot)} hot is out of the rule`
            + ` hot <= limit <= hot + min(2 * hot, half the disk's room of ${gib(room)}):`
            + ' switched to'
            + ` ${gib(limit)}, the ${asked < hot ? 'least' : 'most'} allowed`);
    }
    const threads = options.threads ?? 64;
    // Each checked before any is used: a size that is no rule's is named, not a layout of NaN.
    const spaces = whole('memory', 'spaces', options.spaces ?? 64, 1, 1 << 16);
    const slots = whole('memory', 'a reader\'s slots', options.readers?.slots ?? 64, 1, 1 << 16);
    const small = options.small ?? 1 << 20;
    if (!(Number.isInteger(small) && small >= PAGE_BYTES && small <= 2 ** 30
        && (small & (small - 1)) === 0))
    {
        throw new RangeError(`memory: small ranges in ${small} bytes: a power of two from 64 KiB`
            + ' to 1 GiB');
    }
    const windowPages = Math.ceil(whole('memory', 'a window\'s bytes',
        options.memory.window ?? 0, 0, ADDRESSES_MOST) / PAGE_BYTES);
    const sizes = { hot, reserve, limit, threads, spaces, slots, small };
    return makeRun(options, { ...sizes, windowPages });
}

/**
 * A memory of `most` bytes at the most, made of that length with `atOnce` where the engine has room
 * for it, else of `least`.
 *
 * @param {number} least @param {number} most @param {boolean} atOnce
 */
const memoryOf = (least, most, atOnce)=>{
    if (atOnce)
    {
        try
        {
            return newMemory({ bytes: most, most });
        }
        catch (e){
            console.warn(`memory: not made whole, it grows as it is used: ${
                e instanceof Error ? e.message : e}`);
        }
    }
    return newMemory({ bytes: least, most });
};
/**
 * The run's memory made and its head written, of sizes `createMemory` has checked.
 *
 * @param {MemoryOptions} options
 * @param {{ hot: number, reserve: number, limit: number, threads: number, spaces: number,
 *     slots: number, small: number, windowPages: number }} sizes
 */
function makeRun(options, { hot, reserve, limit, threads, spaces, slots, small, windowPages }){
    const hotPages = hot / PAGE_BYTES;
    const roomPages = reserve / PAGE_BYTES;
    // The head's parts, each on a line, the pages' account sized for every page.
    let at = PARTS_AT;
    /** @param {number} bytes */
    const part = bytes=>{
        const here = at;
        at = alignUp(at + bytes, 64);
        return here;
    };
    const identitiesAt = part(identitiesBytes({ count: threads }));
    const pagesAt = part(pagesAccountBytes({ count: hotPages, spaces,
        room: roomPages }));
    /** @type {Record<string, { at: number, kinds: string[] }>} */
    const accounts = {};
    for (const name of Object.keys(options.accounts ?? {}))
    {
        accounts[name] = { at: part(accountBytes()), kinds: [] };
    }
    const smallAt = part(spansHeadBytes(small));
    // A record a page, the head's own pages counted too: they are fewer than the
    // records' bytes cost, and the count is known before the head's length is.
    const runPages = hotPages + roomPages;
    const runsAt = part(runPages * RUN_WORDS * 4);
    const bellsAt = part(threads * doorbellBytes());
    const watchAt = options.watchLeft ? part(WATCH_BYTES) : 0;
    const headPages = Math.ceil(at / PAGE_BYTES);
    const floor = Math.ceil(whole('memory', 'a cache\'s floor of bytes',
        options.memory.cacheFloor ?? 0, 0) / PAGE_BYTES);
    if (floor > hotPages / 2)
    {
        throw new RangeError(`memory: a cache's floor of ${floor * PAGE_BYTES} bytes, more than`
            + ` half of the hot RAM of ${hot}`);
    }
    const resident = Math.ceil(whole('memory', 'the bytes in memory at once',
        options.memory.resident ?? hot, 1, hot) / PAGE_BYTES);
    if (headPages + small / PAGE_BYTES >= resident)
    {
        throw new RangeError(`memory: ${resident * PAGE_BYTES} bytes leave no pages past its head`
            + ` (${headPages} pages) and its small ranges (${small} bytes)`);
    }
    // The homes begin at one page whatever the head's length, as generated code keeps the place.
    const homesAt = Math.min(HOMES_AT / PAGE_BYTES, Math.floor(hotPages / 4));
    const homes = windowPages === 0 || homesAt < headPages ? { at: 0, count: 0 }
        : { at: homesAt, count: Math.min(windowPages, hotPages - homesAt) };
    // The one place the memory's kind is chosen, by its addresses: a 64-bit memory past 4 GiB.
    const { memory, kind } = memoryOf(headPages * PAGE_BYTES, hotPages * PAGE_BYTES + reserve,
        options.memory.whole === true);
    for (const [name, shape] of Object.entries(options.accounts ?? {}))
    {
        accounts[name].kinds = createAccountMemory({ ...shape, memory,
            at: accounts[name].at }).kinds;
    }
    const directory = { identities: { at: identitiesAt, count: threads },
        pages: { at: pagesAt, first: headPages, count: hotPages - headPages, spaces,
            room: roomPages, homes, ...watchAt > 0 ? { watchLeft: watchAt } : {},
            ...floor > 0 ? { floored: true } : {},
            ...resident < hotPages ? { keepsBack: true } : {} },
        readers: { slots }, accounts, small: { at: smallAt, bytes: small, page: -1 },
        runs: { at: runsAt, count: runPages }, bells: { at: bellsAt } };
    const head = new Int32Array(bufferReaching(memory, PARTS_AT), 0, PARTS_AT / 4);
    // The small ranges' segment: pages of the account, taken by this thread
    // before any other may take one.
    const identities = openIdentities({ memory, at: identitiesAt, count: threads });
    const identity = identities.join();
    const pages = openPages({ memory, at: pagesAt, first: headPages, count: hotPages - headPages,
        identity, spaces, room: roomPages, homes, watchLeft: watchAt, floored: floor > 0,
        keepsBack: resident < hotPages });
    const run = pages.takeRun(small / PAGE_BYTES);
    if (run === null)
    {
        // The account has the pages: the engine did not grow the memory to them.
        throw new RangeError(`memory: hot RAM of ${gib(hot)} asked, and this engine grew the`
            + ` memory to ${gib(memory.buffer.byteLength)} only: no pages for its small ranges`);
    }
    pages.placed(run.page, small / PAGE_BYTES, namedMark('small'));
    // The commit limit the frames charge against, in pages: no frame lies in the head's.
    pages.setLimit(limit / PAGE_BYTES - headPages);
    floor > 0 && pages.setFloor(floor);
    resident < hotPages && pages.setHeldBack(hotPages - resident);
    directory.small.page = run.page;
    const text = JSON.stringify(directory);
    const written = writeText(new Uint8Array(memory.buffer), DIRECTORY_AT, text, PARTS_AT,
        true);
    if (written < 0)
    {
        throw new RangeError('memory: its directory does not fit its head');
    }
    writeSpansHead(memory, smallAt, small);
    head[H_ADDRESS] = kind === 'i64' ? 64 : 32;
    head[H_ENTRY_BYTES] = entryBytesFor({ address: kind, pagesEnd: hotPages * PAGE_BYTES });
    head[H_DIRECTORY] = written;
    head[H_HOT] = hotPages;
    head[H_LIMIT] = limit / PAGE_BYTES;
    head[H_LAYOUT] = LAYOUT;
    markRun(head);
    // Last: a head with its magic is whole.
    Atomics.store(head, H_MAGIC, MAGIC);
    return handleOf(memory, directory, identities, identity, pages);
}

/**
 * The run's memory as this thread sees it, read from its head, this thread
 * joined to its identities. A memory whose head is not Cellar's, or of another
 * layout, is refused, naming both.
 *
 * @param {WebAssembly.Memory} memory
 * @param {{ id?: number }} [options]  id: a place the run took for this thread (`attach`),
 *     taken up rather than a new one joined
 * @returns {MemoryHandle}
 */
export function openMemory(memory, { id } = {}){
    const buffer = /** @type {any} */ (memory instanceof WebAssembly.Memory
        ? bufferTo(memory, PARTS_AT) : null);
    if (buffer === null || !(typeof SharedArrayBuffer === 'function'
        && isShared(buffer)) || buffer.byteLength < PARTS_AT)
    {
        throw new TypeError('memory: not a shared WebAssembly.Memory Cellar made');
    }
    const head = new Int32Array(buffer, 0, PARTS_AT / 4);
    const magic = Atomics.load(head, H_MAGIC);
    if (magic !== MAGIC)
    {
        throw new WrongLayout('memory', { detail: `its head's magic is ${magic >>> 0}, not`
            + ` Cellar's (${MAGIC}): not a memory createMemory made` });
    }
    if (head[H_LAYOUT] !== LAYOUT || (head[H_ADDRESS] !== 32 && head[H_ADDRESS] !== 64))
    {
        throw new WrongLayout('memory', { detail: `its head is of layout ${head[H_LAYOUT]},`
            + ` ${head[H_ADDRESS]}-bit, and this Cellar reads layout ${LAYOUT}, 32- or 64-bit:`
            + ' every thread of a run uses one version' });
    }
    // Its kind as its maker wrote it, so it grows here as it does there.
    adoptMemory(memory, head[H_ADDRESS] === 64 ? 'i64' : 'i32');
    const directory = JSON.parse(readText(new Uint8Array(buffer), DIRECTORY_AT,
        head[H_DIRECTORY]));
    const identities = openIdentities({ memory, at: directory.identities.at,
        count: directory.identities.count });
    const identity = id === undefined ? identities.join() : identities.adopt(id);
    /** @type {import('./pages.js').Pages | null} */
    let pages = null;
    try
    {
        pages = openPages({ memory, at: directory.pages.at, first: directory.pages.first,
            count: directory.pages.count, identity, spaces: directory.pages.spaces,
            room: directory.pages.room, homes: directory.pages.homes,
            watchLeft: directory.pages.watchLeft ?? 0,
            floored: directory.pages.floored ?? false,
            keepsBack: directory.pages.keepsBack ?? false });
        return handleOf(memory, directory, identities, identity, pages);
    }
    catch (e){
        // Its pages' opening closed, then its place given back: a thread that failed
        // to open holds nothing of the run's, and parts only once its pages' opening
        // is closed (or it is fenced: its gone closes it). What stops is said with
        // the failure, its rest left to its gone.
        const leaving = resumable([
            ['closing its pages\' opening', ()=>{
                pages?.close();
            }],
            ['parting', ()=>{
                identity.part();
            }],
        ], f=>f instanceof Fenced && identity.fenced());
        try
        {
            leaving.run('an open that failed', 'its gone');
        }
        catch (_e){
            throw new AggregateError([e, _e], `memory: it did not open (${messageOf(e)}), and`
                + ` ${messageOf(_e)}`, { cause: _e });
        }
        throw e;
    }
}

/** What a failure says, for a message that names it. @param {unknown} e */
const messageOf = e=>(e instanceof Error ? e.message : String(e));

/** What a step of `resumable` answers where it finishes later, on its own. */
const LATER = Symbol('later');
/** This thread's event loop let run a while. */
const turn = ()=>new Promise(resolve=>{
    setTimeout(resolve, SETTLE_MS);
});

/**
 * Steps of an end that run in their order, each once: one that throws stops the
 * end there, and the next run resumes at it - so no step runs before the one it
 * needs done (a range given back before the repair of the thread that held it,
 * an identity parted while it holds a range). A step answers `LATER` where it
 * is not done yet and finishes on its own later (a link released as its pump
 * leaves): the run stops there and throws nothing. A failure `done` says of
 * counts as the step done (the thread's own `Fenced`: its gone does the rest).
 *
 * @param {[string, () => unknown][]} steps @param {(e: unknown) => boolean} done
 */
function resumable(steps, done){
    let next = 0;
    return {
        /**
         * Runs the steps not done yet: whether all are. Throws what stopped a step,
         * named `what` and how it is resumed (`resumedBy`).
         *
         * @param {string} what @param {string} resumedBy
         */
        run(what, resumedBy){
            while (next < steps.length)
            {
                const [name, step] = steps[next];
                try
                {
                    if (step() === LATER)
                    {
                        return false;
                    }
                }
                catch (e){
                    if (!done(e))
                    {
                        throw new Error(`memory: ${what} stopped at ${name}, resumed by`
                            + ` ${resumedBy}: ${messageOf(e)}`, { cause: e });
                    }
                }
                next++;
            }
            return true;
        },
    };
}

/**
 * The object every thread holds of the memory.
 *
 * @param {WebAssembly.Memory} memory @param {any} directory
 * @param {import('./identity.js').Identities} identities
 * @param {import('./identity.js').Identity} identity
 * @param {import('./pages.js').Pages} pages
 */
function handleOf(memory, directory, identities, identity, pages){
    const head = new Int32Array(bufferReaching(memory, PARTS_AT), 0, PARTS_AT / 4);
    const small = directory.small;
    const smallBase = small.page * PAGE_BYTES;
    /** The small ranges: spans of the head's segment, their head in the memory's head. */
    const smalls = spansOver({ memory, head: small.at, base: smallBase, identity });
    /** The runs' records by the page each starts, from the account's first page (`RUN_WORDS`). */
    const runs = new Int32Array(bufferReaching(memory,
        directory.runs.at + directory.runs.count * RUN_WORDS * 4), directory.runs.at,
    directory.runs.count * RUN_WORDS);
    const firstPage = directory.pages.first;
    /**
     * The record of the run that starts at byte `at`: its first word's index, -1
     * where no run starts there.
     *
     * @param {number} at
     */
    const recordAt = at=>{
        const i = at / PAGE_BYTES - firstPage;
        const n = i * RUN_WORDS;
        return Number.isInteger(i) && i >= 0 && n < runs.length && runs[n + 1] !== 0 ? n : -1;
    };
    /** The first page of the run of record `n`. @param {number} n */
    const pageOf = n=>firstPage + n / RUN_WORDS;
    /**
     * The spans of the run of record `n`, a run of `spans(bytes)`, opened here with
     * this thread's identity and no repair of their own: the memory's covers them.
     *
     * @param {number} n
     */
    const spansOf = n=>{
        bufferReaching(memory, (pageOf(n) + runs[n]) * PAGE_BYTES);
        return spansOver({ memory, head: pageOf(n) * PAGE_BYTES, identity });
    };
    /** The steps opened here, by record: one taken there again is as long, or opened anew. @type {Map<number, ReturnType<typeof spansOf>>} */
    const stepsOpen = new Map();
    /** The pages each had as it was opened: another step may lie by its record since. @type {Map<number, number>} */
    const stepsPages = new Map();
    /** The spans of step `n`, or of a first run. @param {number} n */
    const stepSpans = n=>{
        let spans = stepsOpen.get(n);
        // By its head as well: a step of 256 KiB and one of a grain more take as many pages, the
        // second's lists twice as long. Read as the first, it gave out what it had given already.
        if (spans === undefined || stepsPages.get(n) !== runs[n] || !spans.stands())
        {
            spans = spansOf(n);
            stepsOpen.set(n, spans);
            stepsPages.set(n, runs[n]);
        }
        return spans;
    };
    /** The small pages opened here, by record: a page small again is its old one's spans. @type {Map<number, ReturnType<typeof spansOf>>} */
    const smallPages = new Map();
    /** The spans of the small page of record `n`. @param {number} n */
    const smallOf = n=>{
        let spans = smallPages.get(n);
        if (spans === undefined)
        {
            spans = spansOf(n);
            smallPages.set(n, spans);
        }
        return spans;
    };
    /**
     * The record of the small page byte `at` lies in, -1 where it lies in none. Any thread's
     * range placed there keeps the page small, so its giver reads it with no lock.
     *
     * @param {number} at
     */
    const smallAt = at=>{
        const n = (Math.floor(at / PAGE_BYTES) - firstPage) * RUN_WORDS;
        return n >= 0 && n < runs.length && runs[n + 1] !== 0 && runs[n + 2] >= KIND_SMALL ? n : -1;
    };
    /** Whether the list's first page is empty: the one kept so, if any is. Under the lock. */
    const emptyFirst = ()=>head[H_SMALL_PAGES] !== 0
        && smallOf(head[H_SMALL_PAGES] - 1).empty();
    /**
     * The small page of record `n` put first in the list, or right after the empty one, which
     * stays first. Under the lock.
     *
     * @param {number} n
     */
    const listSmall = n=>{
        const first = head[H_SMALL_PAGES] - 1;
        if (emptyFirst())
        {
            Atomics.store(runs, n + 2, runs[first + 2]);
            Atomics.store(runs, first + 2, KIND_SMALL + 1 + n + 1);
            return;
        }
        Atomics.store(runs, n + 2, KIND_SMALL + 1 + first + 1);
        Atomics.store(head, H_SMALL_PAGES, n + 1);
    };
    /** The small page of record `n`, listed, out of the list. Under the lock. @param {number} n */
    const unlistSmall = n=>{
        const next = runs[n + 2] - KIND_SMALL - 1;
        let before = 0;
        for (let one = head[H_SMALL_PAGES]; one !== n + 1;
            one = runs[one - 1 + 2] - KIND_SMALL - 1)
        {
            before = one;
        }
        if (before === 0)
        {
            Atomics.store(head, H_SMALL_PAGES, next);
        }
        else
        {
            Atomics.store(runs, before - 1 + 2, KIND_SMALL + 1 + next);
        }
        Atomics.store(runs, n + 2, KIND_SMALL);
    };
    /** The first page of the address room (`reserve`): a run from it is a reservation. */
    const roomFirst = directory.pages.first + directory.pages.count;
    // Of its own mark: a keeper a host opens on it is told from what else is placed (`movable`).
    const arena = pageArena(memory, pages, namedMark('arena'));
    /** A thread's bell its joining rings (`attach`, `joined`). @param {number} place */
    const bellOf = place=>openDoorbell({
        buffer: /** @type {any} */ (bufferReaching(memory,
            directory.bells.at + place * doorbellBytes())),
        index: (directory.bells.at + (place - 1) * doorbellBytes()) / 4 });
    /**
     * What this thread opened through the object and is still open, closed at its
     * close in the order opened: each leaves it once closed for good (a keeper's
     * close done, a reader's close, a link let go of), so the memory neither closes
     * it again nor holds it.
     *
     * @type {Set<{ close: () => unknown }>}
     */
    const opened = new Set();
    let closed = false;
    /** The memory's bytes as far as a place last needed them (`viewReaching`). */
    let memoryBytes = new Uint8Array(bufferTo(memory, 0));
    /** @type {Uint8Array | undefined} */
    let readerBytes;
    /**
     * The range at `at` of `bytes` made zeros, and this thread's view of the memory -
     * and its `memory.buffer` - made to reach it: a range given back keeps the bytes
     * it held, and a thread may still see the memory as long as it was before another
     * thread grew it. Its place.
     *
     * @param {number} at @param {number} bytes
     */
    const fresh = (at, bytes)=>{
        memoryBytes = viewReaching(memoryBytes, memory, at + bytes);
        zero(memoryBytes, at, bytes);
        return at;
    };
    /** Throws where this thread closed the object: its pages and its place are let go of. */
    const open = ()=>{
        if (closed)
        {
            throw new Error('memory: this thread closed it');
        }
    };

    /**
     * The places' lists, one thread at a time: a holder fenced or gone is broken
     * and its ranges given back on the way (`reclaim`), a live one past the bound
     * is `LockHeld` (`lockOwned`).
     */
    const lock = ()=>{
        lockOwned(head, H_LOCK, identity, reclaim, 'memory places');
    };

    /**
     * Gives back the range at `at`, whoever placed it; false where none is placed there.
     * Under the lock.
     *
     * @param {number} at
     */
    const giveLocked = at=>{
        const n = recordAt(at);
        if (n < 0)
        {
            return false;
        }
        if (runs[n + 2] === KIND_SPANS)
        {
            // Its spans go with it only where they are this thread's: a span another
            // holds - lent to it, or placed by it - is that thread's to give first.
            const steps = stepsOf(n);
            const others = [...new Set(steps.flatMap(one=>[...spansOf(one).owners()]))]
                .filter(owner=>owner !== identity.id);
            if (others.length > 0)
            {
                throw new RangeError(`memory: the spans at ${at} hold spans of identity`
                    + ` ${others.join(', ')}: given back by them first, or at their gone`);
            }
        }
        else if (runs[n + 2] === KIND_STEP)
        {
            throw new RangeError(`memory: the range at ${at} is a step of spans that grow: they`
                + ' give it back');
        }
        tellNoMore(memory.buffer, at, runs[n] * PAGE_BYTES);
        // The steps first: the last found by the first's list, whatever stops this between.
        dropSteps(n);
        if (giveRun(n, identity.id) > 0)
        {
            throw new RunBroken(at);
        }
        return true;
    };
    /** The runs of the spans of record `n`, the first and its steps. Under the lock. @param {number} n */
    const stepsOf = n=>{
        const all = [n];
        for (let one = runs[n + 4] - 1; one >= 0; one = runs[one + 4] - 1)
        {
            all.push(one);
        }
        return all;
    };
    /** Every step of the range of record `n` given back. Under the lock. @param {number} n */
    const dropSteps = n=>{
        while (runs[n + 4] > 0)
        {
            dropStep(n, runs[n + 4] - 1);
        }
    };
    /**
     * Step `n`, the one after `before`, out of the list and given back. Under the lock.
     *
     * @param {number} before @param {number} n
     */
    const dropStep = (before, n)=>{
        const holder = runs[n + 1];
        // This thread's before it is in no list: its gone then finds it, listed or not.
        Atomics.store(runs, n + 1, identity.id);
        Atomics.store(runs, before + 4, runs[n + 4]);
        giveRun(n, holder);
    };
    /** Whether step `n` is in the list of any first run. Under the lock. @param {number} n */
    const listedStep = n=>{
        for (let one = 0; one < runs.length; one += RUN_WORDS)
        {
            if (runs[one + 1] !== 0 && runs[one + 4] === n + 1)
            {
                return true;
            }
        }
        return false;
    };
    /**
     * The spans of record `n` after thread `id` is gone: its own, of the first run and of every
     * step, given back or returned to their lenders, then all held on by a live thread that holds
     * a span of any - a span lent on by a thread gone stays its borrower's. False where they were
     * its and none is left: the steps given back, the first run its caller's to give. Under the
     * lock.
     *
     * @param {number} n @param {number} id
     */
    const keptSpans = (n, id)=>{
        const steps = stepsOf(n);
        for (const one of steps)
        {
            spansOf(one).gone(id);
        }
        if (runs[n + 1] !== id)
        {
            return true;
        }
        for (const one of steps)
        {
            for (const owner of spansOf(one).owners())
            {
                if (owner !== id && identities.live(owner))
                {
                    runs[n + 1] = owner;
                    return true;
                }
            }
        }
        return false;
    };
    /** The run this thread asked last for a step, 0 for none (`Pages.askRun`). */
    let stepAsked = 0;
    /** The ask a place waited for. */
    let stepWaited = 0;
    /**
     * A run of `length` bytes for a step of the range of record `n`, under its name and in no list
     * yet; -1 where there is no room for it now.
     *
     * @param {number} n @param {number} length @param {boolean} wait
     */
    const takeStep = (n, length, wait)=>{
        let at = placeRun(length, false, false, runs[n + 3]);
        if (at < 0)
        {
            // Asked of who may give it, and not waited for: a later take finds it made and
            // kept for this thread. One that needs it now waits a moment, as a sound plays on.
            // Once an ask, one made ahead too: while it stands no place waits again.
            const standing = stepAsked !== 0 && pages.runAsks(stepAsked);
            let seen = pages.roomSeen();
            stepAsked = standing ? stepAsked : pages.askRun(Math.ceil(length / PAGE_BYTES));
            const waits = wait && stepWaited !== stepAsked;
            stepWaited = waits ? stepAsked : stepWaited;
            const until = performance.now() + (waits ? STEP_WAIT_MS : 0);
            for (let left = until - performance.now(); at < 0 && left > 0;
                left = until - performance.now())
            {
                const heard = pages.waitRoom(seen, left);
                seen = pages.roomSeen();
                at = heard ? placeRun(length, false, false, runs[n + 3]) : -1;
            }
        }
        return at;
    };
    /** Step `one` in the list of the range of record `n`. Under the lock. @param {number} n @param {number} one */
    const linkStep = (n, one)=>{
        runs[one + 4] = runs[n + 4];
        Atomics.store(runs, one + 2, KIND_STEP);
        Atomics.store(runs, n + 4, one + 1);
    };
    /** The spans that grow of record `n`, this thread's opening. @param {number} n */
    const grownOf = n=>growSpans({ first: n, most: runs[n + 5],
        longest: Atomics.load(new Int32Array(bufferReaching(memory, pageOf(n) * PAGE_BYTES + 128),
            pageOf(n) * PAGE_BYTES, 32), SPANS_STEP),
        lock: ()=>{
            open();
            lock();
        },
        unlock: ()=>unlockOwned(head, H_LOCK, identity),
        next: one=>runs[one + 4] - 1,
        spans: stepSpans,
        take: (bytes, wait)=>{
            const at = takeStep(n, spansBytes({ bytes }), wait);
            if (at < 0)
            {
                return -1;
            }
            writeSpansHead(memory, at, bytes);
            return recordAt(at);
        },
        link: one=>linkStep(n, one),
        drop: dropStep,
        emptySince: one=>runs[one + 5],
        setEmpty: (one, at)=>{
            runs[one + 5] = at;
        } });
    /**
     * Root `root`, a keeper's, as the head's word holds it: the page it starts.
     *
     * @param {number} root
     */
    const rootWord = root=>{
        if (!(Number.isInteger(root) && root > 0 && root % PAGE_BYTES === 0))
        {
            throw new RangeError(`memory: a keeper's root at ${root}, not at a page's start`);
        }
        return root / PAGE_BYTES;
    };
    /**
     * The mark the pages of record `n`'s run are placed with: whose they are, not
     * another primitive's placed page (`pages.placed`'s -1).
     *
     * @param {number} n
     */
    const markOf = n=>-(2 + n / RUN_WORDS);
    // Whose a run's pages are its record says, to `holderOf`: their mark only which record.
    pages.nameBy(mark=>{
        const n = (-mark - 2) * RUN_WORDS;
        return n >= 0 && n < runs.length && runs[n + 1] !== 0 ? runs[n + 3] : 0;
    });
    /**
     * The mark of the pages of keeper opening `serial`, past every run's: the marks
     * are allotted here alone, so a run and a keeper never share one, nor two keepers
     * opened one after another, and below every name's (`namedMark`).
     *
     * @param {number} serial
     */
    const keeperMarkOf = serial=>markOf(runs.length)
        - (serial >>> 0) % (NAMED - 2 - runs.length / RUN_WORDS);
    /**
     * The keeper claimed for this thread, under the places' lock with its opener
     * and its own mark: its mark. Throws where one is open or being opened.
     */
    const claimKeeper = ()=>{
        // One open or ending (its root still set while its pages go back): refused at
        // once, not waited for at the lock.
        if (Atomics.load(head, H_KEEPER_ROOT) !== 0)
        {
            throw new Error('memory: its keeper is open already, or being opened');
        }
        lock();
        try
        {
            if (Atomics.compareExchange(head, H_KEEPER_ROOT, 0, -identity.id) !== 0)
            {
                throw new Error('memory: its keeper is open already, or being opened');
            }
            Atomics.store(head, H_KEEPER_OPENER, identity.id);
            const mark = keeperMarkOf(Atomics.add(head, H_KEEPER_SERIAL, 1));
            Atomics.store(head, H_KEEPER_MARK, mark);
            return mark;
        }
        finally
        {
            unlockOwned(head, H_LOCK, identity);
        }
    };
    /**
     * The keeper whose root and mark these are ended, under the places' lock: its
     * pages given back by their mark, then its root cleared - so no keeper opens
     * until its pages are back, and none other is ended for it: one opened since has
     * another mark. Ending it twice (a close the fence stopped, finished by the gone)
     * gives nothing twice: a page is taken back by its mark once. Whether it was
     * still that keeper. The caller holds the lock.
     *
     * @param {number} root @param {number} mark
     */
    const endKeeperLocked = (root, mark)=>{
        if (Atomics.load(head, H_KEEPER_ROOT) !== root
            || Atomics.load(head, H_KEEPER_MARK) !== mark)
        {
            return false;
        }
        // No mark: an opener stopped before it chose one took no page.
        if (mark !== 0)
        {
            pageArena(memory, pages, mark, true).end();
        }
        Atomics.store(head, H_KEEPER_ROOT, 0);
        return true;
    };
    /** `endKeeperLocked`, the lock taken. @param {number} root @param {number} mark */
    const endKeeper = (root, mark)=>{
        lock();
        try
        {
            return endKeeperLocked(root, mark);
        }
        finally
        {
            unlockOwned(head, H_LOCK, identity);
        }
    };
    /**
     * The run of record `n` given back from its last page: each taken again by
     * this thread (`retake`), then out of the record, then given - so a thread
     * that ends between leaves the page its own (its `gone` gives it) or still
     * recorded, never lost and never given twice. A page is given only where it is
     * the run's: placed, or taken by `by` (the thread whose give or place this
     * finishes); one neither - given by a host through the pages, perhaps another's
     * now - is left as it is and counted. How many such. Under the lock.
     *
     * @param {number} n @param {number} by
     */
    const giveRun = (n, by)=>{
        let foreign = 0;
        // A plain run from its first page given: a give stopped part way leaves no
        // spans whose head may be given already.
        runs[n + 2] = 0;
        for (let k = runs[n] - 1; k >= 0; k--)
        {
            const page = pageOf(n) + k;
            // A page of a range reserved in the room: its charge first, while the
            // page is still the range's, so a give stopped between is finished by
            // the next and no charge outlives its page.
            if (page >= roomFirst && pages.uncharge(page) < 0)
            {
                foreign++;
                Atomics.add(head, H_FOREIGN_PAGES, 1);
            }
            const ours = pages.takerOf(page) === by || pages.retake(page, markOf(n));
            runs[n] = k;
            if (ours)
            {
                pages.give(page);
            }
            else
            {
                foreign++;
                Atomics.add(head, H_FOREIGN_PAGES, 1);
            }
        }
        runs[n + 1] = 0;
        return foreign;
    };

    /**
     * The small page of record `n`, empty and in no list, given back. This thread's first: one
     * that ends in the middle leaves a run of its own, which its gone gives. Under the lock.
     *
     * @param {number} n @param {number} by
     */
    const giveSmallPage = (n, by)=>{
        Atomics.store(runs, n + 1, identity.id);
        giveRun(n, by);
    };
    /**
     * `bytes`, whole grains, in the small page of record `n`, listed; -1 where it has no block
     * for them. Under the lock.
     *
     * @param {number} n @param {number} bytes
     */
    const placeIn = (n, bytes)=>{
        const spans = smallOf(n);
        const at = spans.spare() < bytes ? -1 : spans.placeIfRoom(bytes);
        at >= 0 && spans.spare() === 0 && unlistSmall(n);
        return at;
    };
    /**
     * `bytes`, whole grains, in a small page that has a block for them, -1 where none of those
     * looked at does: the empty one last, so ranges gather in the others. Under the lock.
     *
     * @param {number} bytes
     */
    const placeSmallLocked = bytes=>{
        const first = head[H_SMALL_PAGES];
        const empty = emptyFirst();
        for (let one = empty ? runs[first - 1 + 2] - KIND_SMALL - 1 : first, looks = 0;
            one !== 0 && looks < SMALL_LOOKS; looks++)
        {
            const n = one - 1;
            const at = placeIn(n, bytes);
            if (at >= 0)
            {
                return at;
            }
            one = runs[n + 2] - KIND_SMALL - 1;
        }
        return empty ? placeIn(first - 1, bytes) : -1;
    };
    /**
     * A small range the head's segment has no block for: in a small page, else in a page made
     * one. -1 where `wait` is false and there is no page now.
     *
     * @param {number} bytes @param {boolean} wait
     */
    const placeSmall = (bytes, wait)=>{
        lock();
        try
        {
            const at = placeSmallLocked(bytes);
            if (at >= 0)
            {
                return at;
            }
        }
        finally
        {
            unlockOwned(head, H_LOCK, identity);
        }
        // A plain run of this thread's till it is listed: its gone gives it.
        const page = placeRun(bytes, false, wait, namedMark('small'));
        if (page < 0)
        {
            return -1;
        }
        writeSpansHead(memory, page, SMALL_ROOM);
        lock();
        try
        {
            const n = recordAt(page);
            Atomics.store(runs, n + 2, KIND_SMALL);
            const at = smallOf(n).placeIfRoom(bytes);
            listSmall(n);
            return at;
        }
        finally
        {
            unlockOwned(head, H_LOCK, identity);
        }
    };
    /**
     * The range at `at` of the small page of record `n` given back; whether one was placed there.
     * The page goes with its last range where another is empty already: with none kept, a range
     * placed and given in turn would take a page and give it back each time.
     *
     * @param {number} at @param {number} n
     */
    const giveSmall = (at, n)=>{
        lock();
        try
        {
            const spans = smallOf(n);
            tellsIn(at, PAGE_BYTES) && spans.holds(at)
                && tellNoMore(memory.buffer, at, spans.lengthOf(at));
            if (!spans.giveIfPlaced(at))
            {
                return false;
            }
            runs[n + 2] === KIND_SMALL && listSmall(n);
            // The first already, it stays: only the first is ever empty.
            if (spans.empty() && head[H_SMALL_PAGES] !== n + 1)
            {
                unlistSmall(n);
                emptyFirst() ? giveSmallPage(n, identity.id) : listSmall(n);
            }
            return true;
        }
        finally
        {
            unlockOwned(head, H_LOCK, identity);
        }
    };

    /**
     * Every range thread `id` placed, given back; the places' lock, where the thread
     * held it, broken: its lists may be cut mid-change only by a thread that died
     * inside the microseconds of a place or a give.
     *
     * @param {number} id
     */
    const reclaim = id=>{
        // Inside the lock (a place, a give, a keeper's claim): waited out a bounded
        // time, as a gone waits, then passed straight to this repair.
        lockForRepair(head, H_LOCK, identity, id, reclaim, 'memory places');
        // A keeper it was opening or had open, and did not close: its pages given
        // back, then its root freed - in that order, so that no keeper opened
        // after takes pages its end would give. Under the lock its claim is made
        // under, so its opener and mark are whole and no keeper opens meanwhile.
        try
        {
            const root = Atomics.load(head, H_KEEPER_ROOT);
            if (root === -id || root > 0 && Atomics.load(head, H_KEEPER_OPENER) === id)
            {
                endKeeperLocked(root, Atomics.load(head, H_KEEPER_MARK));
            }
        }
        finally
        {
            unlockOwned(head, H_LOCK, identity);
        }
        smalls.gone(id);
        lock();
        try
        {
            // The small pages' list made again from the pages: a thread may have ended in the
            // middle of a change of it.
            head[H_SMALL_PAGES] = 0;
            for (let n = 0; n < runs.length; n += RUN_WORDS)
            {
                const holder = runs[n + 1];
                if (holder === 0)
                {
                    continue;
                }
                // Whoever took a small page, it is every thread's while a range is in it.
                if (runs[n + 2] >= KIND_SMALL)
                {
                    const spans = smallOf(n);
                    spans.gone(id);
                    runs[n + 2] = KIND_SMALL;
                    if (spans.empty())
                    {
                        giveSmallPage(n, id);
                    }
                    else if (spans.spare() > 0)
                    {
                        listSmall(n);
                    }
                    continue;
                }
                if (runs[n + 2] === KIND_SPANS && keptSpans(n, id))
                {
                    continue;
                }
                // A step is its first run's, whoever took it: only one in no list, its taker or
                // giver gone between, is given back here.
                if (runs[n + 2] === KIND_STEP && listedStep(n))
                {
                    Atomics.store(runs, n + 1, identity.id);
                    continue;
                }
                if (holder === id)
                {
                    dropSteps(n);
                    giveRun(n, id);
                }
                // Another's run it was giving back, its last page taken again by
                // it and still recorded: the give goes on from there.
                else if (runs[n] > 0 && pages.takerOf(pageOf(n) + runs[n] - 1) === id)
                {
                    giveRun(n, id);
                }
                else if (runs[n] === 0)
                {
                    runs[n + 1] = 0;
                }
            }
        }
        finally
        {
            unlockOwned(head, H_LOCK, identity);
        }
    };
    /**
     * `give`'s work, its own close's too (a worker's range given back as the
     * memory closes): any live thread gives any range; a fenced one, whose ranges
     * a gone may have reclaimed and another placed again, gives none.
     *
     * @param {number} at
     */
    const giveAt = at=>{
        // A small range's fence is checked by the spans' give.
        if (at >= smallBase && at < smallBase + small.bytes)
        {
            tellsIn(at, small.bytes) && smalls.holds(at)
                && tellNoMore(memory.buffer, at, smalls.lengthOf(at));
            if (!smalls.giveIfPlaced(at))
            {
                throw new RangeError(`memory: no range placed at ${at}`);
            }
            return;
        }
        identity.check();
        const n = smallAt(at);
        if (n >= 0)
        {
            if (!giveSmall(at, n))
            {
                throw new RangeError(`memory: no range placed at ${at}`);
            }
            return;
        }
        lock();
        let given;
        try
        {
            given = giveLocked(at);
        }
        finally
        {
            unlockOwned(head, H_LOCK, identity);
        }
        if (!given)
        {
            throw new RangeError(`memory: no range placed at ${at}`);
        }
    };
    /**
     * Who holds the first page held of the `count` from `from`, in words: what a
     * place that would grow over them is refused by.
     *
     * @param {number} from @param {number} count
     */
    const heldBy = (from, count)=>{
        for (let page = from; page < from + count; page++)
        {
            if (page >= roomFirst)
            {
                return `page ${page} is past the account's pages`;
            }
            const mark = pages.markOf(page);
            const n = (-mark - 2) * RUN_WORDS;
            if (mark < 0 && n < runs.length && runs[n + 1] !== 0)
            {
                if (runs[n + 2] >= KIND_SMALL)
                {
                    return `page ${page} is a page of small ranges`;
                }
                return `page ${page} is a run of identity ${runs[n + 1]}'s`;
            }
            const name = pages.nameOn(page);
            if (name !== '')
            {
                return `page ${page} is placed as ${name}`;
            }
            if (mark < 0)
            {
                return `page ${page} is the keeper's`;
            }
            const taker = pages.takerOf(page);
            if (taker > 0)
            {
                return `page ${page} is taken by identity ${taker}`;
            }
            if (pages.taken(page))
            {
                return `page ${page} is placed with no mark: the small ranges', a space of`
                    + ' frames\' or a host\'s own';
            }
        }
        return 'the memory would not grow to them';
    };
    /**
     * Page `page` of the range at `at`, reached and not charged, charged now (`reach`).
     * Apart from `reach`'s walk: closures there would make each page's binding a
     * context of its own, a cost every reach of a page already reached would pay.
     *
     * @param {number} at @param {number} page
     */
    const chargeReached = (at, page)=>{
        // Charged at once where a page is free, else asked of the spaces: a call of
        // `withRoom` on each page would cost a reach of a new page 13%.
        if (pages.charge(page) === null)
        {
            pages.withRoom(1, chargePage, reachRefused, at, page);
        }
    };
    /** `chargeReached`'s take. @param {number} at @param {number} page */
    const chargePage = (at, page)=>pages.charge(page);
    /** `chargeReached`'s refusal. @param {number} at @param {number} page */
    const reachRefused = (at, page)=>`memory: no room to reach byte ${page * PAGE_BYTES - at}`
        + ` of the range at ${at}: ${pages.free()} pages free`;
    /** `placeRun`'s take of the account. @param {number} bytes @param {number} length */
    const takeRun = (bytes, length)=>pages.takeRun(length);
    /** `placeRun`'s refusal. @param {number} bytes */
    const runRefused = bytes=>`memory: no room for ${bytes} bytes: ${pages.free()} pages`
        + ' free, none in a run that long';
    /**
     * `record(n, length)` written under the places' lock; where it is not - the lock
     * refused (`LockHeld`, `Fenced`) - the pages `[page, page + count)` this thread took
     * for it given back before the throw goes on: a place's run or a grow's pages are
     * never left taken with no record to give them back by.
     *
     * @param {number} page @param {number} count
     * @param {(n: number, length: number) => void} record @param {number} n @param {number} length
     */
    const recordOrGive = (page, count, record, n, length)=>{
        let recorded = false;
        try
        {
            lock();
            try
            {
                record(n, length);
                recorded = true;
            }
            finally
            {
                unlockOwned(head, H_LOCK, identity);
            }
        }
        finally
        {
            if (!recorded)
            {
                for (let k = 0; k < count; k++)
                {
                    pages.give(page + k);
                }
            }
        }
    };
    /** A run's record: its length, kind and owner, the owner word last. @param {number} n @param {number} length */
    const writeRun = (n, length)=>{
        runs[n] = length;
        runs[n + 2] = 0;
        runs[n + 3] = naming;
        runs[n + 4] = 0;
        runs[n + 5] = 0;
        runs[n + 1] = identity.id;
    };
    /** The mark of the name the run being placed is under (`named`), 0 for none. */
    let naming = 0;
    /** A run's length, grown. @param {number} n @param {number} length */
    const writeLength = (n, length)=>{
        runs[n] = length;
    };
    /**
     * `place`'s run of whole pages, this thread's, recorded by its first page:
     * reserved in the address room where `reaching`, else taken of the account.
     *
     * @param {number} bytes @param {boolean} reaching @param {boolean} [waits]
     * @param {number} [mark]  its name's
     * @param {boolean} [waits]  for room; false: -1 where there is none now
     */
    const placeRun = (bytes, reaching, waits = true, mark = 0)=>{
        identity.check();
        const length = Math.ceil(bytes / PAGE_BYTES);
        const reserved = reaching ? pages.reserveRun(length) : null;
        if (reaching && reserved === null)
        {
            throw new RangeError(`memory: no room for ${bytes} bytes reserved in the`
                + ` ${gib(directory.pages.room * PAGE_BYTES)} of address room past the RAM,`
                + ' none free in a run that long');
        }
        // The address room is no frame's to give back: only the RAM's pages wait.
        const run = reserved !== null ? { page: reserved, given: [] }
            : waits ? pages.withRoom(length, takeRun, runRefused, bytes, length)
                : pages.takeRun(length, 1, 'stays-here');
        if (run === null)
        {
            return -1;
        }
        // Recorded with its owner (the owner word last) before its pages are
        // placed: at every instant either the pages' words (taken by this id:
        // `pages.gone`) or the record (`reclaim`) say whose the run is. Its record
        // is its first page's, which no other run holds while this one takes it.
        const n = (run.page - firstPage) * RUN_WORDS;
        naming = mark;
        recordOrGive(run.page, length, writeRun, n, length);
        pages.placed(run.page, length, markOf(n));
        // Pages given before keep what they held; those the memory grew to are zeros.
        const given = run.given;
        for (let i = 0; i < given.length; i++)
        {
            fresh(given[i] * PAGE_BYTES, PAGE_BYTES);
        }
        // Its pages' take grew this thread's view of the memory to them (`reaches`).
        return run.page * PAGE_BYTES;
    };
    // Before the account's repair: the runs this id recorded are given back here,
    // placed or still taken by it, so `pages.gone` finds none of them after.
    const unrepair = identities.onGone(identity.id, reclaim, true, 'the memory');
    /** The workers attached here, each with what ends it. @type {Map<object, (why: string) => void>} */
    const workers = new Map();
    /**
     * The port each is asked to leave by, how often it was, and what it answered the last ask:
     * null once it left, whichever ask that answers; the text of one given up is not taken.
     *
     * @type {Map<object, { door: MessagePort, asks: number, still?: string | null }>}
     */
    const doors = new Map();
    /** The ids of those not ended yet: their ends come by this thread's event loop. @type {Set<number>} */
    const attached = new Set();
    /** The ends put off, a lock they need held by another of these (`attach`). @type {Set<() => void>} */
    const putOff = new Set();

    /** A failure that is the thread's own fence: its step done, its gone does the rest. */
    const ownFence = (/** @type {unknown} */ e)=>e instanceof Fenced && identity.fenced();
    /** Whether this close is one asked by `leave`, which leaves nothing open. */
    let leaving = false;
    /** What `close` answers: the repairs the close that parted dropped. */
    let dropped = 0;
    /**
     * `close`'s steps. Each over many - workers, what it opened - runs for every one
     * whatever another throws, and is done once none is left.
     */
    const closing = resumable([
        // Its workers ended first, each by its own end: said gone, its link closed,
        // its range given back while this thread still may - an attach still waiting
        // then fails as ended, and gives nothing back twice.
        ['ending its workers', ()=>{
            /** @type {unknown[]} */
            const failed = [];
            for (const end of [...workers.values()])
            {
                try
                {
                    end('the memory was closed');
                }
                catch (e){
                    failed.push(e);
                }
            }
            // A worker's end not done holds its link's range.
            if (workers.size > 0 && !identity.fenced())
            {
                throw new AggregateError(failed, `${workers.size} worker's end not done`
                    + failed.map(e=>`: ${messageOf(e)}`).join(''));
            }
        }],
        // The keeper this thread opened, closed, and its root cleared in the same
        // step: letting go, which a fenced thread may do - a root left would lead
        // every opening after to a keeper closed.
        ['closing what it opened', ()=>{
            /** @type {unknown[]} */
            const failed = [];
            for (const one of [...opened])
            {
                try
                {
                    one.close();
                }
                catch (e){
                    if (!ownFence(e))
                    {
                        failed.push(e);
                    }
                }
            }
            if (failed.length > 0)
            {
                throw new AggregateError(failed, `${failed.length} of what it opened did not`
                    + ` close${failed.map(e=>`: ${messageOf(e)}`).join('')}`);
            }
            // Check after all closes: the last end closed may have released
            // the first end's unread arena records on this same thread.
            for (const one of opened)
            {
                if (/** @type {any} */ (one).whenReleased?.() === null)
                {
                    opened.delete(one);
                }
            }
            if (opened.size > 0 && !identity.fenced())
            {
                throw new Error(`${opened.size} still closing (a link closed inside its own`
                    + ' pump, a peer still reading placed records, a keeper being opened):'
                    + ' retry after the pump, peer or open finishes');
            }
            opened.clear();
        }],
        ['taking off its repair', ()=>{
            unrepair();
        }],
        ['giving back its ranges', ()=>{
            identity.check();
            tellNoMore(memory.buffer, 0, Infinity);
            reclaim(identity.id);
        }],
        ['ending its pages\' opening', ()=>{
            pages.close();
        }],
        // A worker that goes on in another run may let nothing drop: what it opened by hand
        // would be used on in a memory it is no thread of.
        ['what was opened by hand', ()=>{
            const still = leaving ? identities.openings(identity.id) : [];
            if (still.length > 0)
            {
                throw new Error(`${still.join(', ')} not closed`);
            }
        }],
        ['parting', ()=>{
            dropped = identity.part();
        }],
    ], ownFence);

    /**
     * One step of a space's end from outside (`endSpace`): whether it is done, and the pages under
     * its head its host's. Off the account already (`ticket`), its words are asked nothing any
     * more, as another that ended it too may have given them; the opening is closed.
     *
     * @param {import('./frames.js').Frames} frames @param {() => boolean} stands
     * @param {number} ticket
     */
    const endOf = (frames, stands, ticket)=>{
        const began = pages.lookIn();
        try
        {
            if (stands())
            {
                return frames.close({ end: true, left: true });
            }
            if (ticket === 0 || !pages.looksPassed(ticket))
            {
                return false;
            }
            frames.close();
            return true;
        }
        finally
        {
            began && pages.lookOut();
        }
    };
    const self = {
        /** The shared memory, to hand to other threads and to wasm that imports it. */
        memory,
        /**
         * A view from byte zero, tracking growth where the engine supports it.
         * @param {number} [end] the first byte past what the reader needs
         */
        bytes(end = 0){
            if (!readerBytes)
            {
                // Opt in once. Changing the buffer affects other users of this handle.
                const handle = /** @type {WebAssembly.Memory & {
                 *     toResizableBuffer?: () => SharedArrayBuffer }} */ (memory);
                readerBytes = new Uint8Array(handle.toResizableBuffer?.() ?? memory.buffer);
            }
            readerBytes = viewReaching(readerBytes, memory, end);
            return readerBytes;
        },
        /** This thread's identity: what every primitive opened here is opened with. */
        identity,
        /**
         * The threads' identities: `identities.gone(id)` says a thread gone.
         *
         * @type {import('./identity.js').Identities}
         */
        identities,
        /** The pages' account. */
        pages,
        /** An arena of the pages, for a host's own ranges of whole pages. */
        arena,
        /** The RAM and the commit limit, in bytes. */
        hot: head[H_HOT] * PAGE_BYTES,
        limit: head[H_LIMIT] * PAGE_BYTES,
        /** The address room past the RAM that places charged as reached lie in, in bytes. */
        reserve: directory.pages.room * PAGE_BYTES,
        /**
         * The bytes of the RAM one space of frames may have as its window (`openFrames`'
         * `window`), each frame's home its number further: where they begin, and how many. Others
         * take pages there as long as no frame of it needs them. Null where none was asked for.
         *
         * @type {{ at: number, bytes: number } | null}
         */
        window: pages.homes === 0 ? null : { at: pages.homesAt * PAGE_BYTES,
            bytes: pages.homes * PAGE_BYTES },
        /**
         * The memory's address type in WebAssembly's words, 'i64' past 4 GiB: what a
         * module that imports it declares, and so which loads and stores a translator
         * emits over it (an i64 address, or an i32).
         *
         * @type {'i32' | 'i64'}
         */
        address: head[H_ADDRESS] === 64 ? 'i64' : 'i32',
        /**
         * The bytes of a frame table's entry over this memory, 4 or 8: what a
         * translator's emitted lookup of a guest address loads (an i32 entry or an i64).
         */
        entryBytes: head[H_ENTRY_BYTES],

        /**
         * A range of `bytes` for a primitive (`create...({ memory, at })`), this
         * thread's until it is given back: from the small ranges' segment where it is
         * a quarter of it or less, else a run of whole pages. Its bytes are zeros, and
         * this thread's `memory.buffer` reaches it, so a view made over it here at once
         * holds however another thread grew the memory; a thread it is handed to
         * makes its view with `bufferReaching`. Where no run is free and spaces of
         * frames hold pages, asks them for room and waits (`Pages.withRoom`); throws
         * where there is still none.
         *
         * `reaching`: a run of whole pages reserved in the address room past the RAM
         * (`reserve`), charged nothing until its holder says a part of it reached
         * (`reach`), then a page of the RAM's account for each page reached - for a
         * table indexed directly over a space most of which is never written. Its
         * bytes are zeros all the same, and the memory reaches the whole of it.
         *
         * `wait: false`: no wait for room, nor a throw for want of it: -1 where there is
         * none now, for a taker that has another way.
         *
         * `name`, one to six letters from a to z: what `pages.holderOf` says its pages are, on
         * any thread; a small range lies among others' and has none.
         *
         * @param {number} bytes
         * @param {{ reaching?: boolean, wait?: boolean, name?: string }} [options]
         * @returns {number}
         */
        place(bytes, options){
            open();
            // The fence is checked by the place taken: the spans', or `placeRun`'s.
            if (!(Number.isInteger(bytes) && bytes > 0))
            {
                throw new RangeError(`memory: a place of ${bytes} bytes`);
            }
            const reaching = options?.reaching ?? false;
            if (typeof reaching !== 'boolean')
            {
                throw new TypeError(`memory: a place's reaching of ${String(reaching)}: a boolean`);
            }
            const wait = options?.wait ?? true;
            if (typeof wait !== 'boolean')
            {
                throw new TypeError(`memory: a place's wait of ${String(wait)}: a boolean`);
            }
            const mark = options?.name === undefined ? 0 : namedMark(options.name);
            if (!reaching && bytes <= small.bytes / 4)
            {
                // A primitive's range starts on a grain: a place of a grain is never packed.
                const length = alignUp(bytes, GRAIN);
                const at = smalls.placeIfRoom(length);
                if (at >= 0)
                {
                    return at;
                }
                if (length <= SMALL_MOST)
                {
                    return placeSmall(length, wait);
                }
            }
            return placeRun(bytes, reaching, wait, mark);
        },

        /**
         * Bytes `[from, to)` of the range `place` answered `at` with `reaching`, about
         * to be written: each of its pages not reached before charged a page of the
         * RAM's account, which the range holds until it is given back. Any thread
         * that holds the range reaches it; one page reached by two at once is charged
         * once. A page the account lacks is asked of the spaces of frames as a place's
         * run is (`Pages.withRoom`). Throws where `at` is no such range, or the account
         * has still no free page (the pages before the one it stopped at charged).
         *
         * @param {number} at @param {number} from @param {number} to
         */
        reach(at, from, to){
            open();
            identity.check();
            const first = at / PAGE_BYTES;
            const n = recordAt(at);
            if (!(n >= 0 && first >= roomFirst && pages.markOf(first) === markOf(n)))
            {
                throw new RangeError(`memory: no range placed reaching at ${at}`);
            }
            if (!(Number.isInteger(from) && Number.isInteger(to) && from >= 0 && from < to
                && to <= runs[n] * PAGE_BYTES))
            {
                throw new RangeError(`memory: bytes ${from} to ${to} of a range of`
                    + ` ${runs[n] * PAGE_BYTES} reached`);
            }
            for (let page = first + Math.floor(from / PAGE_BYTES);
                page < first + Math.ceil(to / PAGE_BYTES); page++)
            {
                if (!pages.charged(page))
                {
                    chargeReached(at, page);
                }
            }
        },

        /**
         * Gives back the range `place` answered `at`, whichever thread placed it:
         * its primitive closed. Throws where none is placed there.
         *
         * @param {number} at
         */
        give(at){
            open();
            giveAt(at);
        },

        /**
         * The range `place` answered `at` made `bytes` long in place, its bytes past
         * the old end zeros: never moved, so whoever reads it where it lies reads it
         * there still. A run of whole pages, from the thread that holds it, takes the
         * pages right after it where they are free; a small range grows inside the
         * block of the small segment it lies in (`spans.grow`). Where the room after it
         * is held, `NoRoom` (`'after'`) saying by whom: growing in place depends on it,
         * so a registry that must grow plans for the refusal (a next chunk placed and
         * linked from the last, say). A place `reaching` does not grow.
         *
         * @param {number} at @param {number} bytes
         * @returns {number}
         */
        grow(at, bytes){
            if (self.growIfRoom(at, bytes) >= 0)
            {
                return at;
            }
            if (at >= smallBase && at < smallBase + small.bytes)
            {
                return smalls.grow(at, bytes);
            }
            const inSmall = smallAt(at);
            if (inSmall >= 0)
            {
                return smallOf(inSmall).grow(at, bytes);
            }
            const n = recordAt(at);
            const length = runs[n];
            throw new NoRoom('a place', bytes, 'after', { what: 'memory',
                detail: `the range at ${at} is ${length * PAGE_BYTES} bytes, and ${heldBy(
                    pageOf(n) + length, Math.ceil(bytes / PAGE_BYTES) - length)}` });
        },
        /**
         * `grow`, a refusal its answer, -1, and nothing made for it: for a caller that places
         * the range elsewhere then, as at every read that needs more.
         *
         * @param {number} at @param {number} bytes
         * @returns {number}
         */
        growIfRoom(at, bytes){
            open();
            if (!(Number.isInteger(bytes) && bytes > 0))
            {
                throw new RangeError(`memory: a place grown to ${bytes} bytes`);
            }
            if (at >= smallBase && at < smallBase + small.bytes)
            {
                return smalls.growIfRoom(at, bytes);
            }
            identity.check();
            const inSmall = smallAt(at);
            if (inSmall >= 0)
            {
                lock();
                try
                {
                    return smallOf(inSmall).growIfRoom(at, bytes);
                }
                finally
                {
                    unlockOwned(head, H_LOCK, identity);
                }
            }
            const n = recordAt(at);
            if (n < 0)
            {
                throw new RangeError(`memory: no range placed at ${at}`);
            }
            if (runs[n + 1] !== identity.id || pageOf(n) >= roomFirst
                || runs[n + 2] === KIND_SPANS || runs[n + 2] === KIND_STEP)
            {
                throw new RangeError(`memory: the range at ${at} is ${runs[n + 1] !== identity.id
                    ? `identity ${runs[n + 1]}'s, grown only by its holder`
                    : 'a place reaching or spans, which does not grow'}`);
            }
            const length = runs[n];
            const wanted = Math.ceil(bytes / PAGE_BYTES);
            if (wanted <= length)
            {
                return at;
            }
            const from = pageOf(n) + length;
            const run = pages.takeAt(from, wanted - length);
            if (run === null)
            {
                return -1;
            }
            // The record first, then the pages placed: a thread that ends between leaves
            // the pages taken by it, which its gone gives back with the run.
            recordOrGive(from, wanted - length, writeLength, n, wanted);
            pages.placed(from, wanted - length, markOf(n));
            for (let i = 0; i < run.given.length; i++)
            {
                fresh(run.given[i] * PAGE_BYTES, PAGE_BYTES);
            }
            return at;
        },

        /**
         * Spans of `bytes` in a run of whole pages of their own, this thread's: byte
         * spans any thread places, gives, lends and takes back (`spans.js`), each its
         * owner's. The memory's repair visits them as it does the small ranges: a
         * thread said gone has its spans given back or returned to their lenders, and
         * the run, its holder gone, is held on by a live thread that holds a span of it,
         * or given back with none left. `give(at)` gives the run back where every span
         * left in it is the giver's, and throws where another holds one. Opened on
         * another thread from its place with `spansAt(at)`.
         *
         * `name` as `place`'s. `most`, more than `bytes`: spans that grow (`growSpans`), a step of
         * `bytes` taken now and others as they fill, `most` bytes of them at the most, each given
         * back once it was empty some seconds; the same spans but for `figures`. `step`: runs that
         * grow, the first of the pages `bytes` need, each after it as long as all before it are
         * together, up to `step` bytes with its head, and each filled with spans to its end.
         *
         * @param {number} bytes @param {{ name?: string, most?: number, step?: number }} [options]
         */
        spans(bytes, options){
            open();
            const mark = options?.name === undefined ? 0 : namedMark(options.name);
            const most = options?.most ?? 0;
            most === 0 || whole('memory', 'the most of spans', most, bytes, 2 ** 31 - 1);
            const step = options?.step ?? 0;
            if (step !== 0)
            {
                whole('memory', 'the longest step of spans', step, PAGE_BYTES, 2 ** 30);
                if (most === 0 || step % PAGE_BYTES !== 0)
                {
                    throw new RangeError(`memory: spans that grow by steps up to ${step} bytes:`
                        + ' whole pages, and with the most of them all');
                }
            }
            identity.check();
            const length = Math.ceil(spansBytes({ bytes }) / PAGE_BYTES) * PAGE_BYTES;
            const filled = step === 0 ? bytes
                : Math.max(bytes, Math.min(most, spansWithin(length)));
            const at = placeRun(length, false, true, mark);
            writeSpansHead(memory, at, filled);
            new Int32Array(memory.buffer, at, 32)[SPANS_STEP] = most > bytes ? step : 0;
            lock();
            try
            {
                runs[recordAt(at) + 5] = most > bytes ? most : 0;
                runs[recordAt(at) + 2] = KIND_SPANS;
            }
            finally
            {
                unlockOwned(head, H_LOCK, identity);
            }
            return self.spansAt(at);
        },

        /**
         * The spans `spans(bytes)` placed at `at`, opened on this thread with its
         * identity. Throws where no spans' run starts there.
         *
         * @param {number} at
         */
        spansAt(at){
            open();
            const n = recordAt(at);
            if (n < 0 || runs[n + 2] !== KIND_SPANS)
            {
                throw new RangeError(`memory: no spans placed at ${at}`);
            }
            return runs[n + 5] > 0 ? grownOf(n) : spansOf(n);
        },

        /**
         * The account named `name` in the head, as `openAccount` opens it.
         *
         * @param {string} name @param {Parameters<typeof openAccount>[1]} [options]
         */
        account(name, options){
            const where = directory.accounts[name];
            if (where === undefined)
            {
                throw new RangeError(`memory: no account named ${name}`);
            }
            const buffer = /** @type {any} */ (bufferReaching(memory, where.at + accountBytes()));
            return openAccount({ buffer, at: where.at, kinds: where.kinds }, options);
        },

        /**
         * The run's keeper, over the memory's arena, its readers' entries for every
         * thread: one a memory, its root written in the head for the readers.
         *
         * @param {Omit<import('./keeper.js').KeeperOptions, 'memory' | 'readers'>} [options]
         * @returns {Promise<import('./keeper.js').Keeper>}
         */
        async openKeeper(options = {}){
            open();
            identity.check();
            // Claimed before the await, so that of two threads opening one only does:
            // the opener's id negated, freed by its gone where it dies meanwhile.
            // With it, under the places' lock, its opener and its own mark - whose the
            // keeper is to a gone, and which pages are its - so a gone
            // reads them whole, and a thread that stops between them is waited out
            // before its lock is broken, never writing over a later keeper's.
            const mark = claimKeeper();
            /** @type {import('./keeper.js').Keeper} */
            let keeper;
            /** The keeper's own close, once it opened. @type {(() => boolean) | null} */
            let closeKeeper = null;
            /** The head's word its place is held by: its claim, then its root. */
            let word = -identity.id;
            let said = false;
            // Its end - its close, the host's or the object's, and an open that failed
            // - in two steps: the keeper's own close (its disk, its side here), then its
            // place in the memory given back - every page of its arena while its root
            // still keeps any other keeper from opening (so no other page carries the
            // mark), then the root cleared; a claim its gone took back is not this
            // keeper's any more and is left. A step that throws (the places' lock held)
            // is resumed by the next close; the keeper leaves what this thread opened
            // only once both are done. A fenced thread changes neither page nor root:
            // its gone does both.
            const ending = resumable([
                ['closing it', ()=>{
                    said = closeKeeper?.() ?? said;
                }],
                ['giving back its place', ()=>{
                    if (!identity.fenced())
                    {
                        endKeeper(word, mark);
                    }
                }],
            ], ownFence);
            const end = ()=>ending.run('a keeper\'s close', 'its next close (the memory\'s too)');
            /** Whether its open settled: its end runs only from then on. */
            let ready = false;
            /**
             * A close of `one`, the keeper in what this thread opened: it leaves only
             * once its end is done. @param {{ close: () => boolean }} one
             */
            const closeOf = one=>()=>{
                if (ready && end())
                {
                    opened.delete(one);
                }
                return said;
            };
            // In what this thread opened from its claim on: the thread's close while it
            // opens stops for it, and the close after the open settled resumes its end.
            const held = { close: ()=>false };
            held.close = closeOf(held);
            opened.add(held);
            // Its own arena: what it took is given back whole at its close, as the
            // root that led to it is cleared and nothing reaches it any more.
            try
            {
                // Loaded by the thread that opens it alone: the others join with no keeper's
                // code. After the claim, which the rollback below gives back where its
                // file does not come.
                const { openKeeper } = await import('./keeper.js');
                if (closed)
                {
                    throw new Error('memory: closed while its keeper was being opened');
                }
                identity.check();
                const own = pageArena(memory, pages, mark, true);
                keeper = await openKeeper({ budget: self.hot, diskBytes: self.limit - self.hot,
                    diskCharged: ()=>pages.committedNow() * PAGE_BYTES,
                    // A bound the host gives is the whole of the disk it may have.
                    diskPromised: options.diskBytes === undefined ? self.limit - self.hot
                        : undefined, ...options, memory: own,
                    readers: { places: directory.identities.count,
                        slots: directory.readers.slots } });
                closeKeeper = keeper.close;
                if (closed)
                {
                    throw new Error('memory: closed while its keeper was being opened');
                }
                // Published only while the claim is still this thread's: said gone
                // meanwhile, its claim was freed and it publishes nothing.
                identity.check();
                const root = rootWord(keeper.shared.root);
                if (Atomics.compareExchange(head, H_KEEPER_ROOT, word, root) !== word)
                {
                    throw new Error('memory: its keeper\'s opening was taken back: this'
                        + ' thread was said gone while it opened');
                }
                word = root;
            }
            catch (e){
                ready = true;
                try
                {
                    held.close();
                }
                catch (_e){
                    // Still in what this thread opened: its close resumes the end.
                    throw new AggregateError([e, _e], `memory: its keeper did not open`
                        + ` (${messageOf(e)}), and ${messageOf(_e)}`, { cause: _e });
                }
                throw e;
            }
            ready = true;
            opened.delete(held);
            const opening = keeper;
            opening.close = closeOf(opening);
            opened.add(opening);
            return opening;
        },

        /**
         * A reader of the memory's keeper on this thread, with this thread's identity.
         *
         * @param {import('./reader.js').KeeperCalls} keeper
         * @returns {import('./reader.js').Reader}
         */
        reader(keeper){
            const word = Atomics.load(head, H_KEEPER_ROOT);
            if (word <= 0)
            {
                throw new Error(`memory: no keeper is open on it yet (openKeeper)${word === 0 ? ''
                    : ': one is being opened'}`);
            }
            const reader = createReader({ shared: { memory, root: word * PAGE_BYTES }, keeper,
                identity, pages });
            // Closed by its own close (which never refuses), it leaves what the memory
            // closes and holds.
            const close = reader.close;
            reader.close = ()=>{
                close();
                opened.delete(reader);
            };
            opened.add(reader);
            return reader;
        },

        /**
         * A side of a link opened with this thread's identity, closed at `close()`.
         *
         * @param {import('./link.js').LinkEnd} end @param {import('./link.js').Handlers} [handlers]
         * @param {Omit<NonNullable<Parameters<typeof openLink>[2]>, 'identity'>} [options]
         */
        link(end, handlers, options){
            open();
            // Attached workers and their parents open links here. Only a
            // range in this link's own memory can cross as an offset.
            const local = end.memory === memory
                || isBufferOf(memory, end.memory);
            const link = openLink(end, handlers, { arena: local ? arena : undefined,
                ...options, identity });
            // Let go of - closed, at once or as its own pump leaves, or ended by the
            // other side - it leaves what the memory closes and holds.
            link.whenReleased()?.then(()=>opened.delete(link));
            opened.add(link);
            return link;
        },

        /**
         * Hands `worker` its part of the run: a place in the identities taken for
         * it, and a link between this thread and it placed in the memory, both sent
         * in one message with `extra` (anything structured clone takes); the worker
         * takes it with `joined()`. Answers once the worker joined: its id and this
         * thread's side of the link. The worker's end - Node's `exit` and `error`,
         * a browser's `error` - says it gone (`identities.gone`), closes the link
         * and gives its range back; a browser says nothing of a worker that ends
         * otherwise, so a host ends one with `end(worker)`. Throws for a worker
         * attached already, and where the worker ends, or does not join in
         * `timeoutMs`, first.
         *
         * @param {AttachedWorker} worker
         * @param {{ extra?: unknown, transfer?: unknown[],
         *     link?: import('./link.js').LinkOptions,
         *     handlers?: import('./link.js').Handlers,
         *     calls?: Omit<NonNullable<Parameters<typeof openLink>[2]>, 'identity'>,
         *     timeoutMs?: number }} [options]  link: the link's shape; handlers and calls:
         *     what this side answers with, as `openLink` takes them; transfer: what
         *     `extra` holds that is moved, not cloned (ports), with the one message
         * @returns {Promise<{ id: number, link: import('./link.js').Link }>}
         */
        async attach(worker, { extra, transfer = [], link: shape = {}, handlers, calls,
            timeoutMs = JOIN_MS } = {})
        {
            open();
            identity.check();
            if (workers.has(worker))
            {
                throw new Error('memory: this worker is attached already');
            }
            /** What it took so far: `end` gives back each, on any throw and at the end. */
            /** @type {import('./identity.js').Identity | null} */
            let theirs = null;
            let at = -1;
            /** @type {import('./link.js').Link | null} */
            let link = null;
            const { port1: door, port2: theirDoor } = new MessageChannel();
            let listening = false;
            /** @type {string | null} */
            let ended = null;
            const node = typeof worker.on === 'function';
            /** Whether its thread is known to have ended: Node says so, a browser by its life. */
            let exited = false;
            const life = node ? '' : lifeName();
            let asked = false;
            /** @type {number | null} */
            let heldSince = null;
            /** Its end put off gone on with, once. */
            const again = ()=>{
                putOff.delete(again) && onEnd(ended);
            };
            /** @param {any} why */
            const onEnd = why=>{
                // A browser's worker may run on after an error: fenced now, it is of
                // no use, and is stopped.
                if (!node)
                {
                    worker.terminate();
                }
                // An event's listener has no caller to throw to: what its end could not
                // do is said on the console, not thrown into the event loop.
                try
                {
                    end(why instanceof Error ? why.message : why?.message ?? `exit code ${why}`);
                }
                catch (e){
                    console.error(e);
                }
            };
            /** @param {any} code */
            const onExit = code=>{
                exited = true;
                onEnd(code);
            };
            /**
             * The end's steps: its thread repaired, then its link closed, then the link's
             * range given back - never the range before the repair of the thread that
             * held it.
             */
            const ending = resumable([
                ['its thread\'s end', ()=>{
                    // One that left closed its part itself, and writes there no more. As the
                    // memory is closed nobody waits: its owner is done with it.
                    if (node || exited || closed || doors.get(worker)?.still === null)
                    {
                        return;
                    }
                    if (!asked)
                    {
                        asked = true;
                        lifeOver(life, ()=>{
                            exited = true;
                            onEnd(ended);
                        });
                    }
                    return LATER;
                }],
                ['its repair', ()=>{
                    if (theirs === null)
                    {
                        return;
                    }
                    const { id } = theirs;
                    attached.delete(id);
                    heldSince ??= performance.now();
                    // Past the bound its holder is one that hangs: waited for and said.
                    const over = performance.now() - heldSince > GONE_BOUND_MS;
                    try
                    {
                        // One that left closed all it had open: nothing of it is to mend, and the
                        // repair of a space walks every page of the RAM to know it.
                        if (doors.get(worker)?.still !== null)
                        {
                            identities.gone(id, { ended: exited,
                                awaits: over ? null : holder=>attached.has(holder) });
                        }
                    }
                    catch (e){
                        if (over || !(e instanceof LockHeld) || !attached.has(e.holder))
                        {
                            throw e;
                        }
                        // Its holder's end, or that one letting go, comes by this thread's
                        // event loop: gone on with after either.
                        putOff.add(again);
                        setTimeout(again, SETTLE_MS);
                        return LATER;
                    }
                    for (const other of [...putOff])
                    {
                        other();
                    }
                }],
                ['closing its link', ()=>{
                    door.close();
                    if (link !== null)
                    {
                        opened.delete(link);
                        link.close();
                    }
                }],
                ['giving back its link\'s range', ()=>{
                    if (at < 0)
                    {
                        return;
                    }
                    // Closed from inside its own pump (this end made in one of its
                    // handlers): its range given once that pump has left it.
                    const pending = link?.whenReleased() ?? null;
                    if (pending !== null)
                    {
                        pending.then(()=>end(/** @type {string} */ (ended)))
                            .catch(e=>console.error(e));
                        return LATER;
                    }
                    giveAt(at);
                }],
            ], ()=>false);
            /** @param {string} why */
            const end = why=>{
                ended ??= why;
                if (listening)
                {
                    listening = false;
                    worker.off?.('exit', onExit);
                    worker.off?.('error', onEnd);
                    worker.removeEventListener?.('error', onEnd);
                }
                // Done: no end is left to resume.
                if (ending.run(`a worker's end (${ended})`, 'its next end (end(worker), the'
                    + ' memory\'s close)') && workers.get(worker) === end)
                {
                    workers.delete(worker);
                    doors.delete(worker);
                }
            };
            /** @type {import('./bell.js').Doorbell} */
            let bell;
            let seen = 0;
            try
            {
                theirs = identities.join();
                attached.add(theirs.id);
                bell = bellOf(theirs.place);
                seen = bell.seen();
                at = self.place(linkBytes(shape), { name: 'link' });
                const ends = createLinkMemory({ ...shape, memory, at });
                link = self.link(ends.a, handlers, calls);
                workers.set(worker, end);
                doors.set(worker, { door, asks: 0 });
                listening = true;
                if (node)
                {
                    worker.on?.('exit', onExit);
                    worker.on?.('error', onEnd);
                }
                else
                {
                    worker.addEventListener?.('error', onEnd);
                }
                worker.postMessage({ [ENVELOPE]: { memory, id: theirs.id, extra, link: ends.b,
                    door: theirDoor, life } }, [...transfer, theirDoor]);
            }
            catch (e){
                end(`attach failed: ${e}`);
                throw e;
            }
            const until = performance.now() + timeoutMs;
            const waiting = ()=>ended === null && bell.seen() === seen
                && performance.now() < until;
            while (waiting())
            {
                // In slices: an end the worker's events say is seen between them.
                await bell.waitAsync(seen, Math.min(until - performance.now(), 50));
            }
            if (ended === null && bell.seen() === seen)
            {
                end('timed out');
                throw new Error(`memory: the worker did not join in ${timeoutMs} ms: no`
                    + ' joined() in it took the message attach sent');
            }
            if (ended !== null)
            {
                throw new Error(`memory: the worker ended before it joined: ${ended}`);
            }
            return { id: theirs.id, link };
        },

        /**
         * Terminates a worker attached here and says it gone, as its end does: in a
         * browser, the one way to know a worker ended.
         *
         * Throws `ThreadRunsOn` where a browser's thread runs on after `withinMs`, as one in an
         * endless loop of wasm does in WebKit: what it has stays its own till its thread ends.
         *
         * @param {AttachedWorker} worker @param {{ withinMs?: number }} [options]
         */
        async end(worker, { withinMs = THREAD_ENDS_MS } = {}){
            const end = workers.get(worker);
            if (end === undefined)
            {
                throw new Error('memory: that worker is not attached here');
            }
            await worker.terminate();
            end('ended by end()');
            // Put off where another worker's end is to come first, and in a browser until its
            // thread has ended, 2 s after it was told to in Chromium.
            const until = performance.now() + (typeof worker.on === 'function' ? GONE_BOUND_MS
                : withinMs);
            while (workers.get(worker) === end && performance.now() < until)
            {
                await (typeof worker.on === 'function' ? turn() : moment());
            }
            workers.get(worker) === end && end('ended by end()');
            if (workers.get(worker) === end && typeof worker.on !== 'function')
            {
                throw new ThreadRunsOn(withinMs);
            }
        },

        /**
         * A worker attached here leaves the run and runs on, for another run to attach: asked
         * to close its part (`joined`'s `left` called first), and once it has, its link closed
         * and the link's range given back, as at its end. Answers null then; else what is still
         * open there, by name, or that it did not answer in `withinMs` - asleep in a wait, or
         * busy: it is attached still, and is asked again or ended (`end(worker)`).
         *
         * @param {AttachedWorker} worker @param {{ withinMs?: number }} [options]
         * @returns {Promise<string | null>}
         */
        async leave(worker, { withinMs = LEAVE_MS } = {}){
            const end = workers.get(worker);
            const asked = doors.get(worker);
            if (end === undefined || asked === undefined)
            {
                throw new Error('memory: that worker is not attached here');
            }
            const until = performance.now() + withinMs;
            if (asked.still !== null)
            {
                asked.still = undefined;
                asked.asks++;
                asked.door.onmessage = ({ data: { ask, still: said } })=>{
                    if (said === null || ask === asked.asks)
                    {
                        asked.still = said;
                    }
                };
                /** @type {any} */ (asked.door).unref?.();
                // Its own tries end before this wait does, so what is open is said by name.
                asked.door.postMessage({ ask: asked.asks, withinMs: withinMs / 2 });
            }
            // Its answer and an end its events say are both seen between the turns.
            while (asked.still === undefined && workers.get(worker) === end
                && performance.now() < until)
            {
                await turn();
            }
            const { still } = asked;
            if (workers.get(worker) !== end)
            {
                throw new Error('memory: the worker ended before it left');
            }
            if (still !== null)
            {
                return still ?? `no answer in ${withinMs} ms: its thread is asleep in a wait or`
                    + ' busy, or its own leaving has not ended';
            }
            end('left by leave()');
            while (workers.get(worker) === end && performance.now() < until)
            {
                await turn();
            }
            workers.get(worker) === end && end('left by leave()');
            return workers.get(worker) === end ? 'this side of its link, closing still' : null;
        },

        /**
         * This thread puts out cold frames of the run's spaces itself where a take of its own -
         * a place, a link's to a worker - finds no room, though it has no space of frames: the
         * threads that have may all sleep. Asked for once, by each thread that places memory
         * and may have no space; a space opened here is used before it.
         *
         * @param {import('./frames.js').PageFile | null} [pageFile]  this thread's way to the
         *     page file; none, only frames with nothing to write go
         */
        async givesRoom(pageFile = null){
            open();
            const { giveOver } = await import('./frames.js');
            open();
            const stop = giveOver(pages, pageFile);
            const one = { close: ()=>{
                stop();
                opened.delete(one);
            } };
            opened.add(one);
        },

        /**
         * The number of the space whose head lies at `at` (`openFrames({ at })`), -1 where none
         * stands there. Its place is given again once it ends, its number is not.
         *
         * @param {number} at
         */
        spaceOf(at){
            for (let place = 0; place < pages.spaces; place++)
            {
                const found = pages.spaceAt(place);
                if (found?.at === at)
                {
                    return found.space;
                }
            }
            return -1;
        },

        /**
         * Ends a space no thread of which is left: a process whose worker was terminated, or
         * failed, before it ended its own. Its frames' pages, its commit and its copies in the
         * page file are given back; the memory its host placed for it - the table, the head,
         * quiet - is the host's still. Said once every thread of it has ended for certain: one
         * that ran on would write into pages given to others. One thread's to say, the run's: of
         * two asked at once there, one ends it.
         *
         * @param {number} space  its number (`spaceOf`), asked while it stood
         * @param {{ threads?: number[], pageFile?: import('./frames.js').PageFile | null,
         *     withinMs?: number }} [options]  `threads`: the ids of its threads nobody said gone
         *     yet, workers of its worker's; `pageFile`: this thread's way to its copies
         * @returns {Promise<boolean>}  false where it had ended already. Throws where it did not
         *     end in `withinMs`: a thread not named holds it
         */
        async endSpace(space, options = {}){
            const { threads: theirs = [], pageFile = null,
                withinMs = 10 * GONE_BOUND_MS } = options;
            const place = space % pages.spaces;
            const { openFrames } = await import('./frames.js');
            // By its number and not its place, which is given again once it ends: asked with
            // nothing awaited between it and what goes by the place, at each turn anew.
            const stands = ()=>pages.spaceAt(place)?.space === space;
            if (!stands())
            {
                return false;
            }
            // Opened first: a thread said gone is mended in what is opened here.
            const frames = openFrames({ pages, space: place, pageFile });
            try
            {
                for (const id of theirs)
                {
                    identity.identities.gone(id, { ended: true });
                }
                const until = performance.now() + withinMs;
                for (let ticket = 0; !endOf(frames, stands, ticket);)
                {
                    // Off the account: what is left is that nobody looks at it from before.
                    ticket ||= stands() ? 0 : pages.looksTicket();
                    if (performance.now() > until)
                    {
                        throw new Error(`memory: space ${space} did not end in ${withinMs} ms:`
                            + ' a thread of it not said gone holds it');
                    }
                    await turn();
                }
            }
            catch (e){
                // Nothing here goes on with it: the space stands as it is, to be ended again.
                frames.close();
                throw e;
            }
            return true;
        },

        /**
         * One report of the whole memory: its sizes, the pages, the commit against the
         * limit, the identities, the places, the accounts, and the keeper where this
         * thread opened it.
         */
        figures(){
            const pagesNow = pages.figures();
            const watchedPages = pages.watched();
            const committed = /** @type {any} */ (pagesNow).committed;
            let runPages = 0;
            let runsHeld = 0;
            let reservedPages = 0;
            let spansHeld = 0;
            let smallPagesHeld = 0;
            for (let n = 0; n < runs.length; n += RUN_WORDS)
            {
                if (runs[n + 1] !== 0)
                {
                    runsHeld++;
                    spansHeld += runs[n + 2] === KIND_SPANS ? 1 : 0;
                    smallPagesHeld += runs[n + 2] >= KIND_SMALL ? 1 : 0;
                    if (pageOf(n) < roomFirst)
                    {
                        runPages += runs[n];
                        continue;
                    }
                    // A reservation is charged the pages it reached.
                    reservedPages += runs[n];
                    for (let page = pageOf(n); page < pageOf(n) + runs[n]; page++)
                    {
                        runPages += pages.charged(page) ? 1 : 0;
                    }
                }
            }
            /** @type {Record<string, unknown>} */
            const accountsNow = {};
            for (const name of Object.keys(directory.accounts))
            {
                accountsNow[name] = self.account(name).figures();
            }
            const keeper = /** @type {any} */ ([...opened].find(one=>'sweep' in one));
            return {
                hot: self.hot, limit: self.limit, address: self.address,
                entryBytes: self.entryBytes,
                head: directory.pages.first * PAGE_BYTES,
                pages: { count: pages.count, free: pages.free(), ...pagesNow,
                    ...watchedPages === null ? {} : { watched: watchedPages } },
                // Committed is the pages' account's to count (frames charge it).
                commit: { limit: self.limit,
                    committed: typeof committed === 'number' ? committed * PAGE_BYTES : null,
                    measured: typeof committed === 'number' },
                identities: identities.figures(),
                places: { small: { bytes: small.bytes, used: smalls.figures().usedBytes,
                    largest: smalls.figures().largestBytes,
                    pages: smallPagesHeld }, runs: runsHeld, spans: spansHeld,
                runBytes: runPages * PAGE_BYTES,
                reserve: self.reserve, reservedBytes: reservedPages * PAGE_BYTES,
                foreignPages: Atomics.load(head, H_FOREIGN_PAGES) },
                accounts: accountsNow,
                workers: workers.size,
                keeper: keeper === undefined ? null : keeper.figures(),
            };
        },

        /**
         * Closes what this thread opened through the object, gives back every range it
         * placed (those primitives opened by hand live in too), ends its pages' opening
         * and parts its identity, in that order: its workers ended, what it opened
         * closed, its ranges given back, its pages' opening ended, its identity parted.
         * A step that throws stops the close there and throws, naming it: the object is
         * closed to every other call, and the next `close()` resumes at that step - so
         * the thread parts only once every range it holds is given back. The thread's
         * own `Fenced` ends its step alone: a fenced thread changes nothing more, its
         * gone gives its ranges and pages back. A primitive opened by hand with this
         * thread's identity is its opener's to close first: one left open loses its
         * repair as the identity parts, and the close that parts answers how many such
         * repairs it dropped (0 where none, and 0 for a close done before).
         *
         * @returns {number}
         */
        close(){
            closed = true;
            dropped = 0;
            closing.run('a close', 'the next close');
            return dropped;
        },
    };
    joinings.set(self, { rung: ()=>bellOf(identity.place).ring(), leave: ()=>{
        leaving = true;
        try
        {
            self.close();
        }
        finally
        {
            leaving = false;
        }
    } });
    return self;
}

/**
 * What `give` throws where the run it gives had pages a host gave by hand through
 * the pages (`pages.give`): the run's record is cleared, its own pages given back,
 * and those not left as they are - another thread's now, perhaps. Counted
 * (`figures().places.foreignPages`).
 */
export class RunBroken extends Error {
    /** @param {number} at */
    constructor(at){
        super(`memory: the run at ${at} had pages given by another hand (the pages' give):`
            + ' given back but those');
        this.name = 'RunBroken';
    }
}

/**
 * What `end(worker)` throws of a browser's thread that has not stopped in the time given: it may
 * write yet, so what it has is kept, and nothing a host lent it may be another's. Any other throw
 * of `end` is of a thread that has.
 */
export class ThreadRunsOn extends Error {
    /** @param {number} withinMs */
    constructor(withinMs){
        super(`memory: the worker's thread runs on ${withinMs} ms after it was ended: what it has`
            + ' is given back once it stops');
        this.name = 'ThreadRunsOn';
    }
}

/**
 * Of a thread that took up a place `attach` took: `rung` says that it joined, by its bell;
 * `leave` closes all of it, or throws naming what is open still.
 *
 * @type {WeakMap<object, { rung: () => void, leave: () => void }>}
 */
const joinings = new WeakMap();

/**
 * Answers the asks to leave (`leave`) that come by `door`, the port `attach` sent: the host's
 * own `left` first, then this thread's part closed, tried again on later turns while there is
 * time - a link closes only once its pump has left it.
 *
 * @param {MessagePort} door @param {MemoryHandle} here
 * @param {(() => unknown) | undefined} left
 */
const answerLeave = (door, here, left)=>{
    door.onmessage = async({ data: { ask, withinMs } })=>{
        const until = performance.now() + withinMs;
        try
        {
            await left?.();
        }
        catch (e){
            door.postMessage({ ask, still: `its own leaving failed: ${messageOf(e)}` });
            return;
        }
        for (;;)
        {
            try
            {
                /** @type {{ leave: () => void }} */ (joinings.get(here)).leave();
                door.onmessage = null;
                door.postMessage({ ask, still: null });
                door.close();
                return;
            }
            catch (e){
                if (performance.now() >= until)
                {
                    door.postMessage({ ask, still: messageOf(e) });
                    return;
                }
            }
            await turn();
        }
    };
    // Node's alone: a port listened to holds no thread that is else done.
    /** @type {any} */ (door).unref?.();
};

/**
 * This worker's part of the run, as `attach` hands it: the memory opened with the
 * place taken for it, its side of the link to the thread that attached it
 * (`parent`, answering with `handlers` and `calls`), and the host's `extra`; its
 * `link` the method every thread's object has. Listens for the one message
 * `attach` posts and for nothing else: every other message goes to the host's own
 * listeners as though this were not there, and the attach message reaches none
 * added after this call - so a worker calls it before it adds its own. Throws where no attach came
 * in `timeoutMs`; `Infinity` waits for as long as it takes.
 *
 * A worker is of one run after another, or of two for a time: it calls `joined()` again for the
 * next, at any time after the one before joined, and leaves one as its `leave(worker)` asks.
 *
 * @param {{ handlers?: import('./link.js').Handlers,
 *     calls?: Omit<NonNullable<Parameters<typeof openLink>[2]>, 'identity'>,
 *     timeoutMs?: number, left?: () => unknown }} [options]  `left`: called as the run asks this
 *     worker to leave, and waited for: the host ends its waits there, gives back what it was
 *     lent and closes what it opened by hand
 * @returns {Promise<MemoryHandle
 *     & { extra: any, parent: import('./link.js').Link }>}
 */
export function joined({ handlers, calls, timeoutMs = JOIN_MS, left } = {}){
    const port = workerPort();
    return new Promise((resolve, reject)=>{
        /** @param {any} event */
        const take = async event=>{
            const envelope = event.data?.[ENVELOPE];
            if (envelope === undefined)
            {
                return;
            }
            event.stopImmediatePropagation();
            port.removeEventListener('message', take);
            clearTimeout(timer);
            // Before a byte of the run is written here: who ends this worker knows by it when
            // the last one was.
            if (envelope.life && !await holdLife(envelope.life))
            {
                reject(new Error('memory: this worker was ended as it joined'));
                return;
            }
            /** @type {MemoryHandle | null} */
            let here = null;
            try
            {
                here = openMemory(envelope.memory, { id: envelope.id });
                const parent = here.link(envelope.link, handlers, calls);
                answerLeave(envelope.door, here, left);
                joinings.get(here)?.rung();
                resolve(Object.assign(here, { extra: envelope.extra, parent }));
            }
            catch (e){
                // What it opened is given back: its place, its pages, its link. A close
                // that stops (a lock held) is said with the failure: thrown here, it
                // would reach no caller, and the join would never settle.
                try
                {
                    here?.close();
                }
                catch (_e){
                    reject(new AggregateError([e, _e], `memory: joined() failed (${messageOf(e)}),`
                        + ` and ${messageOf(_e)}`, { cause: _e }));
                }
                reject(e);
            }
        };
        const timer = timeoutMs === Infinity ? undefined : setTimeout(()=>{
            port.removeEventListener('message', take);
            reject(new Error(`memory: joined() waited ${timeoutMs} ms for the message the run's`
                + ' attach(worker) posts, and none came: was this worker attached?'));
        }, timeoutMs);
        port.addEventListener('message', take);
    });
}

/** The port a worker's messages come in on: Node's `parentPort`, a browser worker's scope. */
function workerPort(){
    const scope = /** @type {any} */ (globalThis);
    const port = typeof scope.process?.getBuiltinModule === 'function'
        ? scope.process.getBuiltinModule('node:worker_threads').parentPort
        : typeof scope.WorkerGlobalScope === 'function' ? scope : null;
    if (port === null)
    {
        throw new Error('memory: joined() runs in a worker, and this is no worker\'s thread');
    }
    return port;
}

/**
 * A worker as `attach` takes it: a browser's `Worker` or Node's.
 *
 * @typedef {{ postMessage: (message: any, transfer?: any) => void,
 *     terminate: () => unknown,
 *     on?: Function, off?: Function, addEventListener?: Function,
 *     removeEventListener?: Function }} AttachedWorker
 */

/** @typedef {ReturnType<typeof handleOf>} MemoryHandle */
/** @typedef {import('./identity.js').Identity} Identity */
/** @typedef {import('./bell.js').WaitEnd} WaitEnd */
