/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One refusal for memory that holds no primitive of the kind opened: every
 * primitive opened from its layout word throws `WrongLayout`, a `RangeError`
 * naming the primitive (`kind`), over zeros and over another primitive's
 * words alike, and changes nothing of the memory.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { WrongLayout } from './bytes.js';
import { accountBytes, createAccountMemory, openAccount } from './account.js';
import { channelBytes, createChannel, openClient, openServer } from './channel.js';
import { OneWriter, SlotJournal, createJournalMemory, journalBytes,
    openJournal } from './journal.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';
import { createLinkMemory, linkBytes, openLink } from './link.js';
import { identity } from './identity.fixture.js';
import { openMemory } from './memory.js';
import { createRingMemory, openByteRing, openRing, ringBytes, ringMemoryAt } from './ring.js';
import { createSeqlockMemory, openSeqlock, seqlockBytes } from './seqlock.js';
import { createDictionaryMemory, dictionaryBytes, openDictionary } from './dictionary.js';
import { createSpansMemory, openSpans, spansBytes } from './spans.js';
import { createReader } from './reader.js';
import { openKeeper } from './keeper.js';
import { createTableMemory, openTable, tableBytes } from './table.js';

const AT = 128;
const LINK = { capacity: 1024, stash: 1 << 16 };
const TABLE = { rows: 2, columns: ['a', 'b'] };
const JOURNAL = { records: 4, bytes: 256 };
const SLOTS = { writers: 2, records: 4, slotBytes: 8 };
const LENDING = { slots: 4, stash: 1 << 16 };

/**
 * Each primitive opened by its layout word: the bytes it takes, its memory made at
 * `AT` of `buffer`, and each way it is opened from that memory.
 *
 * @type {{ kind: string, bytes: number,
 *     make: (buffer: SharedArrayBuffer) => any,
 *     opens: [string, (memory: any, buffer: SharedArrayBuffer) => unknown][] }[]}
 */
const PRIMITIVES = [
    { kind: 'ring', bytes: ringBytes({ capacity: 256 }),
        make: memory=>createRingMemory({ capacity: 256, memory, at: AT }),
        opens: [['openRing', memory=>openRing(memory)],
            ['ringMemoryAt', (_, buffer)=>ringMemoryAt(buffer, AT)]] },
    { kind: 'ring', bytes: ringBytes({ capacity: 256 }),
        make: memory=>createRingMemory({ capacity: 256, mode: 'bytes', memory, at: AT }),
        opens: [['openByteRing', memory=>openByteRing(memory)]] },
    { kind: 'table', bytes: tableBytes(TABLE),
        make: memory=>createTableMemory({ ...TABLE, memory, at: AT }),
        opens: [['openTable', memory=>openTable(memory)]] },
    { kind: 'journal', bytes: journalBytes(JOURNAL),
        make: memory=>createJournalMemory({ ...JOURNAL, memory, at: AT }),
        opens: [['openJournal', memory=>openJournal(memory)]] },
    { kind: 'journal', bytes: journalBytes(SLOTS),
        make: memory=>createJournalMemory({ ...SLOTS, memory, at: AT }),
        opens: [['openJournal of many writers', memory=>openJournal(memory)]] },
    { kind: 'channel', bytes: channelBytes({ slots: 4, slotBytes: 64 }),
        make: memory=>createChannel({ slots: 4, slotBytes: 64, memory, at: AT }),
        opens: [['openClient', memory=>openClient(memory)],
            ['openServer', memory=>openServer(memory)]] },
    { kind: 'link', bytes: linkBytes(LINK),
        make: memory=>createLinkMemory({ ...LINK, memory, at: AT }),
        opens: [['openLink', link=>openLink(link.a)]] },
    { kind: 'seqlock', bytes: seqlockBytes({ words: 4 }),
        make: memory=>createSeqlockMemory({ words: 4, memory, at: AT }),
        opens: [['openSeqlock', memory=>openSeqlock(memory)]] },
    { kind: 'dictionary', bytes: dictionaryBytes({ entries: 8, bytes: 256 }),
        make: memory=>createDictionaryMemory({ entries: 8, bytes: 256, memory, at: AT }),
        opens: [['openDictionary', memory=>openDictionary(memory)]] },
    { kind: 'spans', bytes: spansBytes({ bytes: 8192 }),
        make: memory=>createSpansMemory({ bytes: 8192, memory, at: AT }),
        opens: [['openSpans', memory=>openSpans(memory, { identity: identity() })]] },
    { kind: 'account', bytes: accountBytes(),
        make: memory=>createAccountMemory({ limit: 1 << 20, kinds: { a: Infinity }, memory,
            at: AT }),
        opens: [['openAccount', memory=>openAccount(memory)]] },
    { kind: 'lending', bytes: lendingBytes(LENDING),
        make: memory=>createLendingMemory({ ...LENDING, memory, at: AT }),
        opens: [['openLender', memory=>openLender(memory, {}, { identity: identity() })],
            ['openBorrower', memory=>openBorrower(memory, {}, { identity: identity() })]] },
];

/** Whatever an opening holds let go of, where it holds anything. @param {any} opened */
const closeOf = opened=>{
    if (typeof opened?.close === 'function')
    {
        opened.close();
    }
};

/**
 * `open` refused as no `kind` here, the memory left as it was.
 *
 * @param {string} kind @param {() => unknown} open @param {ArrayBufferLike} buffer
 * @param {string} said
 */
const refused = (kind, open, buffer, said)=>{
    const before = new Uint8Array(buffer).slice();
    assert.throws(open, e=>e instanceof WrongLayout && e instanceof RangeError
        && e.name === 'WrongLayout' && /** @type {WrongLayout} */ (e).kind === kind
        && e.message.startsWith(`${kind}: the memory`)
        && e.message.includes(`not a${kind === 'account' ? 'n' : ''} ${kind} of this layout`),
    said);
    assert.deepEqual(new Uint8Array(buffer), before, `${said}: nothing changed`);
};

for (const { kind, bytes, make, opens } of PRIMITIVES)
{
    for (const [name, open] of opens)
    {
        test(`${name} over memory that holds no ${kind}, zeros or another primitive's words,`
            + ' throws WrongLayout and changes nothing', ()=>{
            const buffer = new SharedArrayBuffer(AT + bytes + 4096);
            const memory = make(buffer);
            closeOf(open(memory, buffer));
            new Uint8Array(buffer).fill(0);
            refused(kind, ()=>open(memory, buffer), buffer, `${name} over zeros`);
            // Another primitive's words where this one's head lies: a seqlock's, or
            // for a seqlock a table's.
            if (kind === 'seqlock')
            {
                createTableMemory({ ...TABLE, memory: buffer, at: AT });
            }
            else
            {
                createSeqlockMemory({ words: 4, memory: buffer, at: AT });
            }
            refused(kind, ()=>open(memory, buffer), buffer, `${name} over another's words`);
        });
    }
}

test('a run\'s memory Cellar did not make is WrongLayout (one of another layout: memory.test.js)',
    ()=>{
        refused('memory', ()=>openMemory(new WebAssembly.Memory({ initial: 1, maximum: 2,
            shared: true })), new SharedArrayBuffer(0), 'a memory of zeros');
    });

test('a table of another shape at its place is WrongLayout, naming the shape asked', ()=>{
    const buffer = new SharedArrayBuffer(4096);
    createTableMemory({ rows: 3, columns: ['a'], memory: buffer, at: AT });
    assert.throws(()=>openTable({ buffer, at: AT, rows: 2, columns: ['a'] }),
        /^WrongLayout: table: the memory at 128 is not a table of this layout \(2 rows of 1 columns \(a\) asked\)$/);
});

test('a journal whose layout word is right and whose shape is not, of either layout, or opened as'
    + ' the other layout, is WrongLayout', ()=>{
    for (const shape of [JOURNAL, SLOTS])
    {
        const memory = createJournalMemory(shape);
        // Its records' count, word 1: none.
        new Int32Array(memory.buffer)[1] = 0;
        refused('journal', ()=>openJournal(memory), memory.buffer, 'a journal of no records');
    }
    const one = createJournalMemory(JOURNAL);
    refused('journal', ()=>new SlotJournal(one), one.buffer, 'one writer\'s, opened as many');
    const many = createJournalMemory(SLOTS);
    refused('journal', ()=>new OneWriter(many), many.buffer, 'many writers\', opened as one');
});

test('a reader of a cache over memory that holds no cache index - zeros, another primitive\'s'
    + ' words, a root past the memory - is WrongLayout', async()=>{
    const memory = new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true });
    const calls = (await openKeeper({ budget: 1 << 20, disk: null })).calls;
    const open = (/** @type {number} */ root)=>()=>createReader({ shared: { memory, root },
        keeper: calls });
    refused('cache', open(AT), memory.buffer, 'a reader over zeros');
    createSeqlockMemory({ words: 4, memory, at: AT });
    refused('cache', open(AT), memory.buffer, 'a reader over a seqlock\'s words');
    refused('cache', open(2 * 65536), memory.buffer, 'a root past the memory');
});
