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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJournalMemory, openJournal } from './journal.js';

const STOPPED = new Error('stopped');

/** @param {number} slots @param {boolean} [shared] */
const journalOf = (slots, shared = true)=>{
    const memory = createJournalMemory({ writers: 'many', records: slots, slotBytes: 16, shared });
    return { memory, open: ()=>openJournal(memory) };
};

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
        const later = openJournal(createJournalMemory({ writers: 'many', records: 3,
            slotBytes: 5, first: 0xfffffffe }));
        assert.equal(later.records, 4, 'slots: a power of two');
        assert.equal(later.maxRecord, 8, 'a slot keeps a multiple of 8');
        assert.equal(put(later, 1), 0xfffffffe);
        assert.equal(put(later, 2), 0xffffffff);
        assert.equal(put(later, 3), 0, 'sequences wrap at 2^32');
        assert.equal(get(later, 0xffffffff), 2);
        assert.equal(later.oldest(), 0xfffffffe);
        assert.throws(()=>createJournalMemory({ writers: 'many', records: 4, slotBytes: 8,
            bytes: 64 }), /slotBytes/);
        assert.throws(()=>createJournalMemory({ slotBytes: 8 }), /many writers/);
        assert.throws(()=>createJournalMemory({ writers: 'many', records: 4 }), /slots of/);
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
    + ' one claimed and not done, and says it lost once its slot is claimed again', ()=>{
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
            assert.ok(stop > 3, 'a claim, a mark, its check and a stamp');
            break;
        }
        const claimed = reader.written() === 5;
        assert.equal(get(reader, 0), stop <= 1 ? 0 : undefined,
            `step ${stop}: record 0 handed on until record 4 is claimed`);
        assert.equal(get(reader, 4), undefined, `step ${stop}: record 4 not done`);
        if (!claimed)
        {
            continue;
        }
        assert.equal(reader.oldest(), 1, `step ${stop}: record 4 waited for, not passed`);
        // The others go on: record 8, in the same slot, is claimed.
        for (let n = 5; n < 9; n++)
        {
            const sequence = put(others, n);
            assert.equal(sequence, n === 8 && stop > 2 ? -1 : n,
                `step ${stop}: record ${n}: dropped only where the slot is held at work`);
        }
        assert.equal(reader.oldest(), 5, `step ${stop}: record 4 said lost once 8 is claimed`);
    }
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
