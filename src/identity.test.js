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

import { asOnAPage, replacing, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { WrongLayout } from './bytes.js';
import { CannotWait } from './bell.js';
import { Fenced, GONE_BOUND_MS, LockHeld, breakOwned, identitiesBytes, lockOwned, openEnd,
    openIdentities, placeOfId, unlockOwned } from './identity.js';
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
    assert.throws(()=>openIdentities({ memory: new SharedArrayBuffer(identitiesBytes({ count: 2 })),
        at: 0, count: 0 }), RangeError);
});

test('a fenced thread still inside a call: waited for until it leaves, or for the bound', ()=>{
    const table = tableOf(2);
    const { id } = table.join();
    table.fence(id);
    let inside = 3;
    assert.equal(table.left(()=>inside-- > 0, id), true, 'it left');
    const started = performance.now();
    assert.equal(table.left(()=>true, id, 50), false, 'it did not, within the bound');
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
    const memory = new SharedArrayBuffer(identitiesBytes({ count: 4 }));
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
        const { id } = table.join();
        table.fence(id);
        let inside = 2000;
        assert.equal(asOnAPage(()=>table.left(()=>inside-- > 0, id)), true,
            'left, and no pause asked of a thread that may not block');
        const started = performance.now();
        assert.equal(asOnAPage(()=>table.left(()=>true, id, 20)), false);
        assert.ok(performance.now() - started >= 20, 'the bound kept, spinning');
    });

test('a thread known to be over is waited for by no repair, on whichever thread: its word says it',
    ()=>{
        const memory = new SharedArrayBuffer(identitiesBytes({ count: 4 }));
        const [here, there] = [0, 1].map(()=>openIdentities({ memory, at: 0, count: 4 }));
        const dead = here.join();
        const live = there.join();
        const lock = new Int32Array(new SharedArrayBuffer(4));
        lockOwned(lock, 0, dead, null, 'a lock');
        // Another thread meets the dead one's lock while its gone is still at the repairs.
        let took = -1;
        here.onGone(here.join().id, ()=>{
            const started = performance.now();
            lockOwned(lock, 0, live, null, 'a lock');
            took = performance.now() - started;
        });
        here.gone(dead.id, { ended: true });
        assert.ok(took >= 0 && took < 100, `${took} ms`);
        assert.equal(there.figures().boundsReached, 1, 'broken, not left');
        assert.equal(here.live(dead.id), false);
        assert.equal(here.freed(dead.id), true);
        // One said gone and not known to be over is waited for, till that is told.
        const other = here.join();
        there.fence(other.id);
        assert.equal(there.left(()=>true, other.id, 30), false);
        assert.throws(()=>other.check(), Fenced);
    });

/** A lock word of its own. */
const lockWord = ()=>new Int32Array(new SharedArrayBuffer(4));

/**
 * `work` run with a clock that moves `stepMs` each time it is read, `onRead` run
 * at each read: a wait's bound comes after a few looks, not a second of spinning.
 *
 * @template T @param {number} stepMs @param {() => void} onRead @param {() => T} work
 */
const clockStepping = (stepMs, onRead, work)=>{
    let now = performance.now();
    return replacing(performance, 'now', ()=>{
        onRead();
        return (now += stepMs);
    }, work);
};

test('an owned lock: taken free, let go of by its holder only; one held by a thread said gone'
    + ' is repaired once and broken on the way, whatever its repair did', ()=>{
    const table = tableOf(4, 5);
    const [a, b, c] = [table.join(), table.join(), table.join()];
    const words = lockWord();
    lockOwned(words, 0, a, null, 'a lock');
    assert.equal(words[0], a.id);
    assert.equal(unlockOwned(words, 0, b), false, 'not b\'s to let go of');
    assert.equal(unlockOwned(words, 0, a), true);
    assert.equal(unlockOwned(words, 0, a), false, 'let go of once');
    assert.equal(words[0], 0);
    // b dies holding it, and is fenced: a's take repairs it, once, then takes it.
    lockOwned(words, 0, b, null, 'a lock');
    table.fence(b.id);
    /** @type {number[]} */
    const repaired = [];
    lockOwned(words, 0, a, holder=>{
        repaired.push(holder);
        assert.ok(repaired.length < 3, 'a repair run again and again');
        // A repair that mends what it had and leaves the word: broken all the same.
    }, 'a lock');
    assert.deepEqual(repaired, [b.id]);
    assert.equal(words[0], a.id);
    assert.equal(unlockOwned(words, 0, b), false, 'the zombie lets go of nothing of a\'s');
    assert.equal(unlockOwned(words, 0, a), true);
    // With no repair, and one whose holder's place was freed and joined again.
    lockOwned(words, 0, c, null, 'a lock');
    table.gone(c.id);
    const d = table.join();
    lockOwned(words, 0, d, null, 'a lock');
    assert.equal(words[0], d.id);
    assert.equal(unlockOwned(words, 0, d), true);
    // breakOwned: the holder waited out, the word cleared; nothing where it holds none. It
    // fences nothing: its caller fenced the holder.
    lockOwned(words, 0, a, null, 'a lock');
    assert.equal(breakOwned(words, 0, a.id, table), true);
    assert.equal(table.live(a.id), true, 'not fenced by it');
    assert.equal(breakOwned(words, 0, a.id, table), false);
    assert.equal(words[0], 0);
});

test('an owned lock held by a live thread is LockHeld past the bound, on a worker and on a'
    + ' page; a waiter fenced meanwhile stops with Fenced', ()=>{
    const table = tableOf(4);
    const [a, b] = [table.join(), table.join()];
    const words = lockWord();
    lockOwned(words, 0, b, null, 'a lock');
    for (const onAPage of [false, true])
    {
        let looks = 0;
        const take = ()=>clockStepping(100, ()=>{
            looks++;
        }, ()=>lockOwned(words, 0, a, null, 'a lock'));
        assert.throws(onAPage ? ()=>asOnAPage(take) : take, (/** @type {any} */ e)=>e instanceof LockHeld
            && e.holder === b.id && e.lock === 'a lock' && e.waitedMs > GONE_BOUND_MS);
        assert.ok(looks > 10 && looks < 20, `${looks} looks at the clock`);
    }
    // Self: not reentrant, held past the bound like any.
    assert.throws(()=>clockStepping(100, ()=>{}, ()=>lockOwned(words, 0, b, null, 'a lock')),
        LockHeld);
    assert.throws(()=>clockStepping(100, ()=>table.fence(a.id),
        ()=>lockOwned(words, 0, a, null, 'a lock')), Fenced);
    assert.equal(words[0], b.id, 'the live holder\'s still');
});

test('a thread that may not block waits for an owned lock passed from holder to holder no'
    + ' longer than the bound in all: CannotWait; a worker waits its turn', ()=>{
    const table = tableOf(4);
    const [a, b, c] = [table.join(), table.join(), table.join()];
    const words = lockWord();
    for (const onAPage of [true, false])
    {
        let looks = 0;
        Atomics.store(words, 0, b.id);
        // Each look at the clock finds another holder; after 40 looks (4 s) it is let go of.
        const take = ()=>clockStepping(100, ()=>{
            looks++;
            Atomics.store(words, 0, looks >= 40 ? 0 : looks % 2 === 0 ? b.id : c.id);
        }, ()=>lockOwned(words, 0, a, null, 'a lock'));
        if (onAPage)
        {
            assert.throws(()=>asOnAPage(take), (/** @type {any} */ e)=>e instanceof CannotWait
                && /a lock: a lock passed from holder to holder/.test(e.message));
            assert.ok(looks > 10 && looks < 20, `${looks} looks: the bound kept`);
        }
        else
        {
            take();
            assert.equal(words[0], a.id, 'taken once let go of');
            assert.equal(unlockOwned(words, 0, a), true);
        }
    }
});

test('a table made before identity release wakes is refused in either direction', ()=>{
    const memory = new SharedArrayBuffer(identitiesBytes({ count: 4 }));
    const head = new Int32Array(memory);
    head[0] = 4;
    assert.throws(()=>openIdentities({ memory, at: 0, count: 4 }), WrongLayout);
    assert.equal(head[0], 4);
    head[0] = 0;
    openIdentities({ memory, at: 0, count: 4 });
    assert.ok(head[0] < 0);
    assert.throws(()=>openIdentities({ memory, at: 0, count: 3 }), /4 places/);
});
