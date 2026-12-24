/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A wait for a record on the journal's doorbell, both layouts: answered once the
 * record is committed or lost, false where the time runs out; a commit between
 * the wait's look and its sleep wakes it, and a commit with no wait counted
 * rings nothing. Across threads, a reader asleep is woken by a writer's commit.
 */

import { asOnAPage, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { CannotWait } from './bell.js';
import { createJournalMemory, openJournal } from './journal.js';
import { tableOf } from './identity.fixture.js';

/** The doorbell's words in the journal's control words: its count, then its waits. */
const RUNG = 11;
const SLEEPS = 12;

/**
 * A journal of either layout and a writer of it: `write()` commits a record of 8
 * bytes and answers its sequence.
 *
 * @param {'one' | 'many'} layout @param {boolean} [shared]
 */
const journalOf = (layout, shared = true)=>{
    const memory = layout === 'one' ? createJournalMemory({ records: 16, bytes: 1024, shared })
        : createJournalMemory({ writers: 2, records: 16, slotBytes: 8, shared });
    const writer = layout === 'one' ? openJournal(memory)
        : openJournal(memory, { identity: tableOf(4, 5).join() });
    return {
        memory, writer,
        reader: openJournal(memory),
        words: new Int32Array(memory.buffer, memory.at ?? 0, 16),
        write: ()=>{
            writer.draft(8).setUint32(0, 7, true);
            return writer.commit();
        },
    };
};

for (const layout of /** @type {const} */ (['one', 'many']))
{
    const writers = layout === 'one' ? 'one writer' : 'many writers';
    test(`${writers}: a wait for a record answers once it is committed, at once where it is,`
        + ' false where the time runs out', async()=>{
        const { reader, write, words } = journalOf(layout);
        assert.equal(write(), 0);
        assert.equal(reader.waitFor(0, 0), true, 'there already: no wait');
        const before = performance.now();
        assert.equal(reader.waitFor(1, 40), false);
        assert.ok(performance.now() - before >= 39, 'waited its time');
        assert.equal(await reader.waitForAsync(1, 20), false);
        let answered = false;
        const waiting = reader.waitForAsync(2, 5000).then(found=>{
            answered = true;
            return found;
        });
        await new Promise(resolve=>setTimeout(resolve, 20));
        assert.equal(write(), 1);
        await new Promise(resolve=>setTimeout(resolve, 20));
        assert.equal(answered, false, 'another record: looked again, not there');
        const since = performance.now();
        setTimeout(write, 20);
        assert.equal(await waiting, true);
        assert.ok(performance.now() - since < 2000, 'woken by the commit');
        assert.deepEqual([Atomics.load(words, SLEEPS)], [0], 'every wait off the count');
        // A record lost to a lap: the wait for it is over.
        for (let n = 0; n < 40; n++)
        {
            write();
        }
        assert.equal(reader.lost(0), true);
        assert.equal(reader.waitFor(0, 5000), true);
        assert.throws(()=>reader.waitFor(-1, 10), RangeError);
    });

    test(`${writers}: a commit between a wait's look and its sleep wakes it - the wait is`
        + ' counted before it looks - and a commit with no wait counted rings nothing', ()=>{
        const { reader, write, words } = journalOf(layout);
        const rung = Atomics.load(words, RUNG);
        write();
        assert.equal(Atomics.load(words, RUNG), rung, 'nobody waits: the doorbell stays');
        const arrived = /** @type {any} */ (reader).arrived;
        let looks = 0;
        /** @type {any} */ (reader).arrived = (/** @type {number} */ sequence)=>{
            const there = arrived.call(reader, sequence);
            // Its first look counted, after the one before it counts itself.
            if (++looks === 2)
            {
                write();
            }
            return there;
        };
        const started = performance.now();
        assert.equal(reader.waitFor(1, 3000), true);
        assert.ok(performance.now() - started < 1000, 'woken by the commit, not its time');
        assert.equal(Atomics.load(words, RUNG), rung + 1, 'the counted wait rang it');
        assert.equal(Atomics.load(words, SLEEPS), 0, 'the count let go of');
    });

    test(`${writers}: on a thread that may not block a wait for a record throws, naming`
        + ' waitForAsync, and counts nothing; over memory of one thread\'s too', async()=>{
        const { reader, write, words } = journalOf(layout);
        assert.throws(()=>asOnAPage(()=>reader.waitFor(0, 5000)), (/** @type {any} */ e)=>e
            instanceof CannotWait && e.message === 'journal: a wait for a record: this thread may'
            + ' not block (a page\'s own thread); use `waitForAsync`');
        assert.equal(Atomics.load(words, SLEEPS), 0);
        await asOnAPage(async()=>{
            setTimeout(write, 20);
            assert.equal(await reader.waitForAsync(0, 5000), true);
        });
        const own = journalOf(layout, false);
        assert.throws(()=>own.reader.waitFor(0, 5000), (/** @type {any} */ e)=>e
            instanceof CannotWait && /its memory is not shared/.test(e.message));
        setTimeout(own.write, 20);
        assert.equal(await own.reader.waitForAsync(0, 5000), true);
    });
}

test('a reader asleep on another thread is woken by the writer\'s commit', { timeout: 30_000 },
    async()=>{
        const memory = createJournalMemory({ records: 16, bytes: 1024 });
        const reader = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData.url).then(({ openJournal })=>{
            const journal = openJournal(workerData.memory);
            parentPort.postMessage('waiting');
            const found = journal.waitFor(0, 10_000);
            parentPort.postMessage({ found, at: performance.timeOrigin + performance.now() });
        });`, { eval: true, workerData: { url: new URL('./journal.js', import.meta.url).href,
            memory } });
        const said = /** @type {any[]} */ ([]);
        /** @type {() => void} */
        let heard = ()=>{};
        reader.on('message', message=>{
            said.push(message);
            heard();
        });
        const next = ()=>new Promise(resolve=>{
            heard = ()=>resolve(undefined);
        });
        await next();
        // Asleep on the doorbell before the commit.
        await new Promise(resolve=>setTimeout(resolve, 100));
        const writer = openJournal(memory);
        writer.draft(8);
        const committed = performance.timeOrigin + performance.now();
        writer.commit();
        await next();
        await reader.terminate();
        assert.equal(said[1].found, true);
        assert.ok(said[1].at - committed < 2000, 'woken by the commit, not its time');
    });

for (const [layout, before] of /** @type {const} */ ([['one', 0], ['one', 1], ['many', 0],
    ['many', 1]]))
{
    test(`${layout === 'one' ? 'one writer' : 'many writers'}, ${before} records before: a wait`
        + ' counted just after the writer loaded the count of waits, and looking before the'
        + ' commit, finds the record begun and looks again soon: no ring comes for it',
    { timeout: 30_000 }, async()=>{
        const memory = layout === 'one' ? createJournalMemory({ records: 16, bytes: 1024 })
            : createJournalMemory({ writers: 2, records: 16, slotBytes: 8 });
        const go = new Int32Array(new SharedArrayBuffer(4));
        const reader = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData.url).then(({ openJournal })=>{
            const journal = openJournal(workerData.memory);
            Atomics.wait(workerData.go, 0, 0);
            const found = journal.waitFor(workerData.before, 10_000);
            parentPort.postMessage({ found, at: performance.timeOrigin + performance.now() });
        });`, { eval: true, workerData: { url: new URL('./journal.js', import.meta.url).href,
            memory, go, before } });
        const answer = new Promise((resolve, reject)=>{
            reader.once('message', resolve);
            reader.once('error', reject);
        });
        await new Promise(resolve=>setTimeout(resolve, 100));
        const writer = layout === 'one' ? openJournal(memory)
            : openJournal(memory, { identity: tableOf(4, 5).join() });
        // Records before it: the end of the records committed is past the start.
        for (let n = 0; n < before; n++)
        {
            writer.draft(8);
            writer.commit();
        }
        const words = new Int32Array(memory.buffer, memory.at ?? 0, 16);
        const load = Atomics.load;
        // At the writer's load of the count of waits: none counted yet. Then the
        // wait counts itself and looks while the record is begun, before the commit.
        /** @type {any} */ (Atomics).load = (/** @type {Int32Array} */ array, /** @type {number} */ index)=>{
            const got = load(array, index);
            if (array.buffer === memory.buffer && index === SLEEPS && got === 0)
            {
                Atomics.load = load;
                Atomics.store(go, 0, 1);
                Atomics.notify(go, 0);
                while (load(words, SLEEPS) === 0)
                {
                    // Until the wait is counted.
                }
                const until = performance.now() + 50;
                while (performance.now() < until)
                {
                    // Its look made, asleep.
                }
            }
            return got;
        };
        writer.draft(8);
        const committed = performance.timeOrigin + performance.now();
        try
        {
            writer.commit();
        }
        finally
        {
            Atomics.load = load;
        }
        const said = /** @type {any} */ (await answer);
        await reader.terminate();
        assert.equal(said.found, true);
        assert.ok(said.at - committed < 2000, `looked again, not slept its time: ${said.at
            - committed} ms`);
    });
}

for (const layout of ['one writer', 'many writers'])
{
    test(`${layout}: a record committed between a wait's two looks, its writer having counted no`
        + ' wait, is found at once', async()=>{
        const memory = layout === 'one writer' ? createJournalMemory({ records: 16, bytes: 1024 })
            : createJournalMemory({ writers: 2, records: 16, slotBytes: 8 });
        const writer = layout === 'one writer' ? openJournal(memory)
            : openJournal(memory, { identity: tableOf(4, 5).join() });
        const all = new Int32Array(memory.buffer);
        const { load } = Atomics;
        // The memory as it was at the writer's load of the count of waits, its record begun.
        let begun = all.slice();
        /** @param {Int32Array} words @param {number} index */
        const noting = (words, index)=>{
            if (words.buffer === memory.buffer && index === SLEEPS)
            {
                begun = all.slice();
            }
            return load(words, index);
        };
        Atomics.load = /** @type {any} */ (noting);
        try
        {
            writer.draft(8);
            writer.commit();
        }
        finally
        {
            Atomics.load = load;
        }
        const committed = all.slice();
        for (const how of ['waitFor', 'waitForAsync'])
        {
            all.set(begun);
            const looker = openJournal(memory);
            let looks = 0;
            for (const look of ['arrived', 'inFlight'])
            {
                const was = /** @type {any} */ (looker)[look];
                /** @type {any} */ (looker)[look] = (/** @type {number} */ sequence)=>{
                    const said = was.call(looker, sequence);
                    // The first look is before the wait is counted, the second its first after.
                    if (++looks === 2)
                    {
                        const counted = all[SLEEPS];
                        all.set(committed);
                        all[SLEEPS] = counted;
                    }
                    return said;
                };
            }
            const started = performance.now();
            assert.equal(await /** @type {any} */ (looker)[how](0, 1000), true, how);
            const ms = performance.now() - started;
            assert.ok(looks > 2 && ms < 500, `${how}: ${ms.toFixed(0)} ms`);
        }
    });
}

test('a journal of 1.4.3\'s layout is refused: its writer rings no doorbell', ()=>{
    for (const memory of [createJournalMemory({ records: 4 }),
        createJournalMemory({ writers: 1, records: 4, slotBytes: 8 })])
    {
        const words = new Int32Array(memory.buffer, 0, 1);
        words[0] = words[0] === 4 ? 3 : 0x4a4d5701;
        assert.throws(()=>openJournal(memory), /not a journal of this layout/);
    }
});

test('a wait for a record across the wrap of sequences at 2^32, for either layout', ()=>{
    for (const memory of [createJournalMemory({ records: 16, bytes: 1024, first: 0xfffffffe }),
        createJournalMemory({ writers: 1, records: 16, slotBytes: 8, first: 0xfffffffe })])
    {
        const writer = openJournal(memory, { identity: tableOf(2, 5).join() });
        const reader = openJournal(memory);
        for (let n = 0; n < 3; n++)
        {
            writer.draft(8);
            writer.commit();
        }
        assert.equal(reader.written(), 1);
        assert.equal(reader.waitFor(0xffffffff, 1000), true, 'before the wrap');
        assert.equal(reader.waitFor(0, 1000), true);
        assert.equal(reader.waitFor(1, 20), false, 'not yet');
    }
});

test('many writers: a record claimed and not yet stamped is waited for, not taken as there',
    ()=>{
        const { reader, write, words } = journalOf('many');
        assert.equal(write(), 0);
        // A writer between its claim and its stamp: the claim counted, its slot not done.
        Atomics.add(words, 9, 1);
        assert.equal(reader.written(), 2);
        assert.equal(reader.waitFor(1, 30), false);
        assert.equal(reader.read(1, ()=>true), undefined);
    });
