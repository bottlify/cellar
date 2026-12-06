/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every position, length and sequence a public method takes is an integer in
 * its domain, or a RangeError (docs/api.md): a fraction is never truncated
 * into another place.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { createRingMemory, openByteRing, openRing } from './ring.js';
import { createJournalMemory, openJournal } from './journal.js';
import { openPages } from './pages.js';
import { spaceOf } from './frames.fixture.js';
import { identity } from './identity.fixture.js';

const BAD = [0.5, -1, NaN, Infinity, '1'];

test('a fraction, a negative, NaN or a string as a position or a length is a RangeError', async()=>{
    const bytes = openByteRing(createRingMemory({ capacity: 64, mode: 'bytes' }));
    bytes.write(new Uint8Array(8));
    const records = openRing(createRingMemory({ capacity: 256 }));
    const journal = openJournal(createJournalMemory({ records: 4, bytes: 64 }));
    journal.draft(4);
    journal.commit();
    const slots = /** @type {import('./journal.js').SlotJournal} */ (openJournal(
        createJournalMemory({ writers: 1, records: 4, slotBytes: 8 })));
    const memory = new WebAssembly.Memory({ initial: 2, maximum: 8, shared: true });
    const pages = openPages({ identity: identity(), memory, at: 0, first: 1, count: 4 });
    const one = /** @type {{ page: number }} */ (pages.take());
    const s = await spaceOf(8, 6);
    /** @type {[string, (bad: any) => unknown][]} */
    const calls = [
        ['byte ring peek at', bad=>bytes.peek(bad, 1)],
        ['byte ring peek length', bad=>bytes.peek(0, bad)],
        ['byte ring copy at', bad=>bytes.copy(new Uint8Array(1), bad, 1)],
        ['byte ring copy length', bad=>bytes.copy(new Uint8Array(1), 0, bad)],
        ['byte ring consume', bad=>bytes.consume(bad)],
        ['byte ring reserve', bad=>bytes.reserve(bad)],
        ['ring reserve', bad=>records.reserve(bad)],
        ['journal read', bad=>journal.read(bad, ()=>0)],
        ['journal lost', bad=>journal.lost(bad)],
        ['many writers\' read', bad=>slots.read(bad, ()=>0)],
        ['many writers\' lost', bad=>slots.lost(bad)],
        ['pages takeAt page', bad=>pages.takeAt(bad, 1)],
        ['pages takeAt length', bad=>pages.takeAt(2, bad)],
        ['pages give', bad=>pages.give(bad)],
        ['pages placed page', bad=>pages.placed(bad)],
        ['pages placed length', bad=>pages.placed(one.page, bad)],
        ['frames map', bad=>s.space.map(bad, 65536)],
        ['frames unmap', bad=>s.space.unmap(0, bad)],
        ['frames pin', bad=>s.space.pin(bad, 1)],
        ['frames view', bad=>s.space.view(0, bad)],
        ['frames discard', bad=>s.space.discard(bad, 1)],
        ['frames offer', bad=>s.space.offer(0, bad)],
        ['frames reclaim', bad=>s.space.reclaim(bad, 1)],
    ];
    for (const [name, call] of calls)
    {
        for (const bad of BAD)
        {
            assert.throws(()=>call(bad), RangeError, `${name}: ${String(bad)}`);
        }
    }
    // A commit of a fraction, with something reserved.
    bytes.reserve(4);
    assert.throws(()=>bytes.commit(1.5), RangeError, 'byte ring commit');
    bytes.abandon();
    records.reserve(8);
    assert.throws(()=>records.commit(1.5), RangeError, 'ring commit');
});

test('a byte ring\'s free bytes leave out what is reserved and not committed', ()=>{
    const ring = openByteRing(createRingMemory({ capacity: 64, mode: 'bytes' }));
    assert.equal(ring.free(), 64);
    ring.reserve(10);
    assert.equal(ring.free(), 54, 'reserved: not free');
    ring.commit(4);
    assert.equal(ring.free(), 60, 'what was not committed is free again');
    ring.reserve(10);
    ring.abandon();
    assert.equal(ring.free(), 60, 'abandoned: free again');
});
