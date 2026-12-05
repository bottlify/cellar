/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One memory laid out for the frames' tests, the same in every thread: its
 * first page the pages' account, the quiet's epochs, the frame table and the
 * frames' state; its second the null frame; the pages handed out after them.
 */

import assert from 'node:assert/strict';
import { memoryDisk } from './disk.fixture.js';
import { FRAME_BYTES, FRAME_OUT, deltaOf, isUnmapped, mapFrame, placeOf } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { openKeeper } from './keeper.js';
import { openPages, pagesAccountBytes } from './pages.js';
import { openQuiet, quietBytes } from './quiet.js';

export const SLOTS = 8;
export const NULL_FRAME = FRAME_BYTES;
export const FIRST_PAGE = 2;

/** Where each part lies in the first page, for a space of `frames` and `ram` pages. */
export const layoutOf = (/** @type {number} */ frames, /** @type {number} */ ram)=>{
    const quietAt = Math.ceil(pagesAccountBytes(ram) / 64) * 64;
    const tableAt = quietAt + Math.ceil(quietBytes(SLOTS) / 64) * 64;
    const stateAt = tableAt + frames * 4;
    if (stateAt + framesBytes(frames, ram) > FRAME_BYTES)
    {
        throw new RangeError('frames fixture: the first page does not hold the space');
    }
    return { quietAt, tableAt, stateAt };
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
 * @param {{ debug?: boolean, stop?: { at: string, nth?: number } }} [options]  `stop`: the
 *     call (`pages.placed`, `quiet.ticket`, `file.evict`...) at whose `nth` time (1st by
 *     default) the opening stops for good, as a thread terminated at that call's entry
 *     would: it throws `STOPPED` there, leaving whatever lock it holds held
 */
export function openSpace(memory, frames, ram, pageFile, options = {}){
    const { quietAt, tableAt, stateAt } = layoutOf(frames, ram);
    const pages = openPages({ memory, at: 0, first: FIRST_PAGE,
        count: ram });
    const quiet = openQuiet({ memory, at: quietAt, slots: SLOTS });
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
    return { pages, quiet, table, space };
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
 * A space of `frames` frames over `ram` pages, its page file a keeper on its own
 * memory with a disk, `wrap` changing the page file a test needs to.
 *
 * @param {number} frames @param {number} ram
 * @param {{ wrap?: (file: import('./frames.js').PageFile) => import('./frames.js').PageFile,
 *     debug?: boolean }} [options]
 */
export const spaceOf = async(frames, ram, options = {})=>{
    const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 16, disk: memoryDisk() });
    await keeper.ready();
    const memory = memoryFor(frames, ram);
    const file = keeperFile(keeper);
    const opened = openSpace(memory, frames, ram, options.wrap?.(file) ?? file,
        { debug: options.debug });
    closeTable(opened.table);
    return { keeper, memory, ...opened,
        /** @param {number} address */
        read: address=>readByte(memory, opened.table, opened.space, address),
        /** @param {number} address @param {number} value */
        write: (address, value)=>writeByte(memory, opened.table, opened.space, address, value),
        /** Pages the account shows taken. */
        taken: ()=>ram - opened.pages.free(),
        /** The frames' names the keeper holds. */
        onDisk: ()=>keeper.under('frames/').bodies };
};

/**
 * What a space says of itself after an opening died, checked against itself:
 * both locks free, nothing written or read by the dead, no page taken and not
 * placed, each page mapped by one frame at most and taken, and the pages taken
 * those the resident frames hold.
 *
 * @param {Awaited<ReturnType<typeof spaceOf>>} s @param {string} said
 */
export const whole = (s, said)=>{
    for (let k = 0; k < 5 && s.space.settle() > 0; k++)
    {
        // Pages given back once quiet.
    }
    const figures = s.space.figures();
    assert.deepEqual([figures.lockedBy, figures.pages.lockedBy, figures.writing,
        figures.restoring, figures.pages.unplaced, figures.giving, figures.evicting],
    [0, 0, 0, 0, 0, 0, 0], `${said}: ${JSON.stringify(figures)}`);
    const held = new Set();
    for (let frame = 0; frame < s.table.length; frame++)
    {
        const entry = s.table[frame];
        if ((entry & FRAME_OUT) !== 0 || isUnmapped(entry, frame, NULL_FRAME))
        {
            continue;
        }
        const page = ((frame * FRAME_BYTES + deltaOf(entry)) >>> 0) / FRAME_BYTES;
        assert.ok(!held.has(page) && s.pages.taken(page), `${said}: page ${page} of frame`
            + ` ${frame} held twice, or not taken`);
        held.add(page);
    }
    assert.equal(figures.resident, held.size, `${said}: the resident frames are the mapped`);
    assert.equal(s.taken(), held.size, `${said}: the pages taken are the resident frames'`);
};
