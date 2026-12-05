/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Work that waits for every thread inside a section to leave it, the epochs in
 * shared memory.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { openQuiet, quietBytes } from './quiet.js';

const quietOf = (slots = 4)=>{
    const memory = new SharedArrayBuffer(quietBytes(slots) + 64);
    return { memory, quiet: openQuiet({ memory, at: 8, slots }) };
};

test('work waits for the threads inside a section when it was asked for, and no longer', ()=>{
    const { memory, quiet } = quietOf();
    const other = openQuiet({ memory, at: 8, slots: 4 });
    const a = quiet.join();
    const b = other.join();
    assert.deepEqual([a, b], [0, 1]);
    /** @type {string[]} */
    const done = [];
    quiet.after(()=>done.push('none inside'));
    assert.deepEqual(done, ['none inside'], 'at once');
    other.enter(b);
    quiet.after(()=>done.push('after b'));
    assert.equal(quiet.settle(), 1, 'b still inside');
    other.leave(b);
    other.enter(b);
    // b is inside again, in a section begun after the work was asked for.
    assert.equal(quiet.settle(), 0);
    assert.deepEqual(done, ['none inside', 'after b']);
    quiet.after(()=>done.push('after part'));
    other.part(b);
    assert.equal(quiet.settle(), 0, 'a thread gone holds nothing');
    assert.equal(done.length, 3);
});

test('the asking thread inside its own section holds its work back too', ()=>{
    const { quiet } = quietOf(1);
    const slot = quiet.join();
    quiet.enter(slot);
    let ran = false;
    quiet.after(()=>{
        ran = true;
    });
    assert.equal(quiet.settle(), 1);
    quiet.leave(slot);
    assert.equal(quiet.settle(), 0);
    assert.equal(ran, true);
    assert.equal(quiet.join(), -1, 'every slot taken');
});

test('a section entered twice, left unentered, or of a thread not joined throws', ()=>{
    const { memory, quiet } = quietOf(2);
    const slot = quiet.join();
    quiet.enter(slot);
    assert.throws(()=>quiet.enter(slot), /entered twice/);
    quiet.leave(slot);
    assert.throws(()=>quiet.leave(slot), /not in/);
    assert.throws(()=>quiet.enter(1), /not joined/);
    assert.throws(()=>openQuiet({ memory, at: 8, slots: 3 }), /of 2 threads/);
    // An epoch that wraps past 2^32 is never read as a free slot.
    new Int32Array(memory, 8)[1 + slot] = -2;
    quiet.enter(slot);
    quiet.leave(slot);
    assert.equal(new Int32Array(memory, 8)[1 + slot], 2);
});
