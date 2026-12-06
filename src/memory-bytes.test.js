/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import {
    createAccountMemory, createChannel, createDoorbell, createJournalMemory, createLinkMemory,
    createRingMemory, createTableMemory, memoryBytes,
} from './index.js';

/**
 * Every buffer a primitive's memory reaches, counted once by identity: the
 * test's own walk, so the answer is not the function's own arithmetic.
 *
 * @param {any} memory
 * @param {Set<ArrayBufferLike>} [seen]
 * @returns {Set<ArrayBufferLike>}
 */
function buffersOf(memory, seen = new Set(), objects = new Set()){
    if (memory === null || memory === undefined)
    {
        return seen;
    }
    if (memory instanceof ArrayBuffer
        || (typeof SharedArrayBuffer === 'function' && memory instanceof SharedArrayBuffer))
    {
        seen.add(memory);
        return seen;
    }
    if (typeof memory !== 'object')
    {
        return seen;
    }
    if (ArrayBuffer.isView(memory))
    {
        buffersOf(memory.buffer, seen, objects);
        return seen;
    }
    if (objects.has(memory))
    {
        return seen;
    }
    objects.add(memory);
    for (const key of Object.keys(memory))
    {
        buffersOf(memory[key], seen, objects);
    }
    return seen;
}

/** @param {any} memory */
const sumOf = memory=>[...buffersOf(memory)].reduce((sum, buffer)=>sum + buffer.byteLength, 0);

/** @param {string} what @param {any} memory */
function statesItsBytes(what, memory){
    assert.equal(memoryBytes(memory), sumOf(memory), `${what}: memoryBytes is its buffers once`);
}

test('every primitive states the exact bytes of its memory', ()=>{
    statesItsBytes('doorbell', createDoorbell());
    statesItsBytes('ring', createRingMemory({ capacity: 64 }));
    statesItsBytes('ring with a shared doorbell', createRingMemory({ capacity: 64,
        bell: createDoorbell() }));
    statesItsBytes('link', createLinkMemory({ capacity: 64, words: 2, slots: 2 }));
    statesItsBytes('journal', createJournalMemory({ records: 8, bytes: 256 }));
    statesItsBytes('journal in one thread', createJournalMemory({ records: 8, bytes: 256,
        shared: false }));
    statesItsBytes('table', createTableMemory({ rows: 4, columns: ['a', 'b'] }));
    statesItsBytes('slot table', createTableMemory({ rows: 4, columns: ['object'], slots: true }));
    statesItsBytes('channel', createChannel({ slots: 4, slotBytes: 128 }));
    statesItsBytes('account', createAccountMemory({ limit: 1 << 20, kinds: { guest: Infinity } }));
});

test('a link counts its shared rings and word block once, not once a side', ()=>{
    const memory = createLinkMemory({ capacity: 64, words: 2, slots: 2 });
    const oneSide = memoryBytes(memory.a);
    assert.equal(memoryBytes(memory), oneSide,
        'both sides reach the same rings and word block');
    assert.ok(memoryBytes(memory) < memoryBytes(memory.a) + memoryBytes(memory.b),
        'two sides summed would count their rings and words twice');
});

test('a doorbell shared by two rings is counted once when both are together', ()=>{
    const bell = createDoorbell();
    const pair = { a: createRingMemory({ capacity: 64, bell }),
        b: createRingMemory({ capacity: 64, bell }) };
    assert.equal(memoryBytes(pair), sumOf(pair));
    // Each ring one buffer of its own, its control words and bytes in it; the bell once.
    assert.equal(memoryBytes(pair), pair.a.control.buffer.byteLength
        + pair.b.control.buffer.byteLength + bell.buffer.byteLength);
});

test('every field is walked, a view is its buffer, and a growable buffer'
    + ' counts the bytes it has now', ()=>{
    const plain = new ArrayBuffer(16);
    assert.equal(memoryBytes({ extra: plain }), 16, 'a field not known by name');
    assert.equal(memoryBytes({ a: plain, b: plain }), 16, 'once by identity');
    assert.equal(memoryBytes(new Uint8Array(plain)), 16, 'a view is its buffer');
    const growable = new (/** @type {any} */ (ArrayBuffer))(8, { maxByteLength: 64 });
    growable.resize(32);
    assert.equal(memoryBytes({ buffer: growable }), 32, 'its length now, not its maximum');
    assert.equal(memoryBytes({ a: growable, b: growable }), 32);
});
