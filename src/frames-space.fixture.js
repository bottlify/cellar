/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One memory laid out for the frames' tests, the same in every thread and on
 * every host - node or a browser's worker: its first page the pages' account,
 * the quiet's epochs, the frame table and the frames' state; its second the
 * null frame; the pages handed out after them. Nothing here imports node:
 * the browser gate runs the frames over OPFS with it (`hosts.cases.fixture.js`).
 */

import { FRAME_BYTES, FRAME_OUT, frameAt, frameBits, isUnmapped, mapFrame,
    placeOf } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { CHUNK_FRAMES } from './frame-words.js';
import { SWAPPED, openPages, pagesAccountBytes } from './pages.js';
import { openQuiet, quietBytes } from './quiet.js';
import { identitiesBytes, openIdentities } from './identity.js';

export const SLOTS = 8;
export const NULL_FRAME = FRAME_BYTES;
export const FIRST_PAGE = 2;

/**
 * The pages of the account under a space of `frames` frames whose frames hold at
 * most `ram`: those and a state page for each chunk of 4096 frames, which the
 * frames take as they map (`framesBytes`).
 *
 * @param {number} frames @param {number} ram
 */
export const accountOf = (frames, ram)=>ram + Math.ceil(frames / 4096);

/** Where each part lies in the first page, for a space of `frames` and `ram` pages. */
export const layoutOf = (/** @type {number} */ frames, /** @type {number} */ ram)=>{
    const identitiesAt = Math.ceil(pagesAccountBytes({ count: accountOf(frames, ram) }) / 64) * 64;
    const quietAt = identitiesAt + Math.ceil(identitiesBytes({ count: SLOTS }) / 64) * 64;
    const tableAt = quietAt + Math.ceil(quietBytes({ slots: SLOTS }) / 64) * 64;
    const stateAt = tableAt + frames * 4;
    if (stateAt + framesBytes({ count: frames, pageCount: accountOf(frames, ram) }) > FRAME_BYTES)
    {
        throw new RangeError('frames fixture: the first page does not hold the space');
    }
    return { identitiesAt, quietAt, tableAt, stateAt };
};

/**
 * A memory for a space of `frames` frames over `ram` pages, the memory able to
 * grow to `most` pages past them (a keeper's own).
 *
 * @param {number} frames @param {number} ram @param {number} [most]
 */
export const memoryFor = (frames, ram, most = 0)=>new WebAssembly.Memory({ initial: FIRST_PAGE,
    maximum: FIRST_PAGE + accountOf(frames, ram) + most, shared: true });

/**
 * The space opened on this thread over `memory`.
 *
 * @param {WebAssembly.Memory} memory @param {number} frames @param {number} ram
 * @param {import('./frames.js').PageFile | null} pageFile
 * @param {{ debug?: boolean, stop?: { at: string, nth?: number, done?: boolean },
 *     boundMs?: number,
 *     limit?: number, most?: number, before?: { at: string, run: () => void },
 *     after?: { at: string, run: () => void },
 *     cache?: import('./frames.js').Cache }} [options]  `cache`: the frames' reader of
 *     the cache (`openFrames`'s); `limit`: the
 *     account's commit limit, in frames; `before`: run at the entry of every call `at`
 *     names, as another thread would act there (a race made exact); `after`: at its
 *     return
 *     `boundMs`: the repairs' wait (5 ms: a test's openings stop for good); `stop`: the
 *     call (`pages.placed`, `quiet.ticket`, `file.evict`...) at whose `nth` time (1st by
 *     default) the opening stops for good, as a thread terminated at that call's entry
 *     would (with `done` at its return, the call done and nobody told): it throws `STOPPED`
 *     there, leaving whatever lock it holds held
 */
export function openSpace(memory, frames, ram, pageFile, options = {}){
    const { identitiesAt, quietAt, tableAt, stateAt } = layoutOf(frames, ram);
    // Each opening a thread of its own: an identity of the memory's table.
    // A test's openings are stopped for good where they stop: a repair waits
    // for them 5 ms, not the bound a live host keeps.
    const identities = openIdentities({ memory, at: identitiesAt, count: SLOTS,
        boundMs: options.boundMs ?? 5 });
    const identity = identities.join();
    const pages = openPages({ memory, at: 0, first: FIRST_PAGE,
        count: accountOf(frames, ram), identity });
    if (options.limit !== undefined)
    {
        pages.setLimit(limitFor(options.limit, pages.count, frames));
    }
    const quiet = openQuiet({ memory, at: quietAt, slots: SLOTS, identity });
    const table = new Uint32Array(memory.buffer, tableAt, frames);
    const stop = options.stop;
    const before = options.before;
    const after = options.after;
    let calls = 0;
    /**
     * `object` with each of its functions stopping where `stop` says; itself where
     * nothing stops, so what a call allocates is the opening's, not this wrapper's
     * arguments (an engine that does not elide them, Node 26, counted them).
     *
     * @template {object} T @param {T} object @param {string} name @returns {T}
     */
    const stopping = (object, name)=>(stop === undefined && before === undefined
        && after === undefined ? object
        : /** @type {T} */ (Object.fromEntries(Object.entries(object).map(([key, value])=>[key,
            typeof value !== 'function' ? value : (/** @type {unknown[]} */ ...args)=>{
                if (before?.at === `${name}.${key}`)
                {
                    before.run();
                }
                const stops = stop?.at === `${name}.${key}` && ++calls === (stop.nth ?? 1);
                const answer = stops && !stop.done ? undefined : value(...args);
                if (stops)
                {
                    terminated = terminate();
                    throw STOPPED;
                }
                if (after?.at === `${name}.${key}`)
                {
                    after.run();
                }
                return answer;
            }]))));
    /** Atomics as they were, while a stop unwinds: nothing it runs on the way changes the memory. */
    let terminated = /** @type {(() => void) | null} */ (null);
    const opened = openFrames({ memory, table, at: stateAt, nullFrame: NULL_FRAME,
        pages: stopping(pages, 'pages'), quiet: stopping(quiet, 'quiet'),
        pageFile: pageFile && stopping(pageFile, 'file'),
        cache: options.cache && stopping(options.cache, 'cache'),
        debug: options.debug, most: options.most });
    // The call that stopped unwound, its `finally` blocks changing nothing: Atomics back.
    const space = stop === undefined ? opened : /** @type {typeof opened} */ (
        Object.fromEntries(Object.entries(opened).map(([key, value])=>[key,
            typeof value !== 'function' ? value : (/** @type {any[]} */ ...args)=>{
                try
                {
                    return value(...args);
                }
                finally
                {
                    terminated?.();
                    terminated = null;
                }
            }])));
    return { identities, identity, pages, quiet, table, space };
}

/**
 * Every change by Atomics throwing `STOPPED` from now on, as a thread terminated
 * makes none (a view of the memory before it grew is of another buffer: all are
 * refused), until the answer is called: Atomics as they were.
 *
 * @returns {() => void}
 */
const terminate = ()=>{
    const names = /** @type {const} */ (['store', 'add', 'sub', 'and', 'or', 'exchange',
        'compareExchange']);
    const real = Object.fromEntries(names.map(name=>[name, /** @type {any} */ (Atomics)[name]]));
    for (const name of names)
    {
        /** @type {any} */ (Atomics)[name] = ()=>{
            throw STOPPED;
        };
    }
    return ()=>{
        Object.assign(Atomics, real);
    };
};

/** What an opening told to stop throws where it stops (`openSpace`'s `stop`). */
export const STOPPED = new Error('frames fixture: stopped here, as a thread terminated');

/**
 * The commit limit under which `most` frames of a space may be backed and no more: beside them
 * the account's own pages, the state pages of the chunks they lie in, and those no frame is
 * promised where the limit counts a page file (`Pages.commit`).
 *
 * @param {number} most @param {number} count  the account's pages @param {number} frames
 */
const limitFor = (most, count, frames)=>{
    const limit = most + Math.ceil(frames / CHUNK_FRAMES);
    return limit + SWAPPED > count ? limit + SWAPPED : limit;
};

/**
 * The table made whole the first time: every frame unmapped (FRAME_CHECK at the null frame).
 *
 * @param {Uint32Array} table
 */
export function closeTable(table){
    for (let frame = 0; frame < table.length; frame++)
    {
        mapFrame(table, NULL_FRAME, frame, -1);
    }
}

/**
 * A byte of the space read as a reader through the table does: straight where the
 * entry has no FRAME_CHECK, through `fault` and again where it has.
 *
 * @param {WebAssembly.Memory} memory @param {import("./frame-table.js").FrameTable} table
 * @param {import('./frames.js').Frames} space @param {number} address
 * @param {(answer: string) => void} [onAnswer]
 */
export function readByte(memory, table, space, address, onAnswer = ()=>{}){
    for (let tries = 0; tries < 100; tries++)
    {
        const at = placeOf(table, address);
        if (at >= 0)
        {
            return new Uint8Array(memory.buffer)[at];
        }
        const answer = space.fault(Math.floor(address / FRAME_BYTES));
        onAnswer(answer);
        if (answer === 'real' || answer === 'failed')
        {
            throw new Error(`frames fixture: ${answer} at 0x${address.toString(16)}`);
        }
        space.settle();
    }
    throw new Error('frames fixture: no read in 100 faults');
}

/**
 * A byte of the space written as a writer through the table does.
 *
 * @param {WebAssembly.Memory} memory @param {import("./frame-table.js").FrameTable} table
 * @param {import('./frames.js').Frames} space @param {number} address @param {number} value
 */
export function writeByte(memory, table, space, address, value){
    for (let tries = 0; tries < 100; tries++)
    {
        const at = placeOf(table, address);
        if (at >= 0)
        {
            new Uint8Array(memory.buffer)[at] = value;
            return;
        }
        const answer = space.fault(Math.floor(address / FRAME_BYTES));
        if (answer === 'real' || answer === 'failed')
        {
            throw new Error(`frames fixture: ${answer} at 0x${address.toString(16)}`);
        }
        space.settle();
    }
    throw new Error('frames fixture: no write in 100 faults');
}

/**
 * A page file over a keeper on this thread (`Keeper.evict`, `restore`, `drop`).
 *
 * @param {Pick<import('./keeper.js').Keeper, 'evict' | 'restore' | 'drop'>} keeper
 * @returns {import('./frames.js').PageFile}
 */
export const keeperFile = keeper=>({
    evict: (name, view)=>keeper.evict(name, view, 0),
    restore: (name, view)=>keeper.restore(name, view),
    drop: name=>keeper.drop(name),
});

/**
 * A page file over a remote keeper whose pages are the memory itself.
 *
 * @param {import('./remote.js').KeeperClient} client
 * @returns {import('./frames.js').PageFile}
 */
export const remoteFile = client=>({
    evict: (name, view)=>client.evict(name, view.byteOffset, view.length),
    restore: (name, view)=>client.restore(name, view.byteOffset, view.length),
    drop: name=>client.keeper.drop(name),
});

/**
 * What is wrong with a space after an opening died, checked against itself:
 * both locks free, nothing written or read by the dead, no page taken and not
 * placed, each page mapped by one frame at most and taken, and the pages taken
 * those the resident frames hold. None, where it is whole.
 *
 * @param {{ space: import('./frames.js').Frames, table: Uint32Array,
 *     pages: import('./pages.js').Pages, taken: () => number }} s
 * @returns {string[]}
 */
export const problemsOf = s=>{
    for (let k = 0; k < 5 && s.space.settle() > 0; k++)
    {
        // Pages given back once quiet.
    }
    /** @type {string[]} */
    const problems = [];
    const figures = s.space.figures();
    const busy = [figures.lockedBy, figures.pages.lockedBy, figures.writing, figures.restoring,
        figures.pages.unplaced, figures.giving, figures.evicting];
    if (busy.some(n=>n !== 0))
    {
        problems.push(`not at rest: ${JSON.stringify(figures)}`);
    }
    const held = new Set();
    for (let frame = 0; frame < s.table.length; frame++)
    {
        if ((frameBits(s.table, frame) & FRAME_OUT) !== 0 || isUnmapped(s.table, frame, NULL_FRAME))
        {
            continue;
        }
        const page = frameAt(s.table, frame) / FRAME_BYTES;
        if (held.has(page) || !s.pages.taken(page))
        {
            problems.push(`page ${page} of frame ${frame} held twice, or not taken`);
        }
        held.add(page);
    }
    if (figures.resident !== held.size)
    {
        problems.push(`${figures.resident} resident, ${held.size} mapped`);
    }
    if (s.taken() !== held.size)
    {
        problems.push(`${s.taken()} pages taken, ${held.size} held by resident frames`);
    }
    // The space alone on its account: the commit charge is its frames backed but those
    // its sources make again.
    if (figures.pages.committed !== figures.backed - figures.uncharged)
    {
        problems.push(`${figures.pages.committed} frames charged, ${figures.backed} backed,`
            + ` ${figures.uncharged} of them not charged`);
    }
    return problems;
};

/**
 * Byte `at` of frame `frame` of the tests' file: near every byte its own, so a page
 * filled from the wrong frame or offset shows.
 *
 * @param {number} frame @param {number} at
 */
export const fileByte = (frame, at)=>(frame * 167 + at * 7 + (at >>> 8) * 13 + 1) & 255;

/**
 * A source over the tests' file (`fileByte`), counting its fills: frames for which
 * `writable` says so may be written.
 *
 * @param {(frame: number) => boolean} [writable]
 */
export const fileSource = (writable = ()=>false)=>{
    const counts = { fills: 0 };
    /** @type {import('./frames.js').FrameSource} */
    const source = {
        fill: (frame, bytes)=>{
            counts.fills++;
            for (let at = 0; at < bytes.length; at++)
            {
                bytes[at] = fileByte(frame, at);
            }
            return true;
        },
        writable,
    };
    return { counts, source };
};

/**
 * A space of `frames` frames - far past 4 GiB if asked - over `hot` pages of a
 * plain memory32, `pageFile` its page file: the account, the identities, quiet
 * and the frames' head in the memory's first page, the null frame in its second,
 * the table after them, the account's pages (the hot ones and a state page a
 * chunk of 4096 frames) after that. `open(stop)` is an opening on a thread of its
 * own; `stop`, the pages' call it stops at for good, as a thread terminated
 * there.
 *
 * @param {{ frames: number, hot: number, pageFile: import('./frames.js').PageFile,
 *     limit?: number }} options  `limit`: the commit limit, in frames
 */
export const farSpaceOf = ({ frames, hot, pageFile, limit = 0 })=>{
    const account = accountOf(frames, hot);
    const identitiesAt = Math.ceil(pagesAccountBytes({ count: account }) / 64) * 64;
    const quietAt = identitiesAt + Math.ceil(identitiesBytes({ count: SLOTS }) / 64) * 64;
    const headAt = quietAt + Math.ceil(quietBytes({ slots: SLOTS }) / 64) * 64;
    if (headAt + framesBytes({ count: frames, pageCount: account }) > FRAME_BYTES)
    {
        throw new RangeError('frames fixture: the first page does not hold the head');
    }
    const first = 2 + Math.ceil(frames * 4 / FRAME_BYTES);
    const memory = new WebAssembly.Memory({ initial: first, maximum: first + account,
        shared: true });
    const identities = openIdentities({ memory, at: identitiesAt, count: SLOTS, boundMs: 5 });
    const table = new Uint32Array(memory.buffer, 2 * FRAME_BYTES, frames);
    closeTable(table);
    /** @param {string} [stop] */
    const open = stop=>{
        const identity = identities.join();
        const pages = openPages({ memory, at: 0, first, count: account, identity });
        // A chunk more than the limit's own: a test's frame past them.
        pages.setLimit(limit && limitFor(limit, account, limit + 1));
        const quiet = openQuiet({ memory, at: quietAt, slots: SLOTS, identity });
        const stopping = stop === undefined ? pages : { ...pages, [stop]: ()=>{
            throw STOPPED;
        } };
        const space = openFrames({ memory, table, at: headAt, nullFrame: NULL_FRAME,
            pages: stopping, quiet, pageFile });
        return { pages, space,
            /** @param {number} address */
            read: address=>readByte(memory, table, space, address),
            /** @param {number} address @param {number} value */
            write: (address, value)=>writeByte(memory, table, space, address, value) };
    };
    return { memory, table, account, open };
};
