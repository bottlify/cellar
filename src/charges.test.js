/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pages charged for pages of the room (`Pages.charge`) are a number, no page named: as many
 * of the account's stay free, whichever. What may be taken yet is one word beside it, lowered
 * by a take and raised by a give with no lock, counted again where it runs out. So here one
 * thread is stopped at each step of what it does while another does something whole.
 */

import assert from 'node:assert/strict';
import { isBufferOf } from './bytes.js';
import { test } from './test.fixture.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { openPages } from './pages.js';

const COUNT = 6;
const ROOM = 6;
const NAMES = /** @type {const} */ (['load', 'store', 'or', 'and', 'compareExchange', 'exchange',
    'add', 'sub']);
/** @type {Record<string, Function>} */
const real = Object.fromEntries(NAMES.map(name=>[name, /** @type {any} */ (Atomics)[name]]));

/**
 * `work` with `each` called before every step it takes in the account in `memory`.
 *
 * @param {WebAssembly.Memory} memory @param {() => void} each @param {() => void} work
 */
const stepped = (memory, each, work)=>{
    let inside = false;
    for (const name of NAMES)
    {
        /** @type {any} */ (Atomics)[name] = (/** @type {any[]} */ ...args)=>{
            if (!inside && isBufferOf(memory, args[0].buffer))
            {
                inside = true;
                try
                {
                    each();
                }
                finally
                {
                    inside = false;
                }
            }
            return real[name](...args);
        };
    }
    try
    {
        work();
    }
    finally
    {
        Object.assign(Atomics, real);
    }
};

/** The account's words of what is left: its round above 4 bits here, 8 for none; the counts. */
const LEFT = 32;
const ROUNDS = 33;

/**
 * Two threads on one account of 6 pages and 6 of room, 2 charged and all taken but those owed
 * and `left`; what the word says is left lower than that by `low`, as gives that crossed a
 * count leave it.
 *
 * @param {number} left @param {number} [low]
 */
const account = (left, low = 0)=>{
    const memory = new WebAssembly.Memory({ initial: 1 + COUNT + ROOM,
        maximum: 1 + COUNT + ROOM, shared: true });
    const identities = openIdentities({ at: 0, count: 3, boundMs: 5,
        memory: new SharedArrayBuffer(identitiesBytes({ count: 3 })) });
    const open = ()=>openPages({ identity: identities.join(), memory, at: 0, first: 1,
        count: COUNT, room: ROOM });
    const [one, two] = [open(), open()];
    const at = /** @type {number} */ (one.reserveRun(ROOM));
    one.placed(at, ROOM, -5);
    for (let n = 0; n < 2; n++)
    {
        assert.equal(one.charge(at + n), true);
    }
    const held = Array.from({ length: COUNT - 2 - left },
        ()=>/** @type {{ page: number }} */ (one.take()).page);
    held.forEach(page=>one.placed(page));
    const words = new Int32Array(memory.buffer);
    words[LEFT] -= low;
    const charged = ()=>Array.from({ length: ROOM }, (_, n)=>one.charged(at + n)).filter(Boolean)
        .length;
    const taken = ()=>Array.from({ length: COUNT }, (_, n)=>one.taken(1 + n)).filter(Boolean)
        .length;
    /** As many as may be taken are, and not one more: what is left is neither high nor stays low. */
    const settled = (/** @type {string} */ said)=>{
        assert.ok(taken() + charged() <= COUNT, `${said}: ${taken()} taken, ${charged()} charged`);
        assert.equal(one.free(), COUNT - taken() - charged(), said);
        while (one.take() !== null)
        {
            // Until none may be.
        }
        assert.equal(taken() + charged(), COUNT, `${said}: every page used`);
        assert.equal(two.take(), null, said);
    };
    return { memory, words, identities, one, two, at, held, charged, taken, settled };
};
/** @typedef {ReturnType<typeof account>} Account @typedef {Account['one']} Pages */

/**
 * What a thread does, each to pages of its own.
 *
 * @type {Record<string, (all: Account, pages: Pages, mine: number) => void>}
 */
const does = {
    take: (_, pages)=>{
        pages.take();
    },
    run: (_, pages)=>{
        pages.takeRun(2);
    },
    give: ({ held }, pages, mine)=>pages.give(held[mine]),
    'give and take': ({ held }, pages, mine)=>{
        pages.give(held[mine]);
        pages.take();
    },
    charge: ({ at }, pages, mine)=>{
        pages.charge(at + 2 + mine);
    },
    uncharge: ({ at }, pages, mine)=>{
        pages.uncharge(at + mine);
    },
};

/** Those that take no lock where the word says one is left: whole inside another's count. */
const lockless = new Set(['take', 'give', 'give and take']);
/** Each second thing, with none, one and two left, the word right and low. @type {[string, number, number][]} */
const cases = Object.keys(does).flatMap(second=>[0, 1, 2].flatMap(left=>[0, 1].map(low=>
    /** @type {[string, number, number]} */ ([second, left, low]))));

for (const first of Object.keys(does))
{
    test(`charges: ${first}, another thread's take, give, charge or uncharge at every step of it:`
        + ' never more taken than there are, and none lost', ()=>{
        for (const [second, left, low] of cases)
        {
            for (let at = 1, done = false; !done; at++)
            {
                const all = account(left, low);
                let step = 0;
                let ran = false;
                stepped(all.memory, ()=>{
                    // Held by the first, the lock keeps the other out: it runs after.
                    if (++step >= at && !ran && (real.load(all.words, 0) === 0
                        || (lockless.has(second) && (all.words[LEFT] & 15) > 8)))
                    {
                        ran = true;
                        does[second](all, all.two, 1);
                        assert.ok(all.taken() <= COUNT);
                    }
                }, ()=>does[first](all, all.one, 0));
                done = !ran;
                ran || does[second](all, all.two, 1);
                all.settled(`${first}, ${second} at step ${at}, ${left} left, ${low} low`);
            }
        }
    });
}

test('charges: the first charge, another thread\'s take, give or charge at every step of it: what'
    + ' is left is of an earlier count till this one says it', ()=>{
    for (const second of ['take', 'run', 'give', 'give and take', 'charge'])
    {
        for (const [free, stale] of [1, 2, 3].flatMap(n=>[-2, 1, 4].map(m=>[n, m])))
        {
            for (let at = 1, done = false; !done; at++)
            {
                const all = account(1);
                // None charged any more, `free` pages nobody has, and the word left at `stale`.
                all.one.uncharge(all.at);
                all.one.uncharge(all.at + 1);
                for (let n = 3; n > free; n--)
                {
                    all.one.take();
                }
                all.words[LEFT] += 8 + stale - (all.words[LEFT] & 15);
                let step = 0;
                let ran = false;
                stepped(all.memory, ()=>{
                    if (++step >= at && !ran && (real.load(all.words, 0) === 0
                        || (second === 'take' && (all.words[LEFT] & 15) > 8)
                        || second === 'give'))
                    {
                        ran = true;
                        does[second](all, all.two, 1);
                    }
                }, ()=>does.charge(all, all.one, 0));
                done = !ran;
                ran || does[second](all, all.two, 1);
                all.settled(`${second} at step ${at}, ${free} free, the word at ${stale}`);
            }
        }
    }
});

test('charges: a thread that ends at any step of a take, a give, a charge or an uncharge, said'
    + ' gone: never more taken than there are, and none lost', ()=>{
    const ended = new Error('ended here');
    let stops = 0;
    for (const what of Object.keys(does))
    {
        for (let at = 1, done = false; !done; at++)
        {
            const all = account(1);
            let step = 0;
            done = true;
            try
            {
                // Nothing after its last step is done, what unwinds included.
                stepped(all.memory, ()=>{
                    if (++step >= at)
                    {
                        done = false;
                        throw ended;
                    }
                }, ()=>does[what](all, all.two, 0));
            }
            catch (e){
                assert.equal(e, ended);
            }
            stops += done ? 0 : 1;
            all.identities.gone(all.two.id);
            assert.ok(all.taken() + all.charged() <= COUNT);
            while (all.one.take() !== null)
            {
                // Until none may be.
            }
            assert.equal(all.taken() + all.charged(), COUNT, `${what} ended at step ${at}`);
        }
    }
    assert.ok(stops > 20, `${stops} stops`);
});

test('charges: a give that slept through as many counts as the word tells apart raises nothing,'
    + ' its round come again or not', ()=>{
    for (const [counts, raised] of [[2 ** 27 - 1, 1], [2 ** 27, 0], [2 ** 28, 0]])
    {
        const { one, held, words, memory, settled } = account(1);
        const was = words[LEFT];
        stepped(memory, ()=>{
            // Once its page is free and what is left not raised yet: so many counts by others,
            // the word's round where it was.
            if (!one.taken(held[0]) && words[ROUNDS] < counts)
            {
                words[ROUNDS] += counts;
            }
        }, ()=>one.give(held[0]));
        assert.equal(words[LEFT] - was, raised, `${counts} counts`);
        settled('after');
    }
});

test('charges: pages taken and given near the edge need no count: what is left follows them', ()=>{
    const { one, words } = account(1);
    const was = words[ROUNDS];
    for (let n = 0; n < 1000; n++)
    {
        one.give(/** @type {{ page: number }} */ (one.take()).page);
    }
    assert.equal(words[ROUNDS], was);
});

test('a charge of frames refused at the limit counts the pages room is charged: none is promised'
    + ' twice', ()=>{
    // Two of the six charged, none taken.
    const { one } = account(COUNT - 2);
    const space = one.joinSpace();
    one.setLimit(COUNT);
    assert.equal(one.commit(space, COUNT - 1), false, 'one more than are left');
    assert.equal(one.commit(space, COUNT - 2), true);
});
