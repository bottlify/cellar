/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The one placement rule: every primitive made in a given range of one shared
 * memory (`{ memory, at }`, `...Bytes(options)` long) works there as in a
 * buffer of its own, zeroes its range first, and writes nothing outside it.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { createDoorbell, doorbellBytes, openDoorbell } from './bell.js';
import { channelBytes, createChannel, openClient, openServer } from './channel.js';
import { createJournalMemory, journalBytes, openJournal } from './journal.js';
import { createLinkMemory, linkBytes, openLink } from './link.js';
import { createRingMemory, openByteRing, openRing, ringBytes } from './ring.js';
import { createSeqlockMemory, openSeqlock, seqlockBytes } from './seqlock.js';
import { createDictionaryMemory, dictionaryBytes, openDictionary } from './dictionary.js';
import { createSpansMemory, openSpans, spansBytes } from './spans.js';
import { createTableMemory, openTable, tableBytes } from './table.js';
import { tableOf } from './identity.fixture.js';
import { accountBytes, createAccountMemory, openAccount } from './account.js';

/**
 * A range of `bytes` at a place past the first 64 KiB of a shared memory,
 * every byte around it and in it 0xEE: what a range given back holds.
 *
 * @param {number} bytes
 */
const rangeOf = bytes=>{
    const memory = new WebAssembly.Memory({ initial: Math.ceil((bytes + 3 * 65536) / 65536),
        maximum: 1024, shared: true });
    new Uint8Array(memory.buffer).fill(0xee);
    const at = 65536 + 128;
    /** Whether every byte outside the range is still 0xEE. */
    const untouched = ()=>{
        const all = new Uint8Array(memory.buffer);
        return all.subarray(0, at).every(byte=>byte === 0xee)
            && all.subarray(at + bytes).every(byte=>byte === 0xee);
    };
    return { memory, at, untouched };
};

test('a ring of records and a ring of bytes, placed: written, read, nothing outside', ()=>{
    for (const mode of /** @type {const} */ (['records', 'bytes']))
    {
        const bytes = ringBytes({ capacity: 4096 });
        const { memory, at, untouched } = rangeOf(bytes);
        const placed = createRingMemory({ capacity: 4096, mode, memory, at });
        if (mode === 'records')
        {
            const ring = openRing(placed);
            assert.equal(ring.write(Uint8Array.of(1, 2, 3)), true);
            /** @type {number[]} */
            const got = [];
            ring.drain(record=>got.push(...record));
            assert.deepEqual(got, [1, 2, 3]);
        }
        else
        {
            const ring = openByteRing(placed);
            assert.equal(ring.write(Uint8Array.of(4, 5)), true);
            const view = ring.peek(0, 2);
            assert.ok(view >= 0);
            ring.consume(2);
        }
        assert.ok(untouched(), `${mode}: nothing written outside its range`);
    }
});

test('placed: a table, journals of one writer and many, a channel, a link, a doorbell, a seqlock',
    async()=>{
        {
            const shape = { rows: 4, columns: ['a', 'b'], slots: true };
            const { memory, at, untouched } = rangeOf(tableBytes(shape));
            const table = openTable(createTableMemory({ ...shape, memory, at }));
            const handle = table.claim(1, 2);
            table.set(table.slot(handle), 2, 7);
            assert.equal(table.get(table.slot(handle), 2), 7);
            assert.ok(untouched(), 'table');
        }
        {
            const { memory, at, untouched } = rangeOf(journalBytes({ records: 8, bytes: 256 }));
            const journal = openJournal(createJournalMemory({ records: 8, bytes: 256, memory,
                at }));
            journal.draft(4).setUint32(0, 9, true);
            journal.commit();
            assert.equal(journal.read(0, view=>view.getUint32(0, true)), 9);
            assert.ok(untouched(), 'journal of one writer');
        }
        {
            const options = { writers: 2, records: 8, slotBytes: 16 };
            const { memory, at, untouched } = rangeOf(journalBytes(options));
            const placed = createJournalMemory({ ...options, memory, at });
            const writer = openJournal(placed, { identity: tableOf(4).join() });
            writer.draft(4).setUint32(0, 5, true);
            assert.equal(writer.commit(), 0);
            assert.equal(openJournal(placed).read(0, view=>view.getUint32(0, true)), 5);
            assert.ok(untouched(), 'journal of many writers');
        }
        {
            const { memory, at, untouched } = rangeOf(channelBytes({ slots: 2, slotBytes: 32 }));
            const placed = createChannel({ slots: 2, slotBytes: 32, memory, at });
            const answer = openClient(placed).call([3]);
            assert.equal(openServer(placed).serve(request=>[request[0] * 2], { timeoutMs: 0 }), 1);
            assert.deepEqual([...await answer], [6]);
            assert.ok(untouched(), 'channel');
        }
        {
            const { memory, at, untouched } = rangeOf(linkBytes({ capacity: 4096 }));
            const { a, b } = createLinkMemory({ capacity: 4096, memory, at });
            const here = openLink(a, { t: { twice: (/** @type {number} */ n)=>2 * n } });
            const there = openLink(b);
            const serving = here.serve();
            const pumping = there.serve();
            assert.equal(await there.call('t', 'twice', [21], 5000), 42);
            here.close();
            there.close();
            await Promise.all([serving, pumping]);
            assert.ok(untouched(), 'link');
        }
        {
            const { memory, at, untouched } = rangeOf(doorbellBytes());
            const bell = openDoorbell(createDoorbell({ memory, at }));
            const seen = bell.seen();
            bell.ring();
            assert.notEqual(bell.seen(), seen);
            assert.ok(untouched(), 'doorbell');
        }
        {
            const { memory, at, untouched } = rangeOf(seqlockBytes({ words: 20 }));
            const lock = openSeqlock(createSeqlockMemory({ words: 20, memory, at }));
            lock.write(Array.from({ length: 20 }, (_, i)=>i + 1));
            const into = new Int32Array(20);
            assert.equal(lock.tryRead(into), 2);
            assert.equal(into[19], 20);
            assert.ok(untouched(), 'seqlock');
        }
        {
            const { memory, at, untouched } = rangeOf(dictionaryBytes({ entries: 4, bytes: 64 }));
            const identity = tableOf(2).join();
            const names = openDictionary(createDictionaryMemory({ entries: 4, bytes: 64, memory,
                at }), { identity });
            assert.equal(names.intern('placed'), 1);
            assert.equal(names.text(1), 'placed');
            assert.ok(untouched(), 'dictionary');
        }
        {
            const { memory, at, untouched } = rangeOf(spansBytes({ bytes: 8192 }));
            const spans = openSpans(createSpansMemory({ bytes: 8192, memory, at }),
                { identity: tableOf(2).join() });
            const span = spans.place(8192);
            new Uint8Array(memory.buffer).fill(1, span, span + 8192);
            spans.give(span);
            assert.ok(untouched(), 'spans');
        }
    });

test('a place not a multiple of 64, or past the memory, is refused', ()=>{
    const { memory } = rangeOf(4096);
    assert.throws(()=>createRingMemory({ capacity: 64, memory, at: 32 }), /multiple of 64/);
    assert.throws(()=>createChannel({ memory, at: memory.buffer.byteLength - 64 }),
        /lie past the memory/);
    assert.throws(()=>createRingMemory({ capacity: 64, at: 64 }), /no memory/);
});

test('an account, placed: its words in the range given, taken, moved and given, nothing'
    + ' outside; refused past the memory and off a line', ()=>{
    const { memory, at, untouched } = rangeOf(accountBytes());
    const placed = createAccountMemory({ limit: 1 << 20, kinds: { machine: Infinity,
        tab: 256 * 1024 }, memory, at });
    assert.equal(placed.buffer, memory.buffer);
    assert.equal(placed.at, at);
    const account = openAccount(placed);
    assert.equal(account.take(300 * 1024, 'tab'), false, 'past its ceiling');
    assert.equal(account.take(200 * 1024, 'tab'), true);
    assert.equal(account.take(512 * 1024, 'machine'), true);
    const holder = account.claim();
    account.move(4096, 'tab', holder);
    assert.equal(openAccount(placed, { holder }).heldBy('tab'), 4096);
    account.give(512 * 1024, 'machine');
    assert.equal(account.figures().used, 200 * 1024);
    assert.ok(untouched(), 'nothing written outside its range');
    assert.throws(()=>createAccountMemory({ limit: 1, kinds: { a: 1 }, memory, at: at + 4 }),
        /not a multiple of 64/);
    assert.throws(()=>createAccountMemory({ limit: 1, kinds: { a: 1 }, memory,
        at: memory.buffer.byteLength - 64 }), /lie past the memory/);
});
