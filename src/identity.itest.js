/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A real zombie: a worker works on every primitive with its identity - the
 * pages, quiet, a journal of many writers, a lending - and is said gone while
 * it runs, then left running a while, then terminated. Nothing it did after
 * its fence went through, and every primitive is whole after.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { LockHeld, identitiesBytes, lockOwned, openIdentities, unlockOwned } from './identity.js';
import { openPages } from './pages.js';
import { openQuiet, quietBytes } from './quiet.js';
import { createJournalMemory, openJournal } from './journal.js';
import { createLendingMemory, lendingBytes, openBorrower } from './lending.js';
import { createArena } from './arena.js';
import { closeTable, memoryFor, openSpace, problemsOf } from './frames-space.fixture.js';

const WORKER = new URL('./identity.worker.fixture.js', import.meta.url);

/**
 * Waits until `words[index]` has moved `more` past `from`: progress, not time,
 * as a starved worker may not run at all for a while. 10 s at most, then it
 * fails, saying what was seen.
 *
 * @param {Int32Array} words @param {number} index @param {number} from
 * @param {number} more @param {string} said
 * @param {() => Error | undefined} [failed]  what the worker threw, ending the wait
 */
const progressed = async(words, index, from, more, said, failed = ()=>undefined)=>{
    const until = performance.now() + 10_000;
    while (Atomics.load(words, index) - from < more)
    {
        if (performance.now() > until || failed() !== undefined)
        {
            throw new Error(`${said}: word ${index} moved ${Atomics.load(words, index) - from}`
                + ` in 10 s, not ${more}; the worker ${failed() ?? 'threw nothing'}`);
        }
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
};

test('a worker said gone while it works is refused from then on, and every primitive is whole',
    { timeout: 40_000 }, async()=>{
        for (let round = 0; round < 3; round++)
        {
            const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 4 })), at: 0,
                count: 4 };
            const table = openIdentities(ids);
            const host = table.join();
            const count = 16;
            const pagesMemory = new WebAssembly.Memory({ initial: count + 1, maximum: count + 1,
                shared: true });
            const pages = openPages({ memory: pagesMemory, at: 0, first: 1, count,
                identity: host });
            const quietMemory = new SharedArrayBuffer(quietBytes({ slots: 4 }));
            const quiet = openQuiet({ memory: quietMemory, at: 0, slots: 4, identity: host });
            const journalMemory = createJournalMemory({ writers: 4, records: 16, slotBytes: 16 });
            const journal = openJournal(journalMemory, { identity: host });
            const arena = createArena({ bytes: 1 << 20, most: 1 << 22 });
            const lending = createLendingMemory({ memory: arena.memory,
                at: arena.take(lendingBytes({ slots: 16, stash: 4096 }), 64), slots: 16,
                stash: 4096 });
            const borrower = openBorrower(lending, {}, { identity: host });
            const from = arena.take(4096, 64);
            const words = new Int32Array(new SharedArrayBuffer(12));
            const worker = new Worker(WORKER, { workerData: { ids, pagesMemory, count,
                quietMemory, journal: journalMemory, lending, from, words } });
            /** @type {Error | undefined} */
            let failed;
            worker.on('error', e=>{
                failed = e;
            });
            const { id } = /** @type {{ id: number }} */ (await new Promise(resolve=>{
                worker.once('message', resolve);
            }));
            // Working: a thousand calls and more, then the host's word as soon as it
            // decides, the worker still running.
            await progressed(words, 0, 0, 1000 * (round + 1), `round ${round}, before`,
                ()=>failed);
            const started = performance.now();
            assert.equal(table.gone(id), true);
            const goneMs = performance.now() - started;
            const before = Atomics.load(words, 1);
            // Run on as a zombie: twenty calls past its fence.
            await progressed(words, 0, Atomics.load(words, 0), 20, `round ${round}, a zombie`,
                ()=>failed);
            const refused = Atomics.load(words, 1) - before;
            await worker.terminate();
            // Said again: anything the zombie did in the call it was inside is mended.
            table.gone(id);
            const said = `round ${round}`;
            assert.equal(failed, undefined, `${said}: the zombie threw what is not Fenced`);
            assert.ok(refused > 0, `${said}: the zombie was refused`);
            assert.equal(Atomics.load(words, 2), 0, `${said}: nothing went through once fenced`);
            // Whole: every page free and takeable; quiet passes; the journal and the
            // lending take on.
            assert.equal(pages.free(), count, `${said}: every page free`);
            for (let k = 0; k < count; k++)
            {
                assert.notEqual(pages.take(), null, `${said}: page ${k}`);
            }
            assert.equal(quiet.passed(quiet.ticket()), true, `${said}: no section held`);
            for (let n = 0; n < 40; n++)
            {
                journal.draft(4).setUint32(0, n, true);
                assert.notEqual(journal.commit(), -1, `${said}: record ${n} dropped`);
            }
            assert.equal(borrower.figures().outstanding, 0, `${said}: every lend given back`);
            assert.equal(borrower.figures().stashFree, 4096, `${said}: the stash free`);
            console.log(`${said}: ${Atomics.load(words, 0)} calls, gone in ${goneMs.toFixed(1)}`
                + ` ms, ${refused} refused as a zombie`);
        }
    });

test('a worker said gone while it maps, writes and unmaps frames: refused from then on, the'
    + ' space whole', { timeout: 40_000 }, async()=>{
    for (let round = 0; round < 3; round++)
    {
        const frames = 8;
        const ram = 8;
        const memory = memoryFor(frames, ram);
        // The host's opening, with the bound a live host keeps.
        const s = openSpace(memory, frames, ram, null, { boundMs: 1000 });
        closeTable(s.table);
        const host = { ...s,
            taken: ()=>s.pages.count - s.pages.free() - s.space.figures().statePages };
        const words = new Int32Array(new SharedArrayBuffer(12));
        const worker = new Worker(WORKER, { workerData: { role: 'frames', memory, frames, ram,
            words } });
        /** @type {Error | undefined} */
        let failed;
        worker.on('error', e=>{
            failed = e;
        });
        const { id } = /** @type {{ id: number }} */ (await new Promise(resolve=>{
            worker.once('message', resolve);
        }));
        await progressed(words, 0, 0, 200 * (round + 1), `round ${round}, before`,
            ()=>failed);
        assert.equal(s.identities.gone(id), true);
        const before = Atomics.load(words, 1);
        await progressed(words, 0, Atomics.load(words, 0), 20, `round ${round}, a zombie`,
            ()=>failed);
        const refused = Atomics.load(words, 1) - before;
        await worker.terminate();
        s.identities.gone(id);
        const said = `round ${round}`;
        assert.equal(failed, undefined, `${said}: the zombie threw what is not Fenced`);
        assert.ok(refused > 0, `${said}: the zombie was refused`);
        assert.equal(Atomics.load(words, 2), 0, `${said}: nothing went through once fenced`);
        assert.deepEqual(problemsOf(host), [], `${said}: the space whole`);
        assert.equal(s.space.unmap(0, frames * 65536), true, `${said}: all unmapped`);
        assert.deepEqual(problemsOf(host), [], `${said}: whole after`);
        assert.equal(host.taken(), 0, `${said}: every page given back`);
        console.log(`${said}: ${Atomics.load(words, 0)} calls, ${refused} refused as a zombie`);
    }
});

test('two threads contend for an owned lock: one holder at a time; one that died holding it is'
    + ' LockHeld past the bound, and repaired once said gone', { timeout: 40_000 }, async()=>{
    const ids = { memory: new SharedArrayBuffer(identitiesBytes({ count: 4 })), at: 0, count: 4 };
    const table = openIdentities(ids);
    const host = table.join();
    const words = new Int32Array(new SharedArrayBuffer(12));
    const times = 200_000;
    const worker = new Worker(WORKER, { workerData: { role: 'lock', ids, words, times,
        hold: true } });
    /** @param {string} what */
    const said = what=>new Promise((resolve, reject)=>{
        worker.on('message', message=>message[what] && resolve(undefined));
        worker.once('error', reject);
    });
    const counted = said('counted');
    const done = said('done');
    const { id } = /** @type {{ id: number }} */ (await new Promise(resolve=>{
        worker.once('message', resolve);
    }));
    for (let n = 0; n < times; n++)
    {
        lockOwned(words, 0, host, null, 'a lock');
        words[1] = words[1] + 1;
        unlockOwned(words, 0, host);
    }
    await counted;
    assert.equal(words[1], 2 * times, 'no add lost: one holder at a time');
    Atomics.store(words, 2, 1);
    Atomics.notify(words, 2);
    await done;
    assert.equal(Atomics.load(words, 0), id, 'the worker holds it for good');
    const started = performance.now();
    assert.throws(()=>lockOwned(words, 0, host, null, 'a lock'), LockHeld);
    const waited = performance.now() - started;
    assert.ok(waited >= 1000 && waited < 5000, `LockHeld after ${waited.toFixed(0)} ms`);
    await worker.terminate();
    table.gone(id);
    lockOwned(words, 0, host, null, 'a lock');
    assert.equal(Atomics.load(words, 0), host.id, 'repaired on the way, taken');
});
