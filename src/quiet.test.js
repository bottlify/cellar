/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Tickets that pass once no thread inside a section entered before them, the
 * threads' words in shared memory, asked by any thread.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { openQuiet, quietBytes } from './quiet.js';
import { tableOf } from './identity.fixture.js';
import { Fenced } from './identity.js';

/** Quiet's words for `slots` threads, and a table of as many identities: `open` is a thread. */
const quietOf = (slots = 4)=>{
    const memory = new SharedArrayBuffer(quietBytes({ slots }) + 64);
    const table = tableOf(slots);
    const open = ()=>openQuiet({ memory, at: 8, slots, identity: table.join() });
    return { memory, table, open, quiet: open() };
};

test('a ticket passes once the threads inside a section when it was taken have left', ()=>{
    const { open, quiet } = quietOf();
    const other = open();
    const a = quiet.join();
    const b = other.join();
    assert.deepEqual([a, b], [0, 1]);
    assert.equal(quiet.passed(quiet.ticket()), true, 'none inside: passed at once');
    other.enter(b);
    const ticket = quiet.ticket();
    assert.equal(quiet.passed(ticket), false, 'b inside since before');
    assert.equal(other.passed(ticket), false, 'the same for any thread');
    other.leave(b);
    other.enter(b);
    // b is inside again, in a section begun after the ticket.
    assert.equal(quiet.passed(ticket), true);
    const later = quiet.ticket();
    assert.equal(quiet.passed(later), false);
    other.part(b);
    assert.equal(quiet.passed(later), true, 'a thread gone holds nothing');
});

test('the thread that takes a ticket inside its own section holds it back too', ()=>{
    const { quiet } = quietOf(1);
    const slot = quiet.join();
    quiet.enter(slot);
    const ticket = quiet.ticket();
    assert.equal(quiet.passed(ticket), false);
    quiet.leave(slot);
    assert.equal(quiet.passed(ticket), true);
    assert.equal(quiet.join(), slot, 'its slot is its identity\'s');
});

test('a section entered twice, left unentered, or of a thread not joined throws; eras wrap',
    ()=>{
        const { memory, quiet } = quietOf(2);
        const slot = quiet.join();
        quiet.enter(slot);
        assert.throws(()=>quiet.enter(slot), /entered twice/);
        quiet.leave(slot);
        assert.throws(()=>quiet.leave(slot), /not in/);
        assert.throws(()=>quiet.enter(1), /not this thread's/);
        assert.throws(()=>openQuiet({ memory, at: 8, slots: 3, identity: tableOf(3).join() }),
            /of 2 threads/);
        // The era at its last value: the next ticket wraps to 1 and still compares after.
        new Int32Array(memory, 8)[0] = 0x3fffffff;
        quiet.enter(slot);
        const ticket = quiet.ticket();
        assert.equal(ticket, 1);
        assert.equal(quiet.passed(ticket), false, 'entered at the last era: before the wrap');
        quiet.leave(slot);
        quiet.enter(slot);
        assert.equal(quiet.passed(ticket), true);
    });

test('a slot a thread left inside is parted by another; the tickets it held back pass, and'
    + ' until then it is named', ()=>{
    const { memory, quiet, table } = quietOf(3);
    const workerIdentity = table.join();
    const worker = openQuiet({ memory, at: 8, slots: 3, identity: workerIdentity });
    const slot = worker.join();
    worker.enter(slot);
    quiet.ticket();
    const ticket = quiet.ticket();
    assert.equal(quiet.passed(ticket), false);
    assert.deepEqual(quiet.holders(ticket), [{ slot, behind: 2 }], 'named, two eras behind');
    // The worker is finished inside its section: said gone, fenced, waited for a
    // bounded time, then parted.
    const started = performance.now();
    assert.equal(table.gone(workerIdentity.id), true);
    assert.ok(performance.now() - started >= 900, 'waited the bound for it to leave');
    assert.throws(()=>worker.enter(slot), Fenced, 'the zombie enters no more');
    assert.equal(quiet.passed(ticket), true);
    assert.deepEqual(quiet.holders(ticket), []);
    assert.equal(quiet.older(ticket, ticket - 1), ticket - 1);
});

test('words over a memory that is not shared are refused at open', ()=>{
    const identity = tableOf(2).join();
    assert.throws(()=>openQuiet({ memory: new WebAssembly.Memory({ initial: 1 }), at: 0,
        slots: 2, identity }), /not shared/);
    assert.throws(()=>openQuiet({ memory: new ArrayBuffer(quietBytes({ slots: 2 })), at: 0,
        slots: 2,
        identity }), /not shared/);
});
