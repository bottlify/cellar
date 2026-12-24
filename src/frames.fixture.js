/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The frames' tests' space under node: `frames-space.fixture.js` (its layout,
 * its openings, reads and writes through the table), with a keeper on a disk
 * in memory as its page file, and its wholeness asserted.
 */

import assert from 'node:assert/strict';
import { memoryDisk } from './disk.fixture.js';
import { openKeeper } from './keeper.js';
import { closeTable, keeperFile, memoryFor, openSpace, problemsOf, readByte,
    writeByte } from './frames-space.fixture.js';

export { FIRST_PAGE, NULL_FRAME, SLOTS, STOPPED, closeTable, fileByte, fileSource, keeperFile,
    layoutOf, memoryFor, openSpace, readByte, remoteFile,
    writeByte } from './frames-space.fixture.js';

/**
 * A space of `frames` frames over `ram` pages, its page file a keeper on its own
 * memory with a disk, `wrap` changing the page file a test needs to.
 *
 * @param {number} frames @param {number} ram
 * @param {{ wrap?: (file: import('./frames.js').PageFile)
 *         => import('./frames.js').PageFile | null,
 *     debug?: boolean, limit?: number }} [options]
 */
export const spaceOf = async(frames, ram, options = {})=>{
    const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 16, disk: memoryDisk() });
    await keeper.ready();
    const memory = memoryFor(frames, ram);
    const file = keeperFile(keeper);
    const its = options.wrap === undefined ? file : options.wrap(file);
    const opened = openSpace(memory, frames, ram, its,
        { debug: options.debug, limit: options.limit });
    closeTable(opened.table);
    return { keeper, memory, ...opened,
        /** @param {number} address */
        read: address=>readByte(memory, opened.table, opened.space, address),
        /** @param {number} address @param {number} value */
        write: (address, value)=>writeByte(memory, opened.table, opened.space, address, value),
        /** Pages the account shows taken for frames: its state pages left out. */
        taken: ()=>opened.pages.count - opened.pages.free() - opened.space.figures().statePages,
        /** The frames' names the keeper holds. */
        onDisk: ()=>keeper.under('frames/').bodies };
};

/**
 * The space whole after an opening died (`problemsOf`), asserted.
 *
 * @param {Awaited<ReturnType<typeof spaceOf>>} s @param {string} said
 */
export const whole = (s, said)=>{
    assert.deepEqual(problemsOf(s), [], said);
};
