/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `openTape` against a model: seeded writers and a reader that goes on or stops anywhere, every
 * answer what the words say, for addresses of both widths.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { TAPE_MARKS_BYTES, openTape, readThrough } from './advanced.js';
import { newMemory } from './memory64.js';

const AT = 4096, HEAD = 64, MARKS = 128, BYTES = 1024, SLACK = 128;

/** @param {boolean} wide */
const made = wide=>{
    const { memory } = newMemory({ bytes: 65536 * 4, most: 65536 * (wide ? 65536 + 4 : 4) });
    const options = { memory, at: AT, bytes: BYTES, head: HEAD, marks: MARKS, slack: SLACK };
    const tape = openTape(options);
    assert.ok(tape);
    const words = new Int32Array(memory.buffer);
    return { options, tape, words, ring: words.subarray(AT / 4, (AT + BYTES) / 4) };
};

for (const wide of [false, true])
{
    test(`records written and read in every order, an address of ${wide ? 64 : 32} bits`, ()=>{
        const { options, tape, words, ring } = made(wide);
        let seed = 5;
        /** @param {number} n */
        const below = n=>(seed = Math.imul(seed, 1103515245) + 12345 >>> 0) % 65521 % n;
        /** Where the reader is, the records it has not read, and each place asked. */
        let from = 0, head = 0, total = 0, rounds = 0;
        /** @type {{ at: number, length: number, whole: boolean }[]} */
        const records = [];
        /** @type {{ place: number, total: number }[]} */
        const places = [];
        let done = 0;
        for (let step = 0; step < 20_000; step++)
        {
            const length = 8 + 4 * below(28);
            if (below(3) > 0 && head + length <= BYTES)
            {
                assert.ok(ring.subarray(head / 4, (head + length) / 4).every(one=>one === 0),
                    'its room is zeros');
                records.push({ at: head, length, whole: false });
                ring[head / 4] = step;
                head += length;
                total += length;
                words[HEAD / 4] = head;
                places.push({ place: tape.now(), total });
            }
            const open = records.filter(one=>!one.whole);
            if (open.length > 0 && below(3) > 0)
            {
                const one = open[below(open.length)];
                one.whole = true;
                ring[one.at / 4 + 1] = one.length;
            }
            let end = from;
            for (const one of records)
            {
                if (!one.whole)
                {
                    break;
                }
                end = one.at + one.length;
            }
            assert.equal(tape.whole(from), end);
            if (below(4) === 0)
            {
                // All that is whole, or up to one of them.
                const to = below(2) === 0 || end === from ? end : records[0].at + records[0].length;
                done += to - from;
                while (records.length > 0 && records[0].at < to)
                {
                    records.shift();
                }
                const over = to === head && to > BYTES - SLACK;
                from = tape.done(to);
                assert.equal(from, over ? 0 : to);
                assert.equal(tape.read(), from, 'as another finds it');
                rounds += over ? 1 : 0;
                head = over ? 0 : head;
                assert.equal(words[HEAD / 4], head);
            }
            for (const { place, total: till } of places.slice(-20))
            {
                assert.equal(tape.passed(place), till <= done, `${till} of ${done}`);
            }
        }
        assert.ok(rounds > 20, `${rounds} rounds`);
        assert.equal(openTape(options)?.read(), from);
    });
}

test('runs handed on and read far behind: the next round is written as far as they were read', ()=>{
    const LIMIT = 256;
    const { options, words, ring } = made(false);
    const tape = openTape({ ...options, limit: LIMIT });
    assert.ok(tape);
    words[LIMIT / 4] = BYTES;
    let seed = 9;
    /** @param {number} n */
    const below = n=>((seed = Math.imul(seed, 1103515245) + 12345 >>> 0) >>> 8) % n;
    /** @type {[number, number, number][]} */
    const handed = [];
    let from = 0, number = 0, read = 0, full = 0;
    for (let step = 0; step < 20_000; step++)
    {
        const head = words[HEAD / 4];
        const length = 8 + 4 * below(28);
        if (below(3) > 0 && head + length <= words[LIMIT / 4])
        {
            const mine = ring.subarray(head / 4, (head + length) / 4);
            assert.ok(mine.every(one=>one === 0), `step ${step}: not read yet`);
            mine.fill(++number);
            mine[1] = length;
            words[HEAD / 4] = head + length;
        }
        if (below(3) === 0)
        {
            const end = tape.whole(from);
            end > from && handed.push([from, end, number]);
            const next = tape.turn(end);
            full += next & 1;
            from = next & ~1;
        }
        if (below(5) === 0 && handed.length > 0)
        {
            const [[at, end, last]] = handed.splice(0, 1);
            for (let word = at / 4; word < end / 4; word += ring[word + 1] / 4)
            {
                assert.equal(ring[word], ++read, 'every record, in its order');
            }
            assert.equal(read, last);
            const seen = tape.seen();
            assert.ok(readThrough(options.memory, AT, MARKS, at, end));
            assert.equal(tape.seen(), seen + end - at);
            assert.equal(tape.moved(seen, 1000), true);
        }
        handed.length === 0 && assert.equal(tape.turn(from) & 1, 0, 'all read: there is room');
    }
    assert.ok(full > 100 && tape.seen() > 20 * BYTES, `${full} times full, ${tape.seen()} bytes`);
    assert.equal(tape.moved(tape.seen(), 5), false);
});

test('what no writer may have written is broken, past what is whole before it', ()=>{
    for (const [head, length] of [[4, 8], [BYTES + 4, 8], [64, 4], [64, 10], [64, 60], [64, -8]])
    {
        const { tape, words, ring } = made(false);
        words[HEAD / 4] = 8;
        ring[1] = 8;
        assert.equal(tape.whole(0), 8);
        words[HEAD / 4] = head;
        ring[3] = length;
        assert.equal(tape.whole(8), 8 | 1, `head ${head}, length ${length}`);
    }
});

test('a reader that goes on from a head that went back clears nothing outside its own', ()=>{
    const { tape, words, ring } = made(false);
    for (let at = 0; at < 800; at += 8)
    {
        ring[at / 4 + 1] = 8;
    }
    words[HEAD / 4] = 800;
    const around = [AT / 4 - 1, (AT + BYTES) / 4, words.length - 1];
    around.forEach(at=>void (words[at] = 77));
    assert.equal(tape.done(tape.whole(0)), 800);
    words[(MARKS + 12) / 4] = 800;
    words[HEAD / 4] = 400;
    assert.equal(tape.done(400), 400);
    assert.equal(tape.read(), 400);
    assert.deepEqual(around.map(at=>words[at]), [77, 77, 77]);
});

test('no place that is no word\'s, and none where the crate does not reach', ()=>{
    const { options } = made(false);
    for (const wrong of [{ at: AT + 2 }, { head: 1 }, { marks: -4 }, { slack: BYTES + 1 },
        { bytes: 6 }])
    {
        assert.throws(()=>openTape({ ...options, ...wrong }), RangeError);
    }
    const alone = new WebAssembly.Memory({ initial: 1, maximum: 1 });
    assert.equal(openTape({ ...options, memory: alone }), null);
    assert.equal(TAPE_MARKS_BYTES, 16);
});
