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
import test from 'node:test';
import { openQuiet, quietBytes } from './quiet.js';

const quietOf = (slots = 4)=>{
    const memory = new SharedArrayBuffer(quietBytes(slots) + 64);
    return { memory, quiet: openQuiet({ memory, at: 8, slots }) };
};

test('a ticket passes once the threads inside a section when it was taken have left', ()=>{
    const { memory, quiet } = quietOf();
    const other = openQuiet({ memory, at: 8, slots: 4 });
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
    assert.equal(quiet.join(), -1, 'every slot taken');
});

test('a section entered twice, left unentered, or of a thread not joined throws; eras wrap',
    ()=>{
        const { memory, quiet } = quietOf(2);
        const slot = quiet.join();
        quiet.enter(slot);
        assert.throws(()=>quiet.enter(slot), /entered twice/);
        quiet.leave(slot);
        assert.throws(()=>quiet.leave(slot), /not in/);
        assert.throws(()=>quiet.enter(1), /not joined/);
        assert.throws(()=>openQuiet({ memory, at: 8, slots: 3 }), /of 2 threads/);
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
    const { memory, quiet } = quietOf(3);
    const worker = openQuiet({ memory, at: 8, slots: 3 });
    const slot = worker.join();
    worker.enter(slot);
    quiet.ticket();
    const ticket = quiet.ticket();
    assert.equal(quiet.passed(ticket), false);
    assert.deepEqual(quiet.holders(ticket), [{ slot, behind: 2 }], 'named, two eras behind');
    // The worker ended inside its section; whoever owned it parts its slot.
    quiet.part(slot);
    assert.equal(quiet.passed(ticket), true);
    assert.deepEqual(quiet.holders(ticket), []);
    assert.equal(quiet.older(ticket, ticket - 1), ticket - 1);
});

test('words over a memory that is not shared are refused at open', ()=>{
    assert.throws(()=>openQuiet({ memory: new WebAssembly.Memory({ initial: 1 }), at: 0,
        slots: 2 }), /not shared/);
    assert.throws(()=>openQuiet({ memory: new ArrayBuffer(quietBytes(2)), at: 0, slots: 2 }),
        /not shared/);
});
