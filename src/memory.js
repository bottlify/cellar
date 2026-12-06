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
 *     word 2  address bits (32)   word 6  the keeper's root, 0 for none yet
 *     word 3  directory bytes     word 7  the places' lock: its holder's id
 *     word 8  the frame table's entry bytes over this memory, 4 or 8
 *     word 9  pages of runs a host gave by hand, found as the run was given back
 *     word 10 the keeper's opener's id: its keeper and pages are that thread's
 *     byte 64 the directory: where each part of the head lies, as JSON text
 *
 * The parts, each on a line of its own after the head's first page: the
 * threads' identities, the pages' account with its spaces, the accounts' words,
 * the small ranges' lists and the runs of pages placed. The pages after the head
 * are the account's; a keeper's arena takes them, frames map them, and `place`
 * gives ranges of them.
 *
 * `place(bytes)` gives a range for a primitive: a small one from a segment of the
 * account's pages its buddy lists (`buddy.js`) divide - the one allocator Cellar
 * has for blocks of a power of two, its lists kept in the head so any thread
 * gives a range back - and a large one as a run of whole pages, recorded with its
 * holder. Each range is its placing thread's: `give(at)` returns it, `close()`
 * returns every one the thread placed, and a thread said gone has its returned by
 * the repair every opening of the memory gives its identities.
 */

import { alignUp } from './bytes.js';
import { Fenced, identitiesBytes, lockOwned, openIdentities } from './identity.js';
import { PAGE_BYTES, openPages, pageArena, pagesAccountBytes } from './pages.js';
import { entryBytesFor } from './frame-table.js';
import { adoptMemory, newMemory } from './memory64.js';
import { accountBytes, createAccountMemory, openAccount } from './account.js';
import { buddyBytes, createBuddy, grainsOf } from './buddy.js';
import { openKeeper } from './keeper.js';
import { createReader } from './reader.js';
import { readText, writeText } from './text.js';
import { doorbellBytes, openDoorbell, whole } from './bell.js';
import { createLinkMemory, linkBytes, openLink } from './link.js';

const MAGIC = 0x4d4c4543;
const LAYOUT = 1;
const H_MAGIC = 0;
const H_LAYOUT = 1;
const H_ADDRESS = 2;
const H_DIRECTORY = 3;
const H_HOT = 4;
const H_LIMIT = 5;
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
const DIRECTORY_AT = 64;
/** The head's first page holds its words and the directory; the parts follow. */
const PARTS_AT = 4096;
/** The most `hot` may be (a 64-bit memory past 4 GiB: `newMemory`). */
const HOT_MOST = 16 * 2 ** 30;
/** The runs of whole pages placed at once, at most: a word each for page, length, holder. */
const RUNS = 256;

/**
 * What `createMemory` is asked for.
 *
 * @typedef {Object} MemoryOptions
 * @property {{ hot: number, limit?: number }} memory  hot: the RAM, the shared memory's
 *     bytes, up to 16 GiB; limit: the commit limit, hot and the page file's room on the disk,
 *     `hot` to `3 * hot` and no more than the disk has (`hot` by default)
 * @property {number} [threads]  the identities, a thread each (64)
 * @property {number} [spaces]  the spaces of frames the pages' account has words for (64)
 * @property {{ slots?: number }} [readers]  each thread's long holds of the keeper's
 *     bodies at most (64)
 * @property {Record<string, { limit: number, kinds: Record<string, number> }>} [accounts]
 *     accounts by name, their words in the head (`createAccountMemory`)
 * @property {number} [small]  the bytes of the segment small ranges are placed in (1 MiB):
 *     a power of two; a range of a quarter of it or less is placed there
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
    const hot = Math.ceil((options.memory?.hot ?? NaN) / PAGE_BYTES) * PAGE_BYTES;
    const limit = Math.ceil((options.memory?.limit ?? hot) / PAGE_BYTES) * PAGE_BYTES;
    if (!(hot > 0))
    {
        throw new RangeError(`memory: hot RAM of ${options.memory?.hot} bytes`);
    }
    if (hot > HOT_MOST)
    {
        throw new RangeError(`memory: hot RAM of ${gib(hot)}, past the most, 16 GiB`);
    }
    if (!(limit >= hot && limit <= 3 * hot))
    {
        throw new RangeError(`memory: a limit of ${gib(limit)} for ${gib(hot)} hot: the rule`
            + ` is hot <= limit <= 3 * hot (${gib(hot)} to ${gib(3 * hot)})`);
    }
    const room = await diskRoomOf(options.diskRoom);
    if (limit - hot > room)
    {
        throw new RangeError(`memory: a limit of ${gib(limit)} wants ${gib(limit - hot)} on the`
            + ` disk, which has room for ${gib(room)}`);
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
    const hotPages = hot / PAGE_BYTES;
    // The head's parts, each on a line, the pages' account sized for every page.
    let at = PARTS_AT;
    /** @param {number} bytes */
    const part = bytes=>{
        const here = at;
        at = alignUp(at + bytes, 64);
        return here;
    };
    const identitiesAt = part(identitiesBytes(threads));
    const pagesAt = part(pagesAccountBytes(hotPages, spaces));
    /** @type {Record<string, { at: number, kinds: string[] }>} */
    const accounts = {};
    for (const name of Object.keys(options.accounts ?? {}))
    {
        accounts[name] = { at: part(accountBytes()), kinds: [] };
    }
    const smallAt = part(buddyBytes(small));
    const runsAt = part(RUNS * 3 * 4);
    const bellsAt = part(threads * doorbellBytes());
    const headPages = Math.ceil(at / PAGE_BYTES);
    if (headPages + small / PAGE_BYTES >= hotPages)
    {
        throw new RangeError(`memory: hot RAM of ${hot} bytes leaves no pages past its head`
            + ` (${headPages} pages) and its small ranges (${small} bytes)`);
    }
    // The one place the memory's kind is chosen, by its size: a 64-bit memory past 4 GiB.
    const { memory, kind } = newMemory({ bytes: headPages * PAGE_BYTES, most: hot });
    for (const [name, shape] of Object.entries(options.accounts ?? {}))
    {
        accounts[name].kinds = createAccountMemory({ ...shape, memory,
            at: accounts[name].at }).kinds;
    }
    const directory = { identities: { at: identitiesAt, count: threads },
        pages: { at: pagesAt, first: headPages, count: hotPages - headPages, spaces },
        readers: { slots }, accounts, small: { at: smallAt, bytes: small, page: -1 },
        runs: { at: runsAt, count: RUNS }, bells: { at: bellsAt } };
    const head = new Int32Array(memory.buffer, 0, PARTS_AT / 4);
    // The small ranges' segment: pages of the account, taken by this thread
    // before any other may take one.
    const identities = openIdentities({ memory, at: identitiesAt, count: threads });
    const identity = identities.join();
    const pages = openPages({ memory, at: pagesAt, first: headPages, count: hotPages
        - headPages, identity, spaces });
    const run = pages.takeRun(small / PAGE_BYTES);
    if (run === null)
    {
        // The account has the pages: the engine did not grow the memory to them.
        throw new RangeError(`memory: hot RAM of ${gib(hot)} asked, and this engine grew the`
            + ` memory to ${gib(memory.buffer.byteLength)} only: no pages for its small ranges`);
    }
    pages.placed(run.page, small / PAGE_BYTES);
    // The commit limit the frames charge against, in pages.
    pages.setLimit(limit / PAGE_BYTES);
    directory.small.page = run.page;
    const text = JSON.stringify(directory);
    const written = writeText(new Uint8Array(memory.buffer), DIRECTORY_AT, text, PARTS_AT,
        true);
    if (written < 0)
    {
        throw new RangeError('memory: its directory does not fit its head');
    }
    createBuddy(small, { buffer: memory.buffer, at: smallAt, fresh: true });
    head[H_ADDRESS] = kind === 'i64' ? 64 : 32;
    head[H_ENTRY_BYTES] = entryBytesFor({ address: kind, pagesEnd: hot });
    head[H_DIRECTORY] = written;
    head[H_HOT] = hotPages;
    head[H_LIMIT] = limit / PAGE_BYTES;
    head[H_LAYOUT] = LAYOUT;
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
    const buffer = /** @type {any} */ (memory instanceof WebAssembly.Memory ? memory.buffer
        : null);
    if (buffer === null || !(typeof SharedArrayBuffer === 'function'
        && buffer instanceof SharedArrayBuffer) || buffer.byteLength < PARTS_AT)
    {
        throw new TypeError('memory: not a shared WebAssembly.Memory Cellar made');
    }
    const head = new Int32Array(memory.buffer, 0, PARTS_AT / 4);
    const magic = Atomics.load(head, H_MAGIC);
    if (magic !== MAGIC)
    {
        throw new Error(`memory: its head's magic is ${magic >>> 0}, not Cellar's (${MAGIC}):`
            + ' not a memory createMemory made');
    }
    if (head[H_LAYOUT] !== LAYOUT || (head[H_ADDRESS] !== 32 && head[H_ADDRESS] !== 64))
    {
        throw new Error(`memory: its head is of layout ${head[H_LAYOUT]}, ${head[H_ADDRESS]}-bit,`
            + ` and this Cellar reads layout ${LAYOUT}, 32- or 64-bit: every thread of a run`
            + ' uses one version');
    }
    // Its kind as its maker wrote it, so it grows here as it does there.
    adoptMemory(memory, head[H_ADDRESS] === 64 ? 'i64' : 'i32');
    const directory = JSON.parse(readText(new Uint8Array(memory.buffer), DIRECTORY_AT,
        head[H_DIRECTORY]));
    const identities = openIdentities({ memory, at: directory.identities.at,
        count: directory.identities.count });
    const identity = id === undefined ? identities.join() : identities.adopt(id);
    /** @type {import('./pages.js').Pages | null} */
    let pages = null;
    try
    {
        pages = openPages({ memory, at: directory.pages.at, first: directory.pages.first,
            count: directory.pages.count, identity, spaces: directory.pages.spaces });
        return handleOf(memory, directory, identities, identity, pages);
    }
    catch (e){
        // Its place and its pages' opening given back: a thread that failed to
        // open holds nothing of the run's.
        pages?.close();
        identity.part();
        throw e;
    }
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
    const head = new Int32Array(memory.buffer, 0, PARTS_AT / 4);
    const small = directory.small;
    const buddy = createBuddy(small.bytes, { buffer: memory.buffer, at: small.at, fresh: false });
    const smallBase = small.page * PAGE_BYTES;
    const runs = new Int32Array(memory.buffer, directory.runs.at, directory.runs.count * 3);
    const arena = pageArena(memory, pages);
    /** A thread's bell its joining rings (`attach`, `joined`). @param {number} place */
    const bellOf = place=>openDoorbell({ buffer: /** @type {any} */ (memory.buffer),
        index: (directory.bells.at + (place - 1) * doorbellBytes()) / 4 });
    /** What this thread opened through the object, closed at its close. @type {{ close: () => unknown }[]} */
    const opened = [];
    let closed = false;

    /**
     * The places' lists, one thread at a time: a holder fenced or gone is broken
     * and its ranges given back on the way (`reclaim`), a live one past the bound
     * is `LockHeld` (`lockOwned`).
     */
    const lock = ()=>{
        lockOwned(head, H_LOCK, identity, reclaim, 'memory places');
    };
    const unlock = ()=>{
        Atomics.store(head, H_LOCK, 0);
    };

    /**
     * Gives back the range at `at`, whoever placed it; false where none is placed there.
     * Under the lock.
     *
     * @param {number} at
     */
    const giveLocked = at=>{
        if (at >= smallBase && at < smallBase + small.bytes)
        {
            const offset = at - smallBase;
            if (!buddy.holds(offset))
            {
                return false;
            }
            buddy.give(offset, buddy.lengthOf(offset));
            return true;
        }
        const page = at / PAGE_BYTES;
        for (let n = 0; n < runs.length; n += 3)
        {
            if (runs[n + 2] !== 0 && runs[n] === page)
            {
                if (giveRun(n, identity.id) > 0)
                {
                    throw new RunBroken(at);
                }
                return true;
            }
        }
        return false;
    };
    /**
     * The mark the pages of record `n`'s run are placed with: whose they are, not
     * another primitive's placed page (`pages.placed`'s -1).
     *
     * @param {number} n
     */
    const markOf = n=>-(2 + n / 3);
    /**
     * The mark of the keeper's arena's pages, past every run's: the marks are
     * allotted here alone, so a run and the arena never share one.
     */
    const KEEPER_MARK = markOf(runs.length);
    /** The keeper's pages as any live thread finds them: by their mark (`end`). */
    const keeperPages = pageArena(memory, pages, KEEPER_MARK);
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
        for (let k = runs[n + 1] - 1; k >= 0; k--)
        {
            const page = runs[n] + k;
            const ours = pages.takerOf(page) === by || pages.retake(page, markOf(n));
            runs[n + 1] = k;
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
        runs[n + 2] = 0;
        return foreign;
    };

    /**
     * Every range thread `id` placed, given back; the places' lock, where the thread
     * held it, broken: its lists may be cut mid-change only by a thread that died
     * inside the microseconds of a place or a give.
     *
     * @param {number} id
     */
    const reclaim = id=>{
        Atomics.compareExchange(head, H_LOCK, id, 0);
        // A keeper it was opening or had open, and did not close: its pages given
        // back, then its root freed - in that order, so that no keeper opened
        // after takes pages its end would give.
        const root = Atomics.load(head, H_KEEPER_ROOT);
        if (root === -id || root > 0 && Atomics.load(head, H_KEEPER_OPENER) === id)
        {
            keeperPages.end();
            Atomics.compareExchange(head, H_KEEPER_ROOT, root, 0);
        }
        lock();
        try
        {
            /** @type {number[]} */
            const bodies = [];
            buddy.bodies((offset, owner)=>{
                if (owner === id)
                {
                    bodies.push(offset);
                }
            });
            for (const offset of bodies)
            {
                buddy.give(offset, buddy.lengthOf(offset));
            }
            for (let n = 0; n < runs.length; n += 3)
            {
                if (runs[n + 2] === id)
                {
                    giveRun(n, id);
                }
                // Another's run it was giving back, its last page taken again by
                // it and still recorded: the give goes on from there.
                else if (runs[n + 2] !== 0 && runs[n + 1] > 0
                    && pages.takerOf(runs[n] + runs[n + 1] - 1) === id)
                {
                    giveRun(n, id);
                }
                else if (runs[n + 2] !== 0 && runs[n + 1] === 0)
                {
                    runs[n + 2] = 0;
                }
            }
        }
        finally
        {
            unlock();
        }
    };
    // Before the account's repair: the runs this id recorded are given back here,
    // placed or still taken by it, so `pages.gone` finds none of them after.
    const unrepair = identities.onGone(identity.id, reclaim, true);
    /** The workers attached here, each with what ends it. @type {Map<object, (why: string) => void>} */
    const workers = new Map();

    const self = {
        /** The shared memory, to hand to other threads and to wasm that imports it. */
        memory,
        /** This thread's identity: what every primitive opened here is opened with. */
        identity,
        /** The threads' identities: `identities.gone(id)` says a thread gone. */
        identities,
        /** The pages' account. */
        pages,
        /** An arena of the pages, for a host's own ranges of whole pages. */
        arena,
        /** The RAM and the commit limit, in bytes. */
        hot: head[H_HOT] * PAGE_BYTES,
        limit: head[H_LIMIT] * PAGE_BYTES,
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
         * a quarter of it or less, else a run of whole pages. Throws where there is
         * no room.
         *
         * @param {number} bytes @returns {number}
         */
        place(bytes){
            identity.check();
            if (!(Number.isInteger(bytes) && bytes > 0))
            {
                throw new RangeError(`memory: a place of ${bytes} bytes`);
            }
            if (bytes <= small.bytes / 4)
            {
                lock();
                try
                {
                    const offset = buddy.place(grainsOf(bytes), small.bytes, identity.id);
                    if (offset >= 0)
                    {
                        return smallBase + offset;
                    }
                }
                finally
                {
                    unlock();
                }
            }
            const length = Math.ceil(bytes / PAGE_BYTES);
            const run = pages.takeRun(length);
            if (run === null)
            {
                throw new RangeError(`memory: no room for ${bytes} bytes: ${pages.free()} pages`
                    + ' free, none in a run that long');
            }
            // Recorded with its owner (the owner word last) before its pages are
            // placed: at every instant either the pages' words (taken by this id:
            // `pages.gone`) or the record (`reclaim`) say whose the run is.
            let slot = -1;
            try
            {
                lock();
                try
                {
                    for (let n = 0; n < runs.length && slot < 0; n += 3)
                    {
                        if (runs[n + 2] === 0)
                        {
                            slot = n;
                            runs[n] = run.page;
                            runs[n + 1] = length;
                            runs[n + 2] = identity.id;
                        }
                    }
                }
                finally
                {
                    unlock();
                }
            }
            finally
            {
                // No slot, or the lock refused: the run is given back.
                if (slot < 0)
                {
                    for (let k = 0; k < length; k++)
                    {
                        pages.give(run.page + k);
                    }
                }
            }
            if (slot < 0)
            {
                throw new RangeError(`memory: ${directory.runs.count} runs of pages placed`
                    + ' already, the most');
            }
            pages.placed(run.page, length, markOf(slot));
            return run.page * PAGE_BYTES;
        },

        /**
         * Gives back the range `place` answered `at`, whichever thread placed it:
         * its primitive closed. Throws where none is placed there.
         *
         * @param {number} at
         */
        give(at){
            // Any live thread gives any range; a fenced one, whose ranges a gone may
            // have reclaimed and another placed again, gives none.
            identity.check();
            lock();
            let given;
            try
            {
                given = giveLocked(at);
            }
            finally
            {
                unlock();
            }
            if (!given)
            {
                throw new RangeError(`memory: no range placed at ${at}`);
            }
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
            return openAccount({ buffer: memory.buffer, at: where.at, kinds: where.kinds },
                options);
        },

        /**
         * The run's keeper, over the memory's arena, its readers' entries for every
         * thread: one a memory, its root written in the head for the readers.
         *
         * @param {Omit<import('./keeper.js').KeeperOptions, 'memory' | 'readers'>} [options]
         */
        async openKeeper(options = {}){
            identity.check();
            // Claimed before the await, so that of two threads opening one only does:
            // the opener's id negated, freed by its gone where it dies meanwhile.
            if (Atomics.compareExchange(head, H_KEEPER_ROOT, 0, -identity.id) !== 0)
            {
                throw new Error('memory: its keeper is open already, or being opened');
            }
            // Its opener, before its root is published: whose the keeper is to a gone.
            Atomics.store(head, H_KEEPER_OPENER, identity.id);
            /** @type {Awaited<ReturnType<typeof openKeeper>> | null} */
            let keeper = null;
            // Its own arena: what it took is given back whole at its close, as the
            // root that led to it is cleared and nothing reaches it any more.
            const own = pageArena(memory, pages, KEEPER_MARK);
            try
            {
                keeper = await openKeeper({ budget: self.hot, diskBytes: self.limit - self.hot,
                    ...options, memory: own, readers: { places: directory.identities.count,
                        slots: directory.readers.slots } });
                if (closed)
                {
                    throw new Error('memory: closed while its keeper was being opened');
                }
                // Published only while the claim is still this thread's: said gone
                // meanwhile, its claim was freed and it publishes nothing.
                identity.check();
                if (Atomics.compareExchange(head, H_KEEPER_ROOT, -identity.id,
                    keeper.shared.root) !== -identity.id)
                {
                    throw new Error('memory: its keeper\'s opening was taken back: this'
                        + ' thread was said gone while it opened');
                }
            }
            catch (e){
                keeper?.close();
                // Given back only while the claim is this thread's: one taken back by
                // its gone was given back there.
                if (!identity.fenced() && Atomics.load(head, H_KEEPER_ROOT) === -identity.id)
                {
                    own.end();
                    Atomics.compareExchange(head, H_KEEPER_ROOT, -identity.id, 0);
                }
                throw e;
            }
            // Its close, the host's or the object's, ends it once: the disk closed,
            // every page of its arena given back while its root still keeps any other
            // keeper from opening (so no other page carries the mark), then the root
            // cleared. A fenced thread changes neither: its gone does both.
            const opening = keeper;
            const closeKeeper = opening.close;
            const root = opening.shared.root;
            let shut = false;
            /** @type {ReturnType<typeof closeKeeper>} */
            let said;
            opening.close = ()=>{
                if (shut)
                {
                    return said;
                }
                shut = true;
                said = closeKeeper();
                const at = opened.indexOf(opening);
                if (at >= 0)
                {
                    opened.splice(at, 1);
                }
                if (!identity.fenced() && Atomics.load(head, H_KEEPER_ROOT) === root)
                {
                    try
                    {
                        own.end();
                        Atomics.compareExchange(head, H_KEEPER_ROOT, root, 0);
                    }
                    catch (e){
                        // Fenced inside its end: what is left is its gone's.
                        if (!(e instanceof Fenced))
                        {
                            throw e;
                        }
                    }
                }
                return said;
            };
            opened.push(opening);
            return opening;
        },

        /**
         * A reader of the memory's keeper on this thread, with this thread's identity.
         *
         * @param {import('./reader.js').KeeperCalls} keeper
         */
        reader(keeper){
            const root = Atomics.load(head, H_KEEPER_ROOT);
            if (root <= 0)
            {
                throw new Error(`memory: no keeper is open on it yet (openKeeper)${root === 0 ? ''
                    : ': one is being opened'}`);
            }
            const reader = createReader({ shared: { memory, root }, keeper, identity });
            opened.push(reader);
            return reader;
        },

        /**
         * A side of a link opened with this thread's identity, closed at `close()`.
         *
         * @param {import('./link.js').LinkEnd} end @param {import('./link.js').Handlers} [handlers]
         * @param {Omit<NonNullable<Parameters<typeof openLink>[2]>, 'identity'>} [options]
         */
        link(end, handlers, options){
            const link = openLink(end, handlers, { ...options, identity });
            opened.push(link);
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
         * @param {{ extra?: unknown, link?: import('./link.js').LinkOptions,
         *     handlers?: import('./link.js').Handlers,
         *     calls?: Omit<NonNullable<Parameters<typeof openLink>[2]>, 'identity'>,
         *     timeoutMs?: number }} [options]  link: the link's shape; handlers and calls:
         *     what this side answers with, as `openLink` takes them
         * @returns {Promise<{ id: number, link: import('./link.js').Link }>}
         */
        async attach(worker, { extra, link: shape = {}, handlers, calls,
            timeoutMs = JOIN_MS } = {})
        {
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
            let listening = false;
            /** @type {string | null} */
            let ended = null;
            const node = typeof worker.on === 'function';
            /** @param {any} why */
            const onEnd = why=>{
                // A browser's worker may run on after an error: fenced now, it is of
                // no use, and is stopped.
                if (!node)
                {
                    worker.terminate();
                }
                end(why instanceof Error ? why.message : why?.message ?? `exit code ${why}`);
            };
            /** @param {string} why */
            const end = why=>{
                if (ended !== null)
                {
                    return;
                }
                ended = why;
                if (workers.get(worker) === end)
                {
                    workers.delete(worker);
                }
                if (listening)
                {
                    worker.off?.('exit', onEnd);
                    worker.off?.('error', onEnd);
                    worker.removeEventListener?.('error', onEnd);
                }
                // Fenced first, then what it held: the link closed, its range back.
                if (theirs !== null)
                {
                    identities.gone(theirs.id);
                }
                if (link !== null)
                {
                    opened.splice(opened.indexOf(link), 1);
                    link.close();
                }
                if (at >= 0)
                {
                    self.give(at);
                }
            };
            /** @type {import('./bell.js').Doorbell} */
            let bell;
            let seen = 0;
            try
            {
                theirs = identities.join();
                bell = bellOf(theirs.place);
                seen = bell.seen();
                at = self.place(linkBytes(shape));
                const ends = createLinkMemory({ ...shape, memory, at });
                link = self.link(ends.a, handlers, calls);
                workers.set(worker, end);
                listening = true;
                if (node)
                {
                    worker.on?.('exit', onEnd);
                    worker.on?.('error', onEnd);
                }
                else
                {
                    worker.addEventListener?.('error', onEnd);
                }
                worker.postMessage({ [ENVELOPE]: { memory, id: theirs.id, extra, link: ends.b } });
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
         * @param {AttachedWorker} worker
         */
        async end(worker){
            const end = workers.get(worker);
            if (end === undefined)
            {
                throw new Error('memory: that worker is not attached here');
            }
            await worker.terminate();
            end('ended by end()');
        },

        /**
         * One report of the whole memory: its sizes, the pages, the commit against the
         * limit, the identities, the places, the accounts, and the keeper where this
         * thread opened it.
         */
        figures(){
            const pagesNow = pages.figures();
            const committed = /** @type {any} */ (pagesNow).committed;
            let runPages = 0;
            let runsHeld = 0;
            for (let n = 0; n < runs.length; n += 3)
            {
                if (runs[n + 2] !== 0)
                {
                    runsHeld++;
                    runPages += runs[n + 1];
                }
            }
            /** @type {Record<string, unknown>} */
            const accountsNow = {};
            for (const name of Object.keys(directory.accounts))
            {
                accountsNow[name] = self.account(name).figures();
            }
            const keeper = /** @type {any} */ (opened.find(one=>'sweep' in one));
            return {
                hot: self.hot, limit: self.limit, address: self.address,
                entryBytes: self.entryBytes,
                head: directory.pages.first * PAGE_BYTES,
                pages: { count: directory.pages.count, free: pages.free(), ...pagesNow },
                // Committed is the pages' account's to count (frames charge it).
                commit: { limit: self.limit,
                    committed: typeof committed === 'number' ? committed * PAGE_BYTES : null,
                    measured: typeof committed === 'number' },
                identities: identities.figures(),
                places: { small: { bytes: small.bytes, used: buddy.used(),
                    largest: buddy.largest() }, runs: runsHeld, runBytes: runPages * PAGE_BYTES,
                foreignPages: Atomics.load(head, H_FOREIGN_PAGES) },
                accounts: accountsNow,
                workers: workers.size,
                keeper: keeper === undefined ? null : keeper.figures(),
            };
        },

        /**
         * Closes what this thread opened through the object, gives back every range it
         * placed (those primitives opened by hand live in too), ends its pages' opening
         * and parts its identity: every step, whatever another throws. A step's failure
         * other than the thread's own `Fenced` is thrown after the last, all of them in
         * one AggregateError. A primitive opened by hand with this thread's identity is
         * its opener's to close first: one left open loses its repair as the identity
         * parts, and the close answers how many such repairs it dropped (0 where none).
         *
         * @returns {number}
         */
        close(){
            if (closed)
            {
                return 0;
            }
            closed = true;
            // Every step runs whatever another throws, so a close is never half done:
            // the thread's own Fenced ends its step alone (a fenced thread changes
            // nothing more; its gone gave its ranges and pages back), and every other
            // failure is kept and thrown, all of them, once the identity has parted.
            /** @type {unknown[]} */
            const failed = [];
            /** @param {() => unknown} step */
            const run = step=>{
                try
                {
                    step();
                }
                catch (e){
                    if (!(e instanceof Fenced && identity.fenced()))
                    {
                        failed.push(e);
                    }
                }
            };
            // Its workers ended first, each by its own end: said gone, its link
            // closed, its range given back while this thread still may - an attach
            // still waiting then fails as ended, and gives nothing back twice.
            for (const end of [...workers.values()])
            {
                run(()=>end('the memory was closed'));
            }
            for (const one of opened.splice(0))
            {
                // The keeper this thread opened, closed, and its root cleared in the
                // same step: letting go, which a fenced thread may do - a root left
                // would lead every opening after to a keeper closed.
                run(()=>{
                    one.close();
                });
            }
            run(unrepair);
            run(()=>{
                identity.check();
                reclaim(identity.id);
            });
            run(()=>pages.close());
            let dropped = 0;
            run(()=>{
                dropped = identity.part();
            });
            if (failed.length > 0)
            {
                // The count a close answers kept on what it throws.
                throw Object.assign(new AggregateError(failed, `memory: closed,`
                    + ` ${failed.length} of its steps failed: ${failed.map(e=>(e instanceof Error
                        ? `${e.name}: ${e.message}` : String(e))).join('; ')}`), { dropped });
            }
            return dropped;
        },
    };
    joinings.set(self, ()=>bellOf(identity.place).ring());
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

/** What says a thread that took up a place `attach` took joined: its bell rung. */
const joinings = new WeakMap();

/**
 * This worker's part of the run, as `attach` hands it: the memory opened with the
 * place taken for it, its side of the link (answering with `handlers` and
 * `calls`), and the host's `extra`. Listens for the one message `attach` posts
 * and for nothing else: every other message goes to the host's own listeners as
 * though this were not there, and the attach message reaches none added after this
 * call - so a worker calls it before it adds its own. Throws where no attach came
 * in `timeoutMs`.
 *
 * @param {{ handlers?: import('./link.js').Handlers,
 *     calls?: Omit<NonNullable<Parameters<typeof openLink>[2]>, 'identity'>,
 *     timeoutMs?: number }} [options]
 * @returns {Promise<MemoryHandle & { extra: any, link: import('./link.js').Link }>}
 */
export function joined({ handlers, calls, timeoutMs = JOIN_MS } = {}){
    const port = workerPort();
    return new Promise((resolve, reject)=>{
        /** @param {any} event */
        const take = event=>{
            const envelope = event.data?.[ENVELOPE];
            if (envelope === undefined)
            {
                return;
            }
            event.stopImmediatePropagation();
            port.removeEventListener('message', take);
            clearTimeout(timer);
            /** @type {MemoryHandle | null} */
            let here = null;
            try
            {
                here = openMemory(envelope.memory, { id: envelope.id });
                const link = here.link(envelope.link, handlers, calls);
                joinings.get(here)();
                resolve(Object.assign(here, { extra: envelope.extra, link }));
            }
            catch (e){
                // What it opened is given back: its place, its pages, its link.
                here?.close();
                reject(e);
            }
        };
        const timer = setTimeout(()=>{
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
 * @typedef {{ postMessage: (message: any) => void, terminate: () => unknown,
 *     on?: Function, off?: Function, addEventListener?: Function,
 *     removeEventListener?: Function }} AttachedWorker
 */

/** @typedef {ReturnType<typeof handleOf>} MemoryHandle */
/** @typedef {import('./identity.js').Identity} Identity */
/** @typedef {import('./bell.js').WaitEnd} WaitEnd */
