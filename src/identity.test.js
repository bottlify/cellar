/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One identity a thread, its fence and its gone, one step at a time: a place
 * joined, fenced, its repairs run, freed, joined again under a new
 * generation; a zombie of the old one refused everywhere.
 */

import { asOnAPage, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Fenced, GONE_BOUND_MS, identitiesBytes, openEnd, openIdentities, placeOfId }
    from './identity.js';
import { tableOf } from './identity.fixture.js';

test('a place joined, fenced, repaired, freed and joined again: the old id stays fenced', ()=>{
    const table = tableOf(2);
    const a = table.join();
    const b = table.join();
    assert.throws(()=>table.join(), /all 2 places/);
    assert.deepEqual([placeOfId(a.id), placeOfId(b.id)], [1, 2]);
    assert.equal(table.live(a.id), true);
    a.check();
    /** @type {number[]} */
    const repaired = [];
    table.onGone(b.id, id=>repaired.push(id));
    table.onGone(a.id, ()=>repaired.push(-1));
    assert.equal(table.gone(a.id), true);
    assert.deepEqual(repaired, [a.id], 'each repair but its own opening\'s');
    assert.throws(()=>a.check(), Fenced);
    assert.throws(()=>a.holds(), Fenced, 'its place freed: it holds nothing');
    assert.equal(a.fenced(), true);
    assert.equal(table.live(a.id), false);
    const c = table.join();
    assert.equal(placeOfId(c.id), 1, 'the place taken again');
    assert.notEqual(c.id, a.id, 'under a new generation');
    assert.throws(()=>a.check(), Fenced, 'the zombie of the old id is still refused');
    c.check();
    assert.equal(table.taken(a.id), true, 'its place is another thread\'s now');
    // Said again: the repairs run again, and nothing is freed of the new thread.
    assert.equal(table.gone(a.id), false);
    assert.deepEqual(repaired, [a.id, a.id]);
    c.check();
    assert.deepEqual(table.figures(), { live: 2, fenced: 0, fencedEver: 1, boundsReached: 0,
        repairs: 1 });
    b.part();
    assert.equal(table.live(b.id), false);
    assert.throws(()=>openIdentities({ memory: new SharedArrayBuffer(identitiesBytes(2)),
        at: 0, count: 0 }), RangeError);
});

test('a fenced thread still inside a call: waited for until it leaves, or for the bound', ()=>{
    const table = tableOf(1);
    let inside = 3;
    assert.equal(table.left(()=>inside-- > 0), true, 'it left');
    const started = performance.now();
    assert.equal(table.left(()=>true, 50), false, 'it did not, within the bound');
    assert.ok(performance.now() - started >= 50);
    assert.equal(table.figures().boundsReached, 1);
    assert.equal(GONE_BOUND_MS, 1000);
    const a = table.join();
    table.fence(a.id);
    a.holds();
    assert.throws(()=>a.check(), Fenced, 'fenced, its place not yet freed: it may only let go');
});

test('an opening said gone gives no repair after: another id said gone later runs only the'
    + ' live openings\' repairs', ()=>{
    const table = tableOf(4);
    const [a, b, c] = [table.join(), table.join(), table.join()];
    /** @type {string[]} */
    const ran = [];
    for (const identity of [a, b, c])
    {
        // As a primitive's repair does: it checks its own opening's fence first.
        table.onGone(identity.id, id=>{
            identity.check();
            ran.push(`${identity.id} repairs ${id}`);
        });
    }
    table.gone(a.id);
    assert.deepEqual(ran, [`${b.id} repairs ${a.id}`, `${c.id} repairs ${a.id}`]);
    ran.length = 0;
    table.gone(b.id);
    assert.deepEqual(ran, [`${c.id} repairs ${b.id}`],
        'a\'s repair, its opening finished, not run');
});

test('a thread said gone, or fenced, opens nothing that gives a repair', ()=>{
    const table = tableOf(4);
    const [fenced, freed] = [table.join(), table.join()];
    table.fence(fenced.id);
    table.gone(freed.id);
    for (const identity of [fenced, freed])
    {
        assert.throws(()=>table.onGone(identity.id, ()=>{}), Fenced);
    }
    const live = table.join();
    table.onGone(live.id, ()=>{});
    assert.equal(table.gone(table.join().id), true, 'a later gone runs no repair of the two');
});

test('a place joined for another thread is taken up there with its id; a gone one is refused', ()=>{
    const memory = new SharedArrayBuffer(identitiesBytes(4));
    const table = openIdentities({ memory, at: 0, count: 4 });
    const taken = table.join();
    const other = openIdentities({ memory, at: 0, count: 4 });
    const adopted = other.adopt(taken.id);
    assert.equal(adopted.id, taken.id);
    assert.equal(adopted.place, taken.place);
    adopted.check();
    table.gone(taken.id);
    assert.throws(()=>adopted.check(), Fenced);
    assert.throws(()=>other.adopt(taken.id), Fenced);
});

test('a gone that threw part way, said again, runs the repairs it had not run, none twice; a'
    + ' gone that completed, said again, runs them all', ()=>{
    const table = tableOf(4);
    const host = table.join();
    const dead = table.join();
    /** @type {string[]} */
    const ran = [];
    let refuse = true;
    table.onGone(host.id, ()=>ran.push('a'));
    table.onGone(host.id, ()=>{
        if (refuse)
        {
            refuse = false;
            throw new Error('a lock held');
        }
        ran.push('b');
    });
    table.onGone(host.id, ()=>ran.push('c'));
    assert.throws(()=>table.gone(dead.id), /a lock held/);
    assert.deepEqual(ran, ['a']);
    table.gone(dead.id);
    assert.deepEqual(ran, ['a', 'b', 'c'], 'a not run again');
    table.gone(dead.id);
    assert.deepEqual(ran, ['a', 'b', 'c', 'a', 'b', 'c'], 'a zombie mended: all again');
});

test('a repair that takes itself or another off during a gone skips no other repair, and runs'
    + ' none taken off before its turn', ()=>{
    const table = tableOf(4);
    const host = table.join();
    const dead = table.join();
    /** @type {string[]} */
    const ran = [];
    table.onGone(host.id, ()=>ran.push('a'));
    // Its opening closed inside the gone: it takes its own repair off, then the next one's.
    /** @type {() => void} */
    let offSelf = ()=>{};
    /** @type {() => void} */
    let offD = ()=>{};
    offSelf = table.onGone(host.id, ()=>{
        ran.push('b');
        offSelf();
        offD();
    });
    table.onGone(host.id, ()=>ran.push('c'));
    offD = table.onGone(host.id, ()=>ran.push('d'));
    table.onGone(host.id, ()=>ran.push('e'));
    table.gone(dead.id);
    assert.deepEqual(ran, ['a', 'b', 'c', 'e']);
});

test('a fenced thread opens no end: neither a free one nor one whose holder was gone', ()=>{
    const table = tableOf(4);
    const words = new Int32Array(new SharedArrayBuffer(16));
    const zombie = table.join();
    table.fence(zombie.id);
    assert.throws(()=>openEnd(words, 0, 2, zombie, 'an end'), Fenced);
    assert.equal(words[0], 0, 'the free end not taken');
    const dead = table.join();
    openEnd(words, 0, 2, dead, 'an end');
    table.gone(dead.id);
    assert.throws(()=>openEnd(words, 0, 2, zombie, 'an end'), Fenced);
    assert.equal(words[0], dead.id, 'the dead one\'s end not taken over by a zombie');
    openEnd(words, 0, 2, table.join(), 'an end');
});

test('an end\'s call says itself inside before it looks at its fence: a fence that lands just'
    + ' before the word is written is seen, the call refused and the word cleared', ()=>{
    const table = tableOf(4);
    const words = new Int32Array(new SharedArrayBuffer(16));
    const thread = table.join();
    const end = openEnd(words, 0, 2, thread, 'an end');
    const compareExchange = Atomics.compareExchange;
    // The gone's fence between the thread's last look and its mark in the word:
    // a thread that looked first would go on, the gone having read the word 0.
    /** @type {any} */ (Atomics).compareExchange = (/** @type {any[]} */ ...args)=>{
        if (args[0] === words && args[1] === 1 && args[3] === thread.id)
        {
            Atomics.compareExchange = compareExchange;
            table.fence(thread.id);
        }
        return /** @type {any} */ (compareExchange)(...args);
    };
    try
    {
        assert.throws(()=>end.enter(), Fenced);
    }
    finally
    {
        Atomics.compareExchange = compareExchange;
    }
    assert.equal(words[1], 0, 'refused: not left inside');
});

test('a former owner of an end, fenced, that calls in while the owner after it is inside leaves'
    + ' that owner said inside: it marks only a free word and clears only its own mark', ()=>{
    const table = tableOf(4);
    const words = new Int32Array(new SharedArrayBuffer(16));
    const old = table.join();
    const former = openEnd(words, 0, 2, old, 'an end');
    table.gone(old.id);
    const owner = table.join();
    const now = openEnd(words, 0, 2, owner, 'an end');
    now.enter();
    assert.equal(words[1], owner.id);
    assert.throws(()=>former.enter(), Fenced);
    assert.equal(words[1], owner.id, 'the owner inside is still said inside');
    now.leave();
    assert.equal(words[1], 0);
    // Its mark made while the word was free, and cleared: the owner enters after.
    assert.throws(()=>former.enter(), Fenced);
    assert.equal(words[1], 0);
    now.enter();
    assert.equal(words[1], owner.id);
    former.leave();
    assert.equal(words[1], owner.id, 'a leave of a call never entered clears nothing');
    now.leave();
});

test('where the thread may not block, a wait for a fenced thread to leave spins with no pause',
    ()=>{
        const table = tableOf(1);
        let inside = 2000;
        assert.equal(asOnAPage(()=>table.left(()=>inside-- > 0)), true,
            'left, and no pause asked of a thread that may not block');
        const started = performance.now();
        assert.equal(asOnAPage(()=>table.left(()=>true, 20)), false);
        assert.ok(performance.now() - started >= 20, 'the bound kept, spinning');
    });
