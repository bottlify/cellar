/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread of the frames' gate (`frames.itest.js`): a seeded program of maps,
 * sources (an image's frames, filled from its file, some written), unmaps,
 * writes, reads, views, pins, trims and evictions over one space it
 * shares with another thread, its page file the keeper on the main thread
 * reached over a channel. It owns the frames it writes, and checks every read
 * against a plain model of them (a Map of frame to bytes); trims and
 * evictions reach every frame, the other thread's too, and it faults on the
 * other's frames, so both threads restore and evict one another's frames
 * while they are written. Accesses are made inside a section of its quiet
 * slot, a delta held a while before it is written through. Posts what it
 * found wrong (nothing, in a run that passes) and its counts.
 *
 * With `keep`, the frames are left as they are at the end. With `role: 'fault'`,
 * faults frame `frame` once both threads are at the
 * barrier and posts the answer. With `role: 'source'`, gives the frames
 * `[first, first + length)` a source of its own over the tests' file, reads the
 * last before the barrier and all of them from the last down once both threads
 * are at it, and
 * posts the bytes that were not the file's and how many fills its source made.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openClient } from './channel.js';
import { FRAME_BYTES, FRAME_OUT, placeOf } from './frame-table.js';
import { fileByte, fileSource, openSpace, readByte, remoteFile } from './frames-space.fixture.js';
import { openKeeperClient } from './remote.js';

const F = FRAME_BYTES;
const { memory, frames, ram, channel, role } = workerData;
const client = openKeeperClient(openClient(channel));
const { pages, quiet, table, space } = openSpace(memory, frames, ram, remoteFile(client));
const slot = quiet.join();

/** A word nobody moves, to wait on for a while. */
const pause = new Int32Array(new SharedArrayBuffer(4));
/** Waits until this thread's work that waited for quiet ran. */
const settled = ()=>{
    while (space.settle() > 0)
    {
        Atomics.wait(pause, 0, 0, 1);
    }
};

if (role === 'fault')
{
    const barrier = new Int32Array(workerData.barrier);
    Atomics.add(barrier, 0, 1);
    while (Atomics.load(barrier, 0) < 2)
    {
        // Both at the line before either faults.
    }
    // `later` while the other thread restores it: settle and ask again, as every caller.
    let answer = space.fault(workerData.frame);
    while (answer === 'later')
    {
        settled();
        answer = space.fault(workerData.frame);
    }
    settled();
    parentPort?.postMessage(answer);
}
else if (role === 'source')
{
    const { first, length } = workerData;
    const { counts, source } = fileSource();
    /** @type {string[]} */
    const wrong = [];
    if (space.source(first * F, length * F, source) !== 'ok')
    {
        wrong.push('the source not given');
    }
    // Its own frame first, the last, before the line: each opening's source
    // fills one whatever the race does with the rest.
    readByte(memory, table, space, (first + length - 1) * F);
    const barrier = new Int32Array(workerData.barrier);
    Atomics.add(barrier, 0, 1);
    while (Atomics.load(barrier, 0) < 2)
    {
        // Both at the line before either reads on.
    }
    for (let frame = first + length - 1; frame >= first; frame--)
    {
        for (const at of [0, 0x1234, 0xfffe, 0xffff])
        {
            const read = readByte(memory, table, space, frame * F + at);
            if (read !== fileByte(frame, at))
            {
                wrong.push(`${frame}:${at} ${read}`);
            }
        }
    }
    parentPort?.postMessage({ wrong, fills: counts.fills });
}
else
{
    const { own, other, seed, ops, keep } = workerData;
    let state = seed >>> 0;
    /** @param {number} n */
    const next = n=>{
        state = (state * 1103515245 + 12345) >>> 0;
        return (state >>> 8) % n;
    };
    /** @type {Map<number, Uint8Array>} */
    const model = new Map();
    /** @type {string[]} */
    const wrong = [];
    const counts = { later: 0, views: 0, pieces: 0, peeks: 0, moved: 0, sourced: 0 };
    /** The frames of a source that may not be written. @type {Set<number>} */
    const readOnly = new Set();
    /** Each frame's source, both threads': 0 none, 1 written, 2 only read. */
    const sourced = new Int32Array(workerData.sourced ?? new SharedArrayBuffer(frames * 4));
    /**
     * `work` with the place of `address` in the memory, inside a section: the
     * delta read, held a while, then used, as a translated region does. Out of
     * the section to make room where a fault answers so.
     *
     * @param {number} address @param {(at: number) => void} work
     */
    const access = (address, work)=>{
        quiet.enter(slot);
        try
        {
            for (;;)
            {
                const at = placeOf(table, address);
                if (at >= 0)
                {
                    // The delta held while another thread may evict the frame: a
                    // while, one access in four.
                    if (next(4) === 0)
                    {
                        Atomics.wait(pause, 0, 0, 2);
                    }
                    // Evicted meanwhile, what the gate is for: held on until the page
                    // would be given back by an eviction that did not wait for this
                    // thread (20 ms at most), so a write through the old delta lands
                    // after it - lost, where the eviction did not wait.
                    if ((table[Math.floor(address / F)] & FRAME_OUT) !== 0)
                    {
                        counts.moved++;
                        for (let waited = 0; waited < 200 && pages.taken(Math.floor(at / F));
                            waited++)
                        {
                            Atomics.wait(pause, 0, 0, 0.1);
                        }
                    }
                    work(at);
                    return;
                }
                const answer = space.fault(Math.floor(address / F));
                if (answer === 'later')
                {
                    counts.later++;
                    quiet.leave(slot);
                    settled();
                    quiet.enter(slot);
                }
                else if (answer !== 'ok')
                {
                    throw new Error(`a fault ${answer} at frame ${Math.floor(address / F)}`);
                }
            }
        }
        finally
        {
            quiet.leave(slot);
            space.settle();
        }
    };
    /** `call` asked again while it answers later. @param {() => any} call */
    const untilDone = call=>{
        for (;;)
        {
            const got = call();
            if (got !== 'later')
            {
                return got;
            }
            counts.later++;
            settled();
        }
    };
    /** Every byte of the frames from `frame` read through a view and checked. @param {number} frame @param {number} length */
    const checkView = (frame, length)=>{
        const pieces = untilDone(()=>space.view(frame * F, length * F));
        if (!Array.isArray(pieces))
        {
            const { refused, restoreFailed, waitTimedOut } = space.figures();
            wrong.push(`a view of ${frame}: ${pieces} (refused ${refused}, restore failed`
                + ` ${restoreFailed}, waits timed out ${waitTimedOut})`);
            return;
        }
        counts.views++;
        counts.pieces += pieces.length;
        let at = 0;
        for (const piece of pieces)
        {
            // Every byte: one write lost is one byte.
            for (let k = 0; k < piece.length; k++)
            {
                const address = at + k;
                const expected = /** @type {Uint8Array} */ (model.get(frame + Math.floor(address
                    / F)))[address % F];
                if (piece[k] !== expected)
                {
                    wrong.push(`view ${frame}+${address}: ${piece[k]}, not ${expected}`);
                    break;
                }
            }
            at += piece.length;
        }
        space.release(frame * F, length * F);
    };
    // Both threads at the line before either begins: their programs run together.
    const barrier = new Int32Array(workerData.barrier);
    Atomics.add(barrier, 0, 1);
    while (Atomics.load(barrier, 0) < 2)
    {
        Atomics.wait(pause, 0, 0, 0.1);
    }
    try
    {
        for (let op = 0; op < ops; op++)
        {
            const frame = own[next(own.length)];
            const kind = next(100);
            if (kind < 12 && !model.has(frame) && next(3) === 0)
            {
                // A frame of an image: filled from its file at its first access, written
                // where its source says so (.data), else only read (.rdata); a clean one
                // let go of is filled again, a written one goes to the page file.
                const writable = next(2) === 0;
                // Said before it is given: the other thread may fault on it at once.
                Atomics.store(sourced, frame, writable ? 1 : 2);
                const got = untilDone(()=>space.source(frame * F, F, fileSource(()=>writable)
                    .source));
                if (got !== 'ok')
                {
                    Atomics.store(sourced, frame, 0);
                    wrong.push(`source ${frame}: ${got}`);
                }
                else
                {
                    const bytes = new Uint8Array(F);
                    for (let at = 0; at < F; at++)
                    {
                        bytes[at] = fileByte(frame, at);
                    }
                    model.set(frame, bytes);
                    if (!writable)
                    {
                        readOnly.add(frame);
                    }
                    counts.sourced++;
                }
            }
            else if (kind < 12)
            {
                const got = untilDone(()=>space.map(frame * F, F));
                if (got !== 'ok')
                {
                    wrong.push(`map ${frame}: ${got} (refused ${space.figures().refused})`);
                }
                else if (!model.has(frame))
                {
                    model.set(frame, new Uint8Array(F));
                }
            }
            else if (kind < 18)
            {
                if (space.unmap(frame * F, F) !== true)
                {
                    wrong.push(`unmap ${frame} refused`);
                }
                model.delete(frame);
                readOnly.delete(frame);
                Atomics.store(sourced, frame, 0);
            }
            else if (kind < 45)
            {
                const bytes = model.get(frame);
                if (bytes !== undefined && !readOnly.has(frame))
                {
                    const offset = next(F);
                    const value = 1 + next(255);
                    access(frame * F + offset, at=>{
                        new Uint8Array(memory.buffer)[at] = value;
                    });
                    bytes[offset] = value;
                }
            }
            else if (kind < 65)
            {
                const bytes = model.get(frame);
                const offset = next(F);
                if (bytes !== undefined)
                {
                    access(frame * F + offset, at=>{
                        const read = new Uint8Array(memory.buffer)[at];
                        if (read !== bytes[offset])
                        {
                            wrong.push(`read ${frame}+${offset}: ${read}, not ${bytes[offset]}`);
                        }
                    });
                }
                else
                {
                    const answer = space.fault(frame);
                    if (answer !== 'real')
                    {
                        wrong.push(`frame ${frame}, not mapped, faulted as mapped: ${answer}`
                            + ` at op ${op}, entry ${table[frame].toString(16)}`);
                    }
                }
            }
            else if (kind < 70)
            {
                space.trim(1 + next(4));
            }
            else if (kind < 75)
            {
                space.evictCold(1 + next(3));
            }
            else if (kind < 80)
            {
                // Mostly the frames the other thread writes, as it writes them.
                space.evictNow((next(4) === 0 ? next(frames) : other[next(other.length)]) * F, F);
            }
            else if (kind < 86)
            {
                // A run of the frames owned that are mapped, viewed.
                let length = 1;
                while (length < 3 && own.includes(frame + length) && model.has(frame + length))
                {
                    length++;
                }
                if (model.has(frame))
                {
                    checkView(frame, length);
                }
            }
            else if (kind < 92)
            {
                // The other thread's frame faulted on: read back here, or by both at once.
                // Not a frame of the other's source: its source is its opening's alone, and
                // giving one here could make a frame it has let go of anew. The other
                // thread's evictions and trims still reach its sourced frames.
                const peeked = other[next(other.length)];
                const answer = Atomics.load(sourced, peeked) !== 0 ? 'ok'
                    : untilDone(()=>space.fault(peeked));
                counts.peeks++;
                // Failed where the other gave it a source meanwhile: not this opening's.
                if (answer !== 'ok' && answer !== 'real'
                    && !(answer === 'failed' && Atomics.load(sourced, peeked) !== 0))
                {
                    wrong.push(`a fault on the other's frame ${peeked}: ${answer}`);
                }
            }
            else if (kind < 96)
            {
                if (model.has(frame))
                {
                    const got = untilDone(()=>space.pin(frame * F, F));
                    if (got !== 'ok' || space.release(frame * F, F) !== true)
                    {
                        wrong.push(`pin ${frame}: ${got}`);
                    }
                }
            }
            else if (model.has(frame))
            {
                untilDone(()=>space.pageIn(frame * F, F));
            }
        }
        // Everything this thread owns read whole, then given back.
        for (const frame of model.keys())
        {
            checkView(frame, 1);
        }
        for (const frame of keep ? [] : own)
        {
            space.unmap(frame * F, F);
        }
    }
    catch (e){
        wrong.push(String(/** @type {Error} */ (e).stack));
    }
    settled();
    quiet.part(slot);
    parentPort?.postMessage({ wrong, counts });
}
