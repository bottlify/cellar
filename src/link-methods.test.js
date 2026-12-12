/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Methods of a fixed schema (`openLink`'s `methods`): declared by the side that calls,
 * their arguments and answers crossing as the bytes their types say - an ask in place
 * where its slot holds them, a record otherwise - checked against their types as the
 * call is made and as it is answered.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { createLinkMemory, openLink } from './link.js';
import { identitiesBytes, openIdentities } from './identity.js';

/** @type {import('./link.js').Methods} */
const METHODS = { t: {
    add: { args: ['i32', 'u32', 'f64'], answer: 'f64' },
    flags: { args: ['u32'], answer: 'u32' },
    none: { args: [], answer: 'void' },
    wrong: { args: [], answer: 'i32' },
} };

/**
 * Two sides in this thread over slots of `words` words: the first declares the methods,
 * the second answers them, logging each call.
 *
 * @param {number} words
 */
const pair = words=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 14, words });
    /** @type {any[]} */
    const log = [];
    const other = openLink(b, { t: {
        add: (/** @type {number[]} */ ...args)=>{
            log.push(['add', ...args]);
            return args[0] + args[1] + args[2];
        },
        flags: (/** @type {number} */ n)=>(n ^ 0x80000000) >>> 0,
        none: ()=>{
            log.push(['none']);
        },
        wrong: ()=>'not a number',
        note: (/** @type {number} */ n)=>{
            log.push(['note', n]);
        },
    } });
    const side = openLink(a, {}, { methods: METHODS });
    return { side, other, log };
};

test('a method asks in place where its slot holds its arguments and its answer, as a record where'
    + ' it does not, and answers the same either way', ()=>{
    // Slots of 12 bytes hold the flags and none, not the sum's 16 bytes of arguments.
    for (const [words, inPlace] of [[8, 3], [3, 2]])
    {
        const { side, other, log } = pair(words);
        assert.equal(side.ask('t', 'add', [-5, 2 ** 32 - 1, 0.25]), 2 ** 32 - 5.75);
        assert.equal(side.ask('t', 'flags', [1]), 0x80000001);
        assert.equal(side.ask('t', 'none', []), undefined);
        assert.deepEqual(log, [['add', -5, 2 ** 32 - 1, 0.25], ['none']]);
        assert.equal(side.figures().inPlace, inPlace, `${words} words`);
        side.close();
        other.close();
    }
});

test('a call of a method that is not of its schema - another type, an integer out of range or -0,'
    + ' another count - is a TypeError, and nothing of it goes', async()=>{
    for (const words of [8, 2])
    {
        const { side, other, log } = pair(words);
        for (const args of [['1', 2, 3], [2 ** 31, 2, 3], [-0, 2, 3], [1, -1, 3], [1, 2.5, 3],
            [1, 2], [1, 2, 3, 4], [1, 2, 3n]])
        {
            assert.throws(()=>side.ask('t', 'add', args), TypeError, `${args}`);
            await assert.rejects(side.call('t', 'add', args), TypeError);
            assert.throws(()=>side.tell('t', 'add', args), TypeError);
        }
        other.pump();
        assert.deepEqual(log, []);
        // The link goes on.
        assert.equal(side.ask('t', 'add', [1, 2, 3]), 6);
        side.close();
        other.close();
    }
});

test('an answer that is not of the method\'s type fails the call with a TypeError, in place or'
    + ' not; a handler\'s failure crosses as a value call\'s does', async()=>{
    for (const words of [8, 2])
    {
        const { side, other } = pair(words);
        assert.throws(()=>side.ask('t', 'wrong', []), /an answer of string/);
        const called = side.call('t', 'wrong', []);
        other.pump();
        side.pump();
        await assert.rejects(called, TypeError);
        side.close();
        other.close();
    }
});

test('a schema that names no type of a fixed schema is refused at the opening', ()=>{
    const { a } = createLinkMemory({ capacity: 1 << 12 });
    for (const methods of [{ t: { m: { args: ['i64'], answer: 'f64' } } },
        { t: { m: { args: ['void'], answer: 'f64' } } },
        { t: { m: { args: ['f64'], answer: 'string' } } },
        { t: { m: { args: 'f64', answer: 'f64' } } }])
    {
        assert.throws(()=>openLink(a, {}, { methods: /** @type {any} */ (methods) }), TypeError);
    }
});

test('a call told before an ask in place is run before it: the ask waits for the records sent'
    + ' before it', ()=>{
    const { side, other, log } = pair(8);
    for (let n = 0; n < 50; n++)
    {
        side.tell('t', 'note', [n]);
        side.ask('t', 'none', []);
    }
    assert.deepEqual(log, Array.from({ length: 50 }, (_, n)=>[['note', n], ['none']]).flat());
    side.close();
    other.close();
});

test('an ask made while the side\'s slot is out - by a handler its wait runs - goes as a record'
    + ' and is answered', ()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 14, words: 8, slots: 1 });
    /** @type {import('./link.js').Link} */
    let side;
    const other = openLink(b, { t: {
        // Asks the asking side back while its ask is out in its one slot.
        add: (/** @type {number[]} */ ...args)=>other.ask('u', 'twice', [args[0]]) + args[1] + args[2],
        flags: (/** @type {number} */ n)=>n + 1,
    } });
    side = openLink(a, { u: { twice: (/** @type {number} */ n)=>2 * side.ask('t', 'flags', [n]) } },
        { methods: METHODS });
    assert.equal(side.ask('t', 'add', [3, 4, 5]), 2 * 4 + 4 + 5);
    assert.equal(side.figures().inPlace, 1);
    side.close();
    other.close();
});

test('a side opened anew goes on counting the records it took: an ask in place of the other side'
    + ' is answered by the new opening', ()=>{
    const identities = openIdentities({ memory: new SharedArrayBuffer(identitiesBytes(4)), at: 0,
        count: 4 });
    const { a, b } = createLinkMemory({ capacity: 1 << 14, words: 8 });
    const handlers = { t: { flags: (/** @type {number} */ n)=>n + 1 } };
    const there = identities.join();
    openLink(b, handlers, { identity: there });
    const side = openLink(a, {}, { methods: METHODS });
    for (let n = 0; n < 5; n++)
    {
        side.tell('t', 'flags', [n]);
    }
    assert.equal(side.ask('t', 'flags', [1]), 2);
    identities.gone(there.id);
    const again = openLink(b, handlers, { identity: identities.join() });
    side.tell('t', 'flags', [9]);
    assert.equal(side.ask('t', 'flags', [7], 2000), 8);
    side.close();
    again.close();
});
