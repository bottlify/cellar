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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Fenced, GONE_BOUND_MS, identitiesBytes, openIdentities, placeOfId } from './identity.js';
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
    assert.deepEqual(table.figures(), { live: 2, fenced: 0, fencedEver: 1, boundsReached: 0 });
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
