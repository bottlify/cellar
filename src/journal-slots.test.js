/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A journal of many writers, a record a slot, one step at a time: a record
 * claimed and stamped, a writer that laps a slot while a reader copies it, a
 * writer stopped between any two of its steps, and two writers a lap apart on
 * one slot - who has it, and how the other's record is said lost.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { createJournalMemory, openJournal } from './journal.js';
import { Fenced } from './identity.js';
import { tableOf } from './identity.fixture.js';

/** @typedef {import('./journal.js').SlotJournal} SlotJournal */

const STOPPED = new Error('stopped');

/** Each opening's identity, by the opening. @type {WeakMap<object, number>} */
const idOf = new WeakMap();

/**
 * A journal of 8 writers; `open` answers an opening as a thread of its own, an
 * identity of the journal's table (`idOf`).
 *
 * @param {number} slots @param {boolean} [shared]
 */
const journalOf = (slots, shared = true)=>{
    const memory = createJournalMemory({ writers: 8, records: slots, slotBytes: 16, shared });
    // Its writers stop for good: a repair waits 5 ms for one, not a second.
    const table = tableOf(8, 5);
    const open = ()=>{
        const identity = table.join();
        const journal = /** @type {SlotJournal} */ (openJournal(memory, { identity }));
        idOf.set(journal, identity.id);
        return journal;
    };
    return { memory, open, table };
};

/** @param {object} journal */
const id = journal=>/** @type {number} */ (idOf.get(journal));

/** Commits a record of one word, `value`. @param {ReturnType<typeof openJournal>} journal @param {number} value */
const put = (journal, value)=>{
    journal.draft(4).setUint32(0, value, true);
    return journal.commit();
};

/** The word of record `sequence`, or undefined. @param {ReturnType<typeof openJournal>} journal @param {number} sequence */
const get = (journal, sequence)=>journal.read(sequence, view=>view.getUint32(0, true));

/**
 * Runs `work` with every atomic step on `buffer` counted; at step `at` (from
 * 1), `step` is asked what to do: 'stop' throws before the step (a thread
 * ended there), 'before' runs `inject` and then the step, 'after' the step
 * and then `inject`.
 *
 * @param {ArrayBufferLike} buffer @param {number} at
 * @param {'stop' | 'before' | 'after'} how @param {() => void} inject @param {() => void} work
 * @returns {number} the steps `work` took
 */
function atStep(buffer, at, how, inject, work){
    const names = /** @type {const} */ (['load', 'store', 'add', 'compareExchange']);
    const real = Object.fromEntries(names.map(name=>[name, /** @type {any} */ (Atomics)[name]]));
    let steps = 0;
    let inside = false;
    for (const name of names)
    {
        /** @type {any} */ (Atomics)[name] = (/** @type {any[]} */ ...args)=>{
            if (inside || args[0].buffer !== buffer || ++steps !== at)
            {
                return real[name](...args);
            }
            if (how === 'stop')
            {
                throw STOPPED;
            }
            inside = true;
            try
            {
                if (how === 'before')
                {
                    inject();
                    return real[name](...args);
                }
                const answer = real[name](...args);
                inject();
                return answer;
            }
            finally
            {
                inside = false;
            }
        };
    }
    try
    {
        work();
    }
    catch (e){
        if (e !== STOPPED)
        {
            throw e;
        }
    }
    finally
    {
        Object.assign(Atomics, real);
    }
    return steps;
}

test('records from many openings, in slots: read by sequence until their slots are taken again',
    ()=>{
        for (const shared of [true, false])
        {
            const { open } = journalOf(4, shared);
            const one = open();
            const two = open();
            const reader = open();
            assert.equal(reader.records, 4);
            assert.equal(reader.maxRecord, 16);
            assert.throws(()=>one.draft(17), RangeError);
            for (let n = 0; n < 6; n++)
            {
                assert.equal(put(n % 2 === 0 ? one : two, 100 + n), n);
            }
            assert.equal(reader.written(), 6);
            assert.equal(reader.oldest(), 2);
            assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map(sequence=>get(reader, sequence)),
                [undefined, undefined, 102, 103, 104, 105, undefined]);
        }
        {
            const { open } = journalOf(4);
            const fresh = open();
            assert.deepEqual([0, 1, -1 >>> 0, -4 >>> 0].map(sequence=>get(fresh, sequence)),
                [undefined, undefined, undefined, undefined],
                'nothing claimed: no slot\'s first stamp is taken for a record');
        }
        const laterMemory = createJournalMemory({ writers: 1, records: 3, slotBytes: 5,
            first: 0xfffffffe });
        const reading = openJournal(laterMemory);
        assert.throws(()=>put(reading, 1), /with an identity/, 'a writer has an identity');
        const later = /** @type {SlotJournal} */ (openJournal(laterMemory,
            { identity: tableOf(1).join() }));
        assert.equal(later.records, 4, 'slots: a power of two');
        assert.equal(later.maxRecord, 8, 'a slot keeps a multiple of 8');
        assert.equal(put(later, 1), 0xfffffffe);
        assert.equal(put(later, 2), 0xffffffff);
        assert.equal(put(later, 3), 0, 'sequences wrap at 2^32');
        assert.equal(get(later, 0xffffffff), 2);
        assert.equal(later.oldest(), 0xfffffffe);
        assert.throws(()=>createJournalMemory({ writers: 2, records: 4, slotBytes: 8,
            bytes: 64 }), /slotBytes/);
        assert.throws(()=>createJournalMemory({ slotBytes: 8 }), /many writers/);
        assert.throws(()=>createJournalMemory({ writers: 2, records: 4 }), /slots of/);
        assert.throws(()=>createJournalMemory({ writers: 0, records: 4, slotBytes: 8 }), /writers/);
        // The journal's own table of writers: `writers` places, each joined by a
        // writer's identity, whatever its place in the identities' table.
        const memory = createJournalMemory({ writers: 2, records: 4, slotBytes: 8 });
        const table = tableOf(64);
        for (let n = 0; n < 40; n++)
        {
            table.join();
        }
        const [one, two, three] = [table.join(), table.join(), table.join()];
        const a = /** @type {SlotJournal} */ (openJournal(memory, { identity: one }));
        const b = /** @type {SlotJournal} */ (openJournal(memory, { identity: two }));
        assert.throws(()=>openJournal(memory, { identity: three }), /all 2 writers' places/);
        put(b, 1);
        assert.equal(a.gone(two.id), false, 'b at work on nothing: nothing said lost');
        assert.throws(()=>put(b, 2), Fenced, 'b, said gone, commits no more');
        assert.throws(()=>a.gone(one.id), /no other writer/);
        // b's place, its identity said gone to the end, is the next writer's.
        table.gone(two.id);
        const c = /** @type {SlotJournal} */ (openJournal(memory, { identity: three }));
        put(c, 3);
        // A writer closed gives its place back at once.
        c.close();
        put(/** @type {SlotJournal} */ (openJournal(memory, { identity: table.join() })), 4);
    });

test('a writer lapping a slot while a reader copies it: the reader\'s check fails', ()=>{
    for (const finish of [true, false])
    {
        const { memory, open } = journalOf(2);
        const writer = open();
        const reader = open();
        put(writer, 7);
        put(writer, 8);
        const lapping = open();
        // Just after the reader found record 0 done, before it copies: a writer
        // laps its slot, whole or stopped before its stamp.
        let got;
        atStep(memory.buffer, 1, 'after', ()=>{
            if (finish)
            {
                put(lapping, 9);
            }
            else
            {
                atStep(memory.buffer, 4, 'stop', ()=>{}, ()=>put(lapping, 9));
            }
        }, ()=>{
            got = get(reader, 0);
        });
        assert.equal(got, undefined, `the writer ${finish ? 'done' : 'at work'}: not handed on`);
        assert.equal(reader.oldest(), 1, 'record 0 said lost');
    }
});

test('a writer stopped after each of its steps: a reader hands on only whole records, waits for'
    + ' one claimed and not done; said gone, a slot it left at work is said lost and taken by'
    + ' the next lap, nothing lost after', ()=>{
    // Its atomic steps: the claim, the mark, the mark loaded again, the stamp,
    // the load of the count of waits for a record (`ringWaited`). (Its word in
    // the table is set and cleared by plain stores between.)
    for (let stop = 1; ; stop++)
    {
        const { memory, open } = journalOf(4);
        const others = open();
        const reader = open();
        for (let n = 0; n < 4; n++)
        {
            put(others, n);
        }
        // Record 4 goes in record 0's slot; its writer ends at step `stop`.
        const dying = open();
        const steps = atStep(memory.buffer, stop, 'stop', ()=>{}, ()=>put(dying, 444));
        if (steps < stop)
        {
            // It made every step: done.
            assert.equal(get(reader, 4), 444);
            assert.equal(stop, 6, 'five atomic steps a record');
            break;
        }
        if (stop === 5)
        {
            // Stopped where it would ring a wait, its record stamped: done.
            assert.equal(get(reader, 4), 444, 'stopped after its stamp: handed on');
            continue;
        }
        const claimed = reader.written() === 5;
        const atWork = stop === 3 || stop === 4;
        assert.equal(get(reader, 0), stop <= 1 ? 0 : undefined,
            `step ${stop}: record 0 handed on until record 4 is claimed`);
        assert.equal(get(reader, 4), undefined, `step ${stop}: record 4 done only once stamped`);
        if (claimed)
        {
            assert.equal(reader.lost(4), false, `step ${stop}: record 4 waited for, not passed`);
        }
        // Its owner says it gone: a slot it left at work is said lost at once.
        assert.equal(reader.gone(id(dying)), atWork, `step ${stop}: a slot left at work`);
        assert.throws(()=>put(dying, 1), Fenced, `step ${stop}: the dying commits no more`);
        assert.equal(reader.lost(4), atWork, `step ${stop}: record 4 said lost where at work`);
        // The others go on, two laps: nothing dropped, every record read.
        for (let n = claimed ? 5 : 4; n < 13; n++)
        {
            assert.equal(put(others, n), n, `step ${stop}: record ${n} not dropped`);
        }
        for (let sequence = 9; sequence < 13; sequence++)
        {
            assert.equal(get(reader, sequence), sequence, `step ${stop}: record ${sequence} read`);
            assert.equal(reader.lost(sequence), false);
        }
    }
});

test('a writer gone after its stamp, its word not yet cleared: nothing undone', ()=>{
    const { memory, open } = journalOf(4);
    const writer = open();
    const reader = open();
    assert.equal(put(writer, 5), 0);
    // Its word as it was between the stamp and the clear: the stamp it marked
    // under (index 0, at work). The table's first word lies past 16 control words.
    new Int32Array(memory.buffer)[16 + 32 * ((id(writer) & 0xfff) - 1)] = 1;
    assert.equal(reader.gone(id(writer)), false, 'the slot is stamped done');
    assert.equal(get(reader, 0), 5);
    assert.equal(reader.lost(0), false);
});

test('two writers a lap apart on one slot: the one that marks it first has it, the other\'s'
    + ' record is dropped and said lost', ()=>{
    // The later writer first: the earlier one, slow between its claim and its
    // mark, finds a record a lap on and drops its own.
    {
        const { memory, open } = journalOf(2);
        const slow = open();
        const fast = open();
        const reader = open();
        let late = 0;
        let answer = 0;
        atStep(memory.buffer, 2, 'before', ()=>{
            put(fast, 1);
            late = put(fast, 2);
        }, ()=>{
            answer = put(slow, 0);
        });
        assert.deepEqual([answer, late], [-1, 2], 'record 0 dropped, record 2 in the slot');
        assert.equal(get(reader, 2), 2);
        assert.equal(reader.oldest(), 1, 'record 0 said lost');
    }
    // The earlier writer at work: the later one drops its own.
    {
        const { memory, open } = journalOf(2);
        const slow = open();
        const fast = open();
        const reader = open();
        let late = 0;
        let answer = 0;
        atStep(memory.buffer, 3, 'before', ()=>{
            put(fast, 1);
            late = put(fast, 2);
        }, ()=>{
            answer = put(slow, 0);
        });
        assert.deepEqual([answer, late], [0, -1], 'record 0 in the slot, record 2 dropped');
        assert.equal(get(reader, 0), undefined, 'record 0 is past the oldest: lost, though whole');
        assert.equal(reader.oldest(), 1);
        assert.equal(get(reader, 2), undefined, 'record 2 not there');
        assert.equal(put(fast, 3), 3);
        assert.equal(put(fast, 4), 4, 'the slot taken again from record 0');
        assert.equal(reader.oldest(), 3, 'record 2 said lost once 4 is claimed');
        assert.equal(get(reader, 4), 4);
    }
});
