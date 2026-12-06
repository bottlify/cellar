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

import { FRAME_BYTES, FRAME_OUT, deltaOf, isUnmapped, mapFrame, placeOf } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { openPages, pagesAccountBytes } from './pages.js';
import { openQuiet, quietBytes } from './quiet.js';
import { identitiesBytes, openIdentities } from './identity.js';

export const SLOTS = 8;
export const NULL_FRAME = FRAME_BYTES;
export const FIRST_PAGE = 2;

/** Where each part lies in the first page, for a space of `frames` and `ram` pages. */
export const layoutOf = (/** @type {number} */ frames, /** @type {number} */ ram)=>{
    const identitiesAt = Math.ceil(pagesAccountBytes(ram) / 64) * 64;
    const quietAt = identitiesAt + Math.ceil(identitiesBytes(SLOTS) / 64) * 64;
    const tableAt = quietAt + Math.ceil(quietBytes(SLOTS) / 64) * 64;
    const stateAt = tableAt + frames * 4;
    if (stateAt + framesBytes(frames, ram) > FRAME_BYTES)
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
    maximum: FIRST_PAGE + ram + most, shared: true });

/**
 * The space opened on this thread over `memory`.
 *
 * @param {WebAssembly.Memory} memory @param {number} frames @param {number} ram
 * @param {import('./frames.js').PageFile | null} pageFile
 * @param {{ debug?: boolean, stop?: { at: string, nth?: number }, boundMs?: number }} [options]
 *     `boundMs`: the repairs' wait (5 ms: a test's openings stop for good); `stop`: the
 *     call (`pages.placed`, `quiet.ticket`, `file.evict`...) at whose `nth` time (1st by
 *     default) the opening stops for good, as a thread terminated at that call's entry
 *     would: it throws `STOPPED` there, leaving whatever lock it holds held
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
        count: ram, identity });
    const quiet = openQuiet({ memory, at: quietAt, slots: SLOTS, identity });
    const table = new Uint32Array(memory.buffer, tableAt, frames);
    const stop = options.stop;
    let calls = 0;
    /**
     * `object` with each of its functions stopping where `stop` says.
     *
     * @template {object} T @param {T} object @param {string} name @returns {T}
     */
    const stopping = (object, name)=>/** @type {T} */ (Object.fromEntries(
        Object.entries(object).map(([key, value])=>[key, typeof value !== 'function' ? value
            : (/** @type {unknown[]} */ ...args)=>{
                if (stop?.at === `${name}.${key}` && ++calls === (stop.nth ?? 1))
                {
                    throw STOPPED;
                }
                return value(...args);
            }])));
    const space = openFrames({ memory, table, at: stateAt, nullFrame: NULL_FRAME,
        pages: stopping(pages, 'pages'), quiet: stopping(quiet, 'quiet'),
        pageFile: pageFile && stopping(pageFile, 'file'), debug: options.debug });
    return { identities, identity, pages, quiet, table, space };
}

/** What an opening told to stop throws where it stops (`openSpace`'s `stop`). */
export const STOPPED = new Error('frames fixture: stopped here, as a thread terminated');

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
 * @param {WebAssembly.Memory} memory @param {Uint32Array} table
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
 * @param {WebAssembly.Memory} memory @param {Uint32Array} table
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
        const entry = s.table[frame];
        if ((entry & FRAME_OUT) !== 0 || isUnmapped(entry, frame, NULL_FRAME))
        {
            continue;
        }
        const page = ((frame * FRAME_BYTES + deltaOf(entry)) >>> 0) / FRAME_BYTES;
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
