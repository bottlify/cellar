/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread that works on every primitive opened with its identity - pages
 * taken and given, quiet sections, journal commits, lends and claims - until
 * it is terminated (`identity.itest.js`). Said gone while it runs, it is a
 * zombie: it goes on trying, and counts what was refused (`Fenced`) and what
 * went through though its fence was already down before the call.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { Fenced, lockOwned, openIdentities, unlockOwned } from './identity.js';
import { openPages } from './pages.js';
import { openQuiet } from './quiet.js';
import { openJournal } from './journal.js';
import { openLender } from './lending.js';
import { openSpace } from './frames-space.fixture.js';
import { placeOf } from './frame-table.js';

/** The loop of a zombie: calls made, refused, and let through though fenced before. @param {import('./identity.js').Identity} identity @param {(() => unknown)[]} work @param {Int32Array} words */
const run = (identity, work, words)=>{
    for (let n = 0; ; n++)
    {
        const fenced = identity.fenced();
        Atomics.add(words, 0, 1);
        try
        {
            work[n % work.length]();
            if (fenced)
            {
                Atomics.add(words, 2, 1);
            }
        }
        catch (e){
            if (!(e instanceof Fenced))
            {
                throw e;
            }
            Atomics.add(words, 1, 1);
        }
    }
};

/** The frames: map, write through the table inside a section, unmap, as a region runs. */
function onFrames(){
    // The frames: map, write through the table, unmap, as a region runs.
    const { memory, frames, ram, words } = workerData;
    const s = openSpace(memory, frames, ram, null);
    parentPort?.postMessage({ id: s.identity.id });
    const slot = s.quiet.join();
    let k = 0;
    run(s.identity, [
        ()=>{
            const frame = (k++ % frames);
            if (s.space.map(frame * 65536, 65536) === 'ok')
            {
                s.quiet.enter(slot);
                const at = placeOf(s.table, frame * 65536);
                if (at >= 0)
                {
                    new Uint8Array(memory.buffer)[at] = frame;
                }
                s.quiet.leave(slot);
            }
        },
        ()=>{
            s.space.unmap(((k + 3) % frames) * 65536, 65536);
            s.space.settle();
        },
    ], words);
}

/** Every other primitive: pages, quiet, a journal of many writers, a lending's lender. */
function onAll(){
    const { ids, pagesMemory, count, quietMemory, journal: journalMemory, lending, from,
        words } = workerData;
    const identity = openIdentities(ids).join();
    const pages = openPages({ memory: pagesMemory, at: 0, first: 1, count, identity });
    const quiet = openQuiet({ memory: quietMemory, at: 0, slots: ids.count, identity });
    const journal = openJournal(journalMemory, { identity });
    const lender = openLender(lending, {}, { identity });
    const slot = quiet.join();
    parentPort?.postMessage({ id: identity.id });

    // words: 0 calls made, 1 refused (Fenced), 2 went through though fenced before.
    /** @type {(() => unknown)[]} */
    const work = [
        ()=>{
            const one = pages.take();
            if (one !== null)
            {
                pages.give(one.page);
            }
        },
        ()=>{
            quiet.enter(slot);
            quiet.leave(slot);
        },
        ()=>{
            journal.draft(8).setUint32(0, 7, true);
            journal.commit();
        },
        ()=>{
            // Nobody reads: a claim whose copy finds no room answers, as a wait would
            // last its limit.
            if (lender.lend(from, 64) >= 0)
            {
                lender.claim(from, 64, { wait: false });
            }
        },
    ];
    run(identity, work, words);
}

/**
 * An owned lock taken `times` times, a count in the word after it added to by a
 * plain load and store inside (two holders at once lose an add); then, with
 * `hold`, once word 2 says so, taken and kept for good, as a thread that died
 * holding it.
 */
function onLock(){
    const { ids, words, times, hold } = workerData;
    const identity = openIdentities(ids).join();
    parentPort?.postMessage({ id: identity.id });
    for (let n = 0; n < times; n++)
    {
        lockOwned(words, 0, identity, null, 'a lock');
        words[1] = words[1] + 1;
        unlockOwned(words, 0, identity);
    }
    if (hold)
    {
        parentPort?.postMessage({ counted: true });
        Atomics.wait(words, 2, 0);
        lockOwned(words, 0, identity, null, 'a lock');
    }
    parentPort?.postMessage({ done: true });
}

if (workerData.role === 'frames')
{
    onFrames();
}
else if (workerData.role === 'lock')
{
    onLock();
}
else
{
    onAll();
}
