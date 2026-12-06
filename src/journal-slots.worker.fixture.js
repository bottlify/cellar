/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The threads of the many writers' stress (`journal-slots.itest.js`): a
 * writer committing a fixed count of records, each its writer, its count and
 * bytes behind a checksum of its own; and a reader following the journal as
 * the header says a reader does - a record read, or said lost once `oldest`
 * passed it, or waited for where it is not done yet.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openJournal } from './journal.js';
import { Fenced, openIdentities } from './identity.js';

/** A writer's id, its count, the length of what follows, then bytes and a checksum. */
const HEAD = 12;

/** The checksum of `length` bytes of `view` from `at`. @param {DataView} view @param {number} at @param {number} length */
export const checksumOf = (view, at, length)=>{
    let sum = 0x811c9dc5;
    for (let k = 0; k < length; k++)
    {
        sum = Math.imul(sum ^ view.getUint8(at + k), 0x01000193);
    }
    return sum >>> 0;
};

/**
 * A writer's opening, as a thread of its own: an identity of the table `ids` says.
 *
 * @param {import('./journal.js').JournalMemory} memory @param {any} ids
 */
const joined = (memory, ids)=>{
    const identity = openIdentities(ids).join();
    return { identity, journal: /** @type {import('./journal.js').SlotJournal} */ (
        openJournal(memory, { identity })) };
};

/**
 * @param {{ memory: import('./journal.js').JournalMemory, id: number, count: number,
 *     ids: any }} data
 */
function writer({ memory, id, count, ids }){
    const { identity, journal } = joined(memory, ids);
    const most = journal.maxRecord - HEAD - 4;
    const sequences = new Float64Array(count);
    let seed = id * 7919 + 1;
    for (let n = 0; n < count; n++)
    {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        const length = seed % (most + 1);
        const view = journal.draft(HEAD + length + 4);
        view.setUint32(0, id, true);
        view.setUint32(4, n, true);
        view.setUint32(8, length, true);
        for (let k = 0; k < length; k++)
        {
            view.setUint8(HEAD + k, (seed >>> (k & 15)) + k);
        }
        view.setUint32(HEAD + length, checksumOf(view, 0, HEAD + length), true);
        sequences[n] = journal.commit();
    }
    identity.part();
    return { sequences };
}

/**
 * A writer that writes until its thread is terminated, having said its
 * identity; said gone while it runs, it is refused (`Fenced`), counted in
 * `words[0]`, and goes on trying.
 *
 * @param {{ memory: import('./journal.js').JournalMemory, ids: any, words: Int32Array }} data
 */
function endless({ memory, ids, words }){
    const { identity, journal } = joined(memory, ids);
    parentPort?.postMessage({ writer: identity.id });
    for (let n = 0; ; n++)
    {
        journal.draft(8).setUint32(0, n, true);
        try
        {
            journal.commit();
        }
        catch (e){
            if (!(e instanceof Fenced))
            {
                throw e;
            }
            Atomics.add(words, 0, 1);
        }
    }
}

/**
 * @param {{ memory: import('./journal.js').JournalMemory, done: SharedArrayBuffer,
 *     total: number }} data
 */
function reader({ memory, done, total }){
    const journal = openJournal(memory);
    const finished = new Int32Array(done);
    const start = journal.first();
    let next = start;
    let accepted = 0;
    let lost = 0;
    let bad = 0;
    // Each sequence's writer and count, as read: -1 where not read.
    const writers = new Int32Array(total).fill(-1);
    const counts = new Int32Array(total).fill(-1);
    /** @param {DataView} view @param {number} length */
    const take = (view, length)=>{
        const inner = length >= HEAD + 4 ? view.getUint32(8, true) : -1;
        if (inner < 0 || HEAD + inner + 4 !== length
            || checksumOf(view, 0, HEAD + inner) !== view.getUint32(HEAD + inner, true))
        {
            bad++;
            return true;
        }
        writers[next - start] = view.getUint32(0, true);
        counts[next - start] = view.getUint32(4, true);
        return true;
    };
    let idle = 0;
    for (;;)
    {
        const end = Atomics.load(finished, 0) === 1;
        if (next !== journal.written() && journal.read(next, take) !== undefined)
        {
            accepted++;
            next++;
            idle = 0;
            continue;
        }
        const oldest = journal.oldest();
        if (((oldest - next) | 0) > 0)
        {
            // Lapped: the records between are lost, counted one by one.
            lost += oldest - next;
            next = oldest;
            continue;
        }
        // Not done yet: wait for it here, never pass it. Once the writers have
        // ended, a record still not done after a while was dropped for good.
        if (end && (next === journal.written() || ++idle > 1000))
        {
            break;
        }
    }
    return { start, end: next, accepted, lost, bad, writers, counts };
}

const roles = /** @type {Record<string, (data: any) => object>} */ (/** @type {unknown} */ (
    { writer, reader, endless }));
parentPort?.postMessage(roles[workerData.role](workerData));
