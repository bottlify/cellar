/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { FRAME_BYTES as F } from './frame-table.js';
import { FIRST_PAGE, NULL_FRAME, SLOTS, closeTable, keeperFile, layoutOf, memoryFor,
    readByte, writeByte } from './frames.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { openKeeper } from './keeper.js';
import { createReader } from './reader.js';
import { openPages, pageArena } from './pages.js';
import { framesBytes, openFrames } from './frames.js';
import { openQuiet } from './quiet.js';
import { openIdentities } from './identity.js';
import { reserveFlags } from './shared.js';

const ONLY_COPY = reserveFlags({ onlyCopy: true });

/** A file's byte `at`. @param {number} at */
export const fileByte = at=>(at * 7 + (at >>> 16) * 31 + 3) & 255;

/**
 * One memory: an account of `ram` pages, a keeper whose bodies lie in its pages
 * (`pageArena`), and `spaces` spaces of `frames` frames whose state and table lie in
 * pages each took, every space given a reader of the keeper as its cache.
 *
 * @param {{ frames?: number, ram?: number, spaces?: number, most?: number,
 *     budget?: number }} [options]
 */
export const lentRun = async({ frames = 16, ram = 64, spaces = 1, most = Infinity,
    budget = 2 << 20 } = {})=>{
    const memory = memoryFor(frames, ram);
    const { identitiesAt, quietAt } = layoutOf(frames, ram);
    const identities = openIdentities({ memory, at: identitiesAt, count: SLOTS, boundMs: 5 });
    const me = identities.join();
    const pages = openPages({ memory, at: 0, first: FIRST_PAGE, count: ram, identity: me });
    const keeper = await openKeeper({ budget, segmentBytes: 1 << 20, disk: memoryDisk(),
        memory: pageArena(memory, pages) });
    await keeper.ready();
    const reader = createReader({ shared: keeper.shared, keeper: keeper.calls });
    const quiet = openQuiet({ memory, at: quietAt, slots: SLOTS, identity: me });
    const metaBytes = Math.ceil(frames * 4 / 64) * 64 + framesBytes({ count: frames,
        pageCount: ram });
    const metaPages = Math.ceil(metaBytes / F);
    /** @type {{ table: Uint32Array, at: number, space: import('./frames.js').Frames,
     *     read: (address: number) => number,
     *     write: (address: number, value: number) => void }[]} */
    const opened = [];
    for (let n = 0; n < spaces; n++)
    {
        const run = /** @type {{ page: number }} */ (pages.takeRun(metaPages));
        pages.placed(run.page, metaPages);
        const table = new Uint32Array(memory.buffer, run.page * F, frames);
        const at = run.page * F + Math.ceil(frames * 4 / 64) * 64;
        const space = openFrames({ memory, table, at, nullFrame: NULL_FRAME, pages, quiet,
            most, pageFile: keeperFile(keeper), cache: reader, prefix: `p${n}/` });
        closeTable(table);
        opened.push({ table, at, space,
            /** @param {number} address */
            read: address=>readByte(memory, table, space, address),
            /** @param {number} address @param {number} value */
            write: (address, value)=>writeByte(memory, table, space, address, value) });
    }
    /** The file put as body `name`, `length` bytes. @param {string} name @param {number} length */
    const putFile = (name, length)=>{
        const bytes = new Uint8Array(length);
        for (let at = 0; at < length; at++)
        {
            bytes[at] = fileByte(at);
        }
        assert.equal(reader.put(name, bytes, ONLY_COPY), true);
    };
    /** Where body `name` lies in the memory, looked at with no hold left. @param {string} name */
    const bodyAt = name=>{
        const lent = /** @type {{ hold: number, at: number }} */ (reader.lend(name));
        reader.unlend(lent.hold);
        return lent.at;
    };
    /**
     * The file `name` as a source whose frames from `first` are its bytes from 0: lent
     * where they can be, its fills counted.
     *
     * @param {string} name @param {number} first @param {(frame: number) => boolean} [writable]
     */
    const fileOf = (name, first, writable = ()=>false)=>{
        const counts = { fills: 0 };
        /** @type {import('./frames.js').FrameSource} */
        const source = {
            fill: (frame, bytes)=>{
                counts.fills++;
                return reader.with(name, body=>{
                    bytes.set(body.subarray((frame - first) * F, (frame - first + 1) * F));
                    return true;
                }, { wait: true }) === true;
            },
            writable,
            body: frame=>({ name, offset: (frame - first) * F }),
        };
        return { source, counts };
    };
    /**
     * Space `n` opened again on a thread of its own, given `cache` or none.
     *
     * @param {number} n @param {import('./frames.js').Cache | null} cache
     * @param {import('./frames.js').PageFile} [pageFile]
     */
    const reopen = (n, cache, pageFile = keeperFile(keeper))=>{
        const identity = identities.join();
        const { table, at } = opened[n];
        const space = openFrames({ memory, table, at, nullFrame: NULL_FRAME,
            pages: openPages({ memory, at: 0, first: FIRST_PAGE, count: ram, identity }),
            quiet: openQuiet({ memory, at: quietAt, slots: SLOTS, identity }),
            pageFile, cache, prefix: `p${n}/` });
        return { table, space,
            /** @param {number} address */
            read: (/** @type {number} */ address)=>readByte(memory, table, space, address) };
    };
    return { memory, pages, keeper, reader, quiet, spaces: opened, putFile, bodyAt, fileOf,
        reopen, identities, committed: ()=>pages.figures().committed,
        /** A thread's slot of quiet, its own identity's. */
        slot: ()=>{
            const one = openQuiet({ memory, at: quietAt, slots: SLOTS,
                identity: identities.join() });
            const own = one.join();
            return { enter: ()=>one.enter(own), leave: ()=>one.leave(own) };
        } };
};
