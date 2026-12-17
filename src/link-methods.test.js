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

test('a string argument crosses as the codec writes it - empty, ASCII, past Latin-1, a surrogate'
    + ' pair, a surrogate with no partner - asked in place or as a record, called, told, told'
    + ' each, the numbers around it read where they lie', async()=>{
    /** @type {import('./link.js').Methods} */
    const methods = { t: { say: { args: ['i32', 'string', 'f64', 'string'], answer: 'u32' } } };
    // Longer than the record at three bytes a unit, which is the most its room is taken
    // for, and short enough in UTF-8 to go.
    const long = 'x'.repeat(8000);
    const texts = ['', 'a', 'héllo, мир', 'a \u{1F600} pair', 'lone \ud800 high', 'lone \udc00',
        '\ud83d', long];
    // Slots of 64 words hold every ask but the two with the long one, of 2 none.
    for (const words of [64, 2])
    {
        const { a, b } = createLinkMemory({ capacity: 1 << 14, words });
        /** @type {any[]} */
        const log = [];
        const other = openLink(b, { t: { say: (/** @type {any[]} */ ...args)=>{
            log.push(args);
            return args[1].length + args[3].length;
        } } });
        const side = openLink(a, {}, { methods });
        /** @type {any[]} */
        const sent = [];
        for (const [k, text] of texts.entries())
        {
            const next = texts[(k + 1) % texts.length];
            sent.push([k - 3, text, k + 0.5, next]);
            assert.equal(side.ask('t', 'say', [k - 3, text, k + 0.5, next]), text.length
                + next.length);
        }
        const called = side.call('t', 'say', [7, 'héllo', 1.5, '\u{1F600}']);
        side.tell('t', 'say', [8, '', 2.5, 'mir']);
        side.tellEach('t', 'say', [[9, 'один', 3.5, ''], [10, '\ud800', 4.5, 'b']]);
        other.pump();
        side.pump();
        assert.equal(await called, 7);
        sent.push([7, 'héllo', 1.5, '\u{1F600}'], [8, '', 2.5, 'mir'], [9, 'один', 3.5, ''],
            [10, '\ud800', 4.5, 'b']);
        assert.deepEqual(log, sent, `${words} words`);
        assert.equal(side.figures().inPlace, words === 64 ? texts.length - 2 : 0, `${words} words`);
        side.close();
        other.close();
    }
});

test('a string argument longer than the record the other side gathers is refused with its reason,'
    + ' nothing of the call sent; one not a string is a TypeError; a string answer is refused at'
    + ' the opening', async()=>{
    const { a, b } = createLinkMemory({ capacity: 1 << 14, words: 64 });
    /** @type {any[]} */
    const log = [];
    const other = openLink(b, { t: { say: (/** @type {number} */ n, /** @type {string} */ text)=>{
        log.push([n, text.length]);
    } } });
    const side = openLink(a, {}, { methods: { t: { say: { args: ['i32', 'string'],
        answer: 'void' } } } });
    // Past the record in UTF-8, and in units; and in a burst whose strings are short.
    for (const text of ['x'.repeat(20_000), 'é'.repeat(9000), '\ud800'.repeat(9000)])
    {
        assert.throws(()=>side.ask('t', 'say', [1, text]),
            /a record of more than \d+ bytes, longer than the \d+ the other side gathers one in/);
        await assert.rejects(side.call('t', 'say', [2, text]), RangeError);
        assert.throws(()=>side.tell('t', 'say', [3, text]), RangeError);
    }
    assert.throws(()=>side.tellEach('t', 'say', Array.from({ length: 400 }, ()=>[4,
        'y'.repeat(40)])), /longer than the \d+ the other side gathers one in/);
    for (const args of [[1, 2], [1, null], [1], [1, 'a', 'b'], [1, ['a']]])
    {
        assert.throws(()=>side.ask('t', 'say', args), TypeError, `${args}`);
    }
    assert.equal(side.ask('t', 'say', [5, 'after']), undefined);
    other.pump();
    assert.deepEqual(log, [[5, 5]], 'only the call that went');
    assert.throws(()=>openLink(createLinkMemory({ capacity: 1 << 12 }).a, {}, { methods: { t: {
        m: { args: ['string'], answer: /** @type {any} */ ('string') } } } }),
    /answers a string: a string is a type of an argument/);
    side.close();
    other.close();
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
    const identities = openIdentities({
        memory: new SharedArrayBuffer(identitiesBytes({ count: 4 })), at: 0,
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
