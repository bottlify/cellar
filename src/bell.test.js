/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { asOnAPage, replacing, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Session } from 'node:inspector/promises';
import { Worker } from 'node:worker_threads';
import { CannotWait, createDoorbell, createSpin, createTimers, deadlineOf, learnt, mayWait,
    nextLooks, openDoorbell, ownSpin, publish, serveWhileWaiting, spinUpTo,
    waitFor, waitForAsync, wake } from './bell.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';

const WORD = 0;
const SLEEPS = 1;
const CLOSED = 2;

test('a side that moves a word notifies only while a wait sleeps on it', { timeout: 10000 },
    async()=>{
        const words = new Int32Array(new SharedArrayBuffer(12));
        assert.equal(publish(words, WORD, 1, SLEEPS), false, 'nobody sleeps: no notify');
        const waiting = waitForAsync(words, WORD, 1, SLEEPS, performance.now() + 5000);
        assert.equal(Atomics.load(words, SLEEPS), 1, 'the wait counted itself before it slept');
        assert.equal(publish(words, WORD, 2, SLEEPS), true);
        assert.equal(await waiting, 'woke');
        assert.equal(Atomics.load(words, SLEEPS), 0, 'and took itself off when it woke');
        assert.equal(wake(words, WORD, SLEEPS), false);
    });

test('a wait ends at once on a word already moved, at its deadline, and on the closed word',
    async()=>{
        const words = new Int32Array(new SharedArrayBuffer(12));
        assert.equal(waitFor(words, WORD, 5, SLEEPS), 'moved');
        assert.equal(waitFor(words, WORD, 0, SLEEPS, performance.now() + 5), 'timed-out');
        const soon = performance.now() + 5;
        assert.equal(await waitForAsync(words, WORD, 0, SLEEPS, soon), 'timed-out');
        Atomics.store(words, CLOSED, 1);
        assert.equal(waitFor(words, WORD, 0, SLEEPS, Infinity, undefined, CLOSED), 'closed');
        assert.equal(await waitForAsync(words, WORD, 0, SLEEPS, Infinity, CLOSED), 'closed');
        assert.equal(Atomics.load(words, SLEEPS), 0);
    });

/**
 * Two threads hand a turn back and forth through one word each way, each
 * waiting without a look first: every turn is a sleep and a wake that must
 * not be lost between the look and the sleep. A lost one leaves the sleeper
 * to its two-second deadline, every turn, and the test's own timeout fails it
 * long before 20 000 turns are done (the waits block their workers, never this
 * thread, whose timer must run; the deadline lets their thread end).
 */
test('no wake is lost between a wait\'s last look and its sleep', { timeout: 40_000 }, async()=>{
    const turns = 20000;
    const ping = createDoorbell();
    const pong = createDoorbell();
    /**
     * @param {boolean} first @param {import('./bell.js').DoorbellMemory} there
     * @param {import('./bell.js').DoorbellMemory} here
     */
    const side = (first, there, here)=>new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        import(workerData.bell).then(({ openDoorbell })=>{
            const there = openDoorbell(workerData.there);
            const here = openDoorbell(workerData.here);
            let woke = 0;
            let notified = 0;
            for (let turn = 0; turn < workerData.turns; turn++)
            {
                if (workerData.first && here.ring()) notified++;
                const end = there.wait(turn, 2000, 0);
                if (end === 'timed-out') throw new Error('both sides asleep at turn ' + turn);
                if (end === 'woke') woke++;
                if (!workerData.first && here.ring()) notified++;
            }
            parentPort.postMessage({ woke, notified });
        });`, { eval: true, workerData: { bell: new URL('./bell.js', import.meta.url).href,
        first, there, here, turns } });
    const workers = [side(true, pong, ping), side(false, ping, pong)];
    // Two sides asleep for good must not keep the test's process alive.
    workers.forEach(worker=>worker.unref());
    try
    {
        const [first, second] = /** @type {{ woke: number, notified: number }[]} */ (
            await Promise.all(workers.map(worker=>new Promise((resolve, reject)=>{
                worker.once('message', resolve);
                worker.once('error', reject);
            }))));
        assert.ok(first.woke + second.woke > 0, 'a side did sleep and was woken');
        // A side notifies only a wait that counted itself asleep: never more
        // notifies than the other side's waits that ended so.
        assert.ok(first.notified <= second.woke && second.notified <= first.woke,
            JSON.stringify({ first, second }));
    }
    finally
    {
        await Promise.all(workers.map(worker=>worker.terminate()));
    }
});

test('a timeout or a spin that is not a number is refused, not a wait that never sleeps', async()=>{
    const words = new Int32Array(new SharedArrayBuffer(12));
    assert.throws(()=>deadlineOf(NaN), RangeError);
    assert.throws(()=>waitFor(words, WORD, 0, SLEEPS, NaN), RangeError);
    assert.throws(()=>waitFor(words, WORD, 0, SLEEPS, Infinity, NaN), RangeError);
    await assert.rejects(waitForAsync(words, WORD, 0, SLEEPS, NaN), RangeError);
    assert.throws(()=>openDoorbell(createDoorbell()).wait(0, NaN), RangeError);
    assert.equal(Atomics.load(words, SLEEPS), 0);
});

test('a wait whose sleep throws (a thread that may not block) takes itself off the count', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(12));
    const wait = Atomics.wait;
    Atomics.wait = ()=>{
        throw new TypeError('Atomics.wait cannot be called in this context');
    };
    try
    {
        assert.throws(()=>waitFor(words, WORD, 0, SLEEPS, Infinity, 0), CannotWait,
            'Cellar\'s error, not the engine\'s');
    }
    finally
    {
        Atomics.wait = wait;
    }
    assert.equal(Atomics.load(words, SLEEPS), 0);
    assert.equal(publish(words, WORD, 1, SLEEPS), false, 'nobody counted asleep: no notify');
});

test('a wait with no deadline never reads the clock, spinning or asleep: it makes no garbage',
    async()=>{
        const words = new Int32Array(new SharedArrayBuffer(12));
        const now = performance.now;
        let readings = 0;
        performance.now = function(){
            readings++;
            return now.call(performance);
        };
        try
        {
        // Spins to its end, then sleeps until another thread moves the word.
            const mover = new Worker(`
            const { workerData } = require('node:worker_threads');
            const words = new Int32Array(workerData);
            const nap = new Int32Array(new SharedArrayBuffer(4));
            Atomics.wait(nap, 0, 0, 50);
            Atomics.store(words, 0, 1);
            Atomics.notify(words, 0);`, { eval: true, workerData: words.buffer });
            assert.equal(waitFor(words, WORD, 0, SLEEPS, Infinity, 0.05), 'woke');
            await mover.terminate();
        }
        finally
        {
            performance.now = now;
        }
        assert.equal(readings, 0);
    });

test('a spin that is not a finite time, or a deadline that is not a number, is refused', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(12));
    for (const spin of [Infinity, /** @type {any} */ ('1')])
    {
        assert.throws(()=>waitFor(words, WORD, 0, SLEEPS, Infinity, spin), RangeError);
    }
    assert.throws(()=>waitFor(words, WORD, 0, SLEEPS, /** @type {any} */ ('5')), RangeError);
    assert.equal(waitFor(words, WORD, 0, SLEEPS, performance.now() + 1, -1), 'timed-out',
        'a spin of none sleeps at once');
});

test('a spin past a second is refused: its count of looks would not end', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(12));
    assert.throws(()=>waitFor(words, WORD, 0, SLEEPS, Infinity, Number.MAX_VALUE), RangeError);
    assert.throws(()=>waitFor(words, WORD, 0, SLEEPS, Infinity, 1001), RangeError);
});

test('an asynchronous wait whose sleep throws takes itself off the count', async()=>{
    const words = new Int32Array(new SharedArrayBuffer(12));
    const waitAsync = /** @type {any} */ (Atomics).waitAsync;
    /** @type {any} */ (Atomics).waitAsync = ()=>{
        throw new TypeError('not a shared array');
    };
    try
    {
        await assert.rejects(waitForAsync(words, WORD, 0, SLEEPS, Infinity), TypeError);
    }
    finally
    {
        /** @type {any} */ (Atomics).waitAsync = waitAsync;
    }
    assert.equal(Atomics.load(words, SLEEPS), 0);
});

test('a wait on a bell past its words takes itself off the count', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(12));
    assert.throws(()=>waitFor(words, WORD, 0, SLEEPS, Infinity, 0, -1, 99), RangeError);
    assert.equal(Atomics.load(words, SLEEPS), 0);
});

test('a spin looks an eighth less after a wait that slept, down to a few hundred, and keeps twice '
    + 'what a wait that ended looking needed, up to its most', ()=>{
    const spin = createSpin(0.05);
    assert.equal(spin.most, 5000);
    assert.equal(spin.looks, 5000, 'it begins with the whole spin');
    assert.equal(learnt(spin, 5000, true), 4375);
    assert.equal(learnt({ ...spin, looks: 280 }, 280, true), 256, 'never below a few hundred');
    assert.equal(learnt({ ...spin, looks: 256 }, 3, false), 256, 'a quick wait takes nothing away');
    assert.equal(learnt({ ...spin, looks: 256 }, 1800, false), 3600, 'a longer one gives back');
    assert.equal(learnt({ ...spin, looks: 4000 }, 4500, false), 5000, 'up to its most');
    const probed = { ...spin, looks: 256, waits: 0 };
    const taken = Array.from({ length: 32 }, ()=>nextLooks(probed));
    assert.deepEqual(taken.flatMap((looks, i)=>looks === 5000 ? [i + 1] : []), [16, 32],
        'one wait in sixteen looks the whole way');
    assert.ok(taken.every(looks=>looks === 5000 || looks === 256), 'the others as learnt');
    const none = createSpin(0);
    assert.equal(none.most, 0, 'no spin is no spin');
    assert.equal(learnt(none, 0, true), 0);
    assert.throws(()=>createSpin(NaN), RangeError);
    assert.throws(()=>createSpin(1001), RangeError);
});

test('a side whose waits always end asleep learns to look little, the one in sixteen that looks '
    + 'the whole way asleep all the same', { timeout: 40_000 }, async()=>{
    // The other side moves the word only once the wait counted itself asleep,
    // and the wait before it said it ended (the third word): every wait spends
    // its whole spin, whatever the machine's speed.
    const words = new Int32Array(new SharedArrayBuffer(12));
    const mover = new Worker(`
        const { workerData } = require('node:worker_threads');
        const words = new Int32Array(workerData);
        const nap = new Int32Array(new SharedArrayBuffer(4));
        for (let n = 1; n <= 40; n++)
        {
            while (Atomics.load(words, 2) !== n - 1 || Atomics.load(words, 1) === 0)
                Atomics.wait(nap, 0, 0, 1);
            Atomics.store(words, 0, n);
            Atomics.notify(words, 0);
        }`, { eval: true, workerData: words.buffer });
    const spin = createSpin(0.05);
    /** @type {number[]} */
    const looks = [];
    for (let n = 0; n < 40; n++)
    {
        assert.equal(waitFor(words, WORD, n, SLEEPS, Infinity, spin), 'woke');
        looks.push(spin.looks);
        Atomics.store(words, 2, n + 1);
    }
    await mover.terminate();
    assert.deepEqual(looks.slice(0, 3), [4375, 3829, 3351], 'an eighth less at each');
    assert.equal(looks[29], 256, 'down to a few hundred');
    assert.equal(looks[31], 256, 'the thirty-second looked the whole way, slept all the same');
    assert.equal(looks[39], 256);
    assert.equal(spin.waits, 40);
});

test('a spin named longer or shorter keeps what it learnt: one that served no wait begins with its'
    + ' whole, one that learnt looks no more than named and learns from what it looks', ()=>{
    const spin = createSpin(0.05);
    assert.equal(spinUpTo(spin, 1), spin);
    assert.deepEqual([spin.most, spin.looks], [100_000, 100_000], 'its whole, named longer');
    spinUpTo(spin, 0.05);
    assert.deepEqual([spin.most, spin.looks], [5000, 5000], 'and shorter');
    // Its waits ended within 5000 looks: named longer it looks no longer for it, but the one
    // in sixteen that looks the whole way, and grows by what that one needed.
    assert.equal(nextLooks(spin), 5000);
    spin.looks = learnt(spin, 4000, false);
    spinUpTo(spin, 1);
    assert.deepEqual([spin.most, spin.looks], [100_000, 5000], 'no jump to its new whole');
    assert.deepEqual(Array.from({ length: 15 }, ()=>nextLooks(spin)),
        [...new Array(14).fill(5000), 100_000]);
    assert.equal(learnt(spin, 30_000, false), 60_000);
    spinUpTo(spin, 0.05);
    spin.looks = learnt(spin, 5000, true);
    spinUpTo(spin, 1);
    assert.deepEqual([spin.most, spin.looks], [100_000, 4375], 'what it learnt kept');
    spin.looks = 50_000;
    spinUpTo(spin, 0.05);
    assert.equal(nextLooks({ ...spin, waits: 0 }), 5000, 'no more than named');
    assert.equal(learnt(spin, 5000, true), 4375, 'an eighth less than it looked');
    assert.equal(learnt(spin, 100, false), 5000, 'up to its most');
    spinUpTo(spin, 0);
    assert.equal(nextLooks({ ...spin, waits: 0 }), 0, 'none named is none');
    // Named none first: it learnt nothing from waits that looked at nothing.
    const none = spinUpTo(createSpin(), 0);
    nextLooks(none);
    assert.equal(spinUpTo(none, 0.05).looks, 5000);
    assert.throws(()=>spinUpTo(spin, NaN), RangeError);
    assert.throws(()=>spinUpTo(spin, 1001), RangeError);
});

test('a wait that names no spin learns the thread\'s own: waits that end asleep teach it to look'
    + ' little', { timeout: 40_000 }, async()=>{
    // The other side moves the word only once the wait counted itself asleep,
    // and the wait before it said it ended (the third word).
    const words = new Int32Array(new SharedArrayBuffer(12));
    const mover = new Worker(`
        const { workerData } = require('node:worker_threads');
        const words = new Int32Array(workerData);
        const nap = new Int32Array(new SharedArrayBuffer(4));
        for (let n = 1; n <= 30; n++)
        {
            while (Atomics.load(words, 2) !== n - 1 || Atomics.load(words, 1) === 0)
                Atomics.wait(nap, 0, 0, 1);
            Atomics.store(words, 0, n);
            Atomics.notify(words, 0);
        }`, { eval: true, workerData: words.buffer });
    const spin = ownSpin();
    const waits = spin.waits;
    for (let n = 0; n < 30; n++)
    {
        assert.equal(waitFor(words, WORD, n, SLEEPS), 'woke');
        Atomics.store(words, 2, n + 1);
    }
    await mover.terminate();
    assert.equal(ownSpin(), spin, 'one spin a thread');
    assert.equal(spin.waits - waits, 30);
    assert.equal(spin.looks, 256, 'down to a few hundred');
});

test('a doorbell\'s waits learn their spin, up to what a wait names', { timeout: 40_000 },
    async()=>{
        const memory = createDoorbell();
        const bell = openDoorbell(memory);
        // The ringer rings only once the wait counted itself asleep and the wait
        // before it said it ended.
        const ended = new Int32Array(new SharedArrayBuffer(4));
        const ringer = new Worker(`
        const { workerData } = require('node:worker_threads');
        const words = new Int32Array(workerData.bell);
        const ended = new Int32Array(workerData.ended);
        const nap = new Int32Array(new SharedArrayBuffer(4));
        for (let n = 0; n < 3; n++)
        {
            while (Atomics.load(ended, 0) !== n || Atomics.load(words, 1) === 0)
                Atomics.wait(nap, 0, 0, 1);
            Atomics.add(words, 0, 1);
            Atomics.notify(words, 0);
        }`, { eval: true, workerData: { bell: memory.buffer, ended: ended.buffer } });
        for (let n = 0; n < 3; n++)
        {
            assert.equal(bell.wait(bell.seen()), 'woke');
            Atomics.store(ended, 0, n + 1);
        }
        await ringer.terminate();
        assert.equal(bell.spin.looks, 3351, 'an eighth less for each of three waits that slept');
        assert.equal(bell.wait(bell.seen(), 0, 0.01), 'timed-out', 'a spin named');
        assert.equal(bell.spin.waits, 4, 'is the learning one');
        assert.equal(bell.spin.most, 1000, 'up to what the wait named');
        assert.equal(bell.spin.looks, 3351, 'what it learnt kept above it');
        assert.equal(nextLooks({ ...bell.spin, waits: 0 }), 1000, 'looking no longer than named');
        assert.throws(()=>bell.wait(bell.seen(), undefined, NaN), RangeError);
    });

/**
 * Runs `work` with `run` called once, at the first `Atomics.load` of the
 * word `index` of `words`, before that load takes its value: as the other
 * side would run between a wait's look at its word and its look at the
 * closed word.
 *
 * @param {Int32Array} words @param {number} index @param {() => void} run
 * @param {() => any} work
 */
function beforeLoadOf(words, index, run, work){
    const load = Atomics.load;
    let armed = true;
    /** @type {any} */ (Atomics).load = (/** @type {any} */ array, /** @type {number} */ at)=>{
        if (armed && array.buffer === words.buffer && at === index)
        {
            armed = false;
            run();
        }
        return load(array, at);
    };
    try
    {
        return work();
    }
    finally
    {
        Atomics.load = load;
    }
}

test('a word moved before the close is moved, not closed: the wait was for it, spinning,'
    + ' asleep or on the event loop', async()=>{
    /** @param {Int32Array} words */
    const moveThenClose = words=>()=>{
        Atomics.store(words, WORD, 1);
        Atomics.store(words, CLOSED, 1);
    };
    for (const spinMs of [0.05, 0])
    {
        const words = new Int32Array(new SharedArrayBuffer(12));
        assert.equal(beforeLoadOf(words, CLOSED, moveThenClose(words),
            ()=>waitFor(words, WORD, 0, SLEEPS, Infinity, spinMs, CLOSED)), 'moved',
        `spin ${spinMs}`);
        assert.equal(Atomics.load(words, SLEEPS), 0);
    }
    const words = new Int32Array(new SharedArrayBuffer(12));
    assert.equal(await beforeLoadOf(words, CLOSED, moveThenClose(words),
        ()=>waitForAsync(words, WORD, 0, SLEEPS, Infinity, CLOSED)), 'moved', 'on the event loop');
    // Closed with the word where it was: closed, as before.
    const still = new Int32Array(new SharedArrayBuffer(12));
    assert.equal(beforeLoadOf(still, CLOSED, ()=>Atomics.store(still, CLOSED, 1),
        ()=>waitFor(still, WORD, 0, SLEEPS, Infinity, 0.05, CLOSED)), 'closed');
});

test('a wait with a deadline reads the clock before its spin and at its sleep, not as it spins',
    ()=>{
    // Read every few hundred looks, a timed wait that spun its whole spin made
    // a number on the heap each time: 33 readings for a 2 ms wait spinning 1 ms.
        const words = new Int32Array(new SharedArrayBuffer(12));
        const now = performance.now;
        let readings = 0;
        performance.now = function(){
            readings++;
            return now.call(performance);
        };
        try
        {
            assert.equal(waitFor(words, WORD, 0, SLEEPS, now.call(performance) + 2, 1),
                'timed-out');
        }
        finally
        {
            performance.now = now;
        }
        assert.ok(readings <= 3, `${readings} readings`);
        assert.equal(Atomics.load(words, SLEEPS), 0);
    });

test('a deadline shorter than the spin ends the spin early, the spin learning nothing of it', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(12));
    const spin = createSpin(1);
    const from = performance.now();
    assert.equal(waitFor(words, WORD, 0, SLEEPS, from + 0.2, spin), 'timed-out');
    assert.ok(performance.now() - from < 50, 'it did not spin the whole millisecond and more');
    assert.equal(spin.looks, spin.most,
        'a spin cut short by its deadline is no sleep to learn from');
});

test('a deadline of about the spin\'s length - one taken a few microseconds before the spin began'
    + ' - is the whole spin: a sleep after it is learnt from', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(12));
    /** @type {[number, boolean][]} */
    const cases = [[0.9, true], [0.4, false]];
    for (const [cut, learns] of cases)
    {
        const spin = createSpin(0.05);
        // The clock read once by the wait, at its start: the deadline leaves it `cut` of its
        // spin, as if read before the wait began.
        const now = performance.now;
        const start = now.call(performance);
        let first = true;
        performance.now = ()=>{
            const at = first ? start : now.call(performance);
            first = false;
            return at;
        };
        try
        {
            waitFor(words, WORD, 0, SLEEPS, start + 0.05 * cut, spin);
        }
        finally
        {
            performance.now = now;
        }
        assert.equal(spin.looks, learns ? 4375 : 5000, `a deadline of ${cut} of the spin`);
    }
});

test('a wait on the event loop that ends without sleeping makes no promise of its own', async()=>{
    // A word already moved, a deadline passed, a channel closed: answered by a
    // promise made once, where an async function made one a wait (393 bytes,
    // node).
    const words = new Int32Array(new SharedArrayBuffer(12));
    Atomics.store(words, WORD, 1);
    assert.equal(await waitForAsync(words, WORD, 0, SLEEPS), 'moved');
    assert.equal(await waitForAsync(words, WORD, 1, SLEEPS, 0), 'timed-out');
    const bytes = await bytesPerCall(()=>waitForAsync(words, WORD, 0, SLEEPS));
    assert.ok(bytes < 16, `${bytes.toFixed(1)} bytes a wait: ${allocatedWhere()}`);
});

test('waits on the event loop asleep at once hold a node thread with one timer, kept, let go with'
    + ' the last: a wait makes no timer of its own', async()=>{
    const words = new Int32Array(new SharedArrayBuffer(12));
    const made = setInterval;
    let timers = 0;
    globalThis.setInterval = /** @type {any} */ ((/** @type {any[]} */ ...args)=>{
        timers++;
        return /** @type {any} */ (made)(...args);
    });
    /** The timers that hold this thread now. */
    const holding = ()=>process.getActiveResourcesInfo().filter(one=>one === 'Timeout').length;
    try
    {
        const before = holding();
        for (let round = 0; round < 3; round++)
        {
            const waits = [0, 1, 2].map(()=>waitForAsync(words, WORD, round, SLEEPS));
            assert.equal(Atomics.load(words, SLEEPS), 3, 'all three asleep');
            const held = holding();
            publish(words, WORD, round + 1, SLEEPS);
            assert.deepEqual(await Promise.all(waits), ['woke', 'woke', 'woke']);
            assert.equal(Atomics.load(words, SLEEPS), 0);
            assert.equal(held, before + 1, 'one timer holds the thread for all of them');
            assert.equal(holding(), before, 'let go with the last');
        }
        assert.ok(timers <= 1, `${timers} timers made in three rounds`);
    }
    finally
    {
        globalThis.setInterval = made;
    }
});

test('a thread says whether it may block: a worker may, one whose Atomics.wait throws may not',
    async()=>{
        assert.equal(mayWait(), true);
        const there = await new Promise((resolve, reject)=>{
            const worker = new Worker(`
            const { parentPort, workerData } = require('node:worker_threads');
            import(workerData).then(({ mayWait })=>parentPort.postMessage(mayWait()));`,
            { eval: true, workerData: new URL('./bell.js', import.meta.url).href });
            worker.once('message', resolve);
            worker.once('error', reject);
        });
        assert.equal(there, true);
        assert.equal(asOnAPage(mayWait), false, 'a page\'s own thread, cross-origin isolated');
        assert.equal(mayWait(), true, 'put back');
        const shared = globalThis.SharedArrayBuffer;
        // @ts-ignore - removed for the test, put back below
        delete globalThis.SharedArrayBuffer;
        try
        {
            assert.equal(mayWait(), false, 'a thread without shared memory');
        }
        finally
        {
            globalThis.SharedArrayBuffer = shared;
        }
    });

test('a table of timers fires each key once at its deadline, not one cleared, and a'
    + ' key armed again its last',
async()=>{
    const timers = createTimers();
    /** @type {string[]} */
    const fired = [];
    const soon = performance.now() + 5;
    timers.arm(1, soon, ()=>fired.push('one'));
    timers.arm(2, soon, ()=>fired.push('two'));
    timers.arm(3, soon, ()=>fired.push('three, first'));
    timers.arm(3, soon, ()=>fired.push('three, again'));
    timers.clear(2);
    timers.clear(9);
    await new Promise(resolve=>setTimeout(resolve, 30));
    assert.deepEqual(fired.sort(), ['one', 'three, again']);
    // Out of the table once fired: clearing it now does nothing.
    timers.clear(1);
});

test('a blocking wait runs the thread\'s server between its sleeps, never inside itself', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(8));
    let turns = 0;
    let depth = 0;
    let deepest = 0;
    let unserve = serveWhileWaiting(()=>{
        turns++;
        depth++;
        deepest = Math.max(deepest, depth);
        // A wait inside the server does not run it again.
        waitFor(words, 1, 0, 1, deadlineOf(2), 0);
        depth--;
        if (turns === 5)
        {
            Atomics.store(words, 0, 1);
        }
    }, { sliceMs: 0.5 });
    try
    {
        assert.equal(waitFor(words, 0, 0, 1, deadlineOf(5000), 0), 'woke',
            'what the server served was what the wait waited for');
        assert.equal(turns, 5);
        assert.equal(deepest, 1, 'not run inside itself');
        assert.equal(waitFor(words, 0, 1, 1, deadlineOf(20), 0), 'timed-out');
        unserve();
        unserve = serveWhileWaiting(()=>{
            throw new Error('the server failed');
        });
        assert.throws(()=>waitFor(words, 0, 1, 1, deadlineOf(1000), 0), /the server failed/);
        assert.throws(()=>serveWhileWaiting(()=>{}, { sliceMs: 0 }), RangeError);
    }
    finally
    {
        unserve();
    }
});

test('a thread\'s servers run in every blocking wait in the order given: added or taken away'
    + ' inside a turn safely, a throw kept until the rest ran, and a turn makes nothing', async()=>{
    const words = new Int32Array(new SharedArrayBuffer(8));
    /** @type {string[]} */
    const ran = [];
    /**
     * One blocking wait whose word the turn moves: one turn of the servers. With no
     * deadline (a turn the last server ends), whose clock reading is a number made.
     */
    const turn = (deadline = deadlineOf(2000))=>{
        Atomics.store(words, 0, 0);
        return waitFor(words, 0, 0, 1, deadline, 0);
    };
    /** @type {() => void} */
    let removeSecond = ()=>{};
    /** @type {() => void} */
    let removeThird = ()=>{};
    const removeFirst = serveWhileWaiting(()=>{
        ran.push('first');
        // Taken away and added inside the turn: the second not run, the third from the next.
        removeSecond();
        removeThird = serveWhileWaiting(()=>ran.push('third'));
    });
    removeSecond = serveWhileWaiting(()=>ran.push('second'));
    let removeLast = serveWhileWaiting(()=>{
        ran.push('last');
        Atomics.store(words, 0, 1);
    });
    try
    {
        assert.equal(turn(), 'moved');
        assert.deepEqual(ran, ['first', 'last']);
        removeFirst();
        removeFirst();
        ran.length = 0;
        assert.equal(turn(), 'moved');
        assert.deepEqual(ran, ['last', 'third']);
        removeThird();
        // A server that throws: the next still runs, the error ends the wait after.
        const removeFailing = serveWhileWaiting(()=>{
            throw new Error('a server failed');
        });
        const removeAfter = serveWhileWaiting(()=>ran.push('after'));
        ran.length = 0;
        assert.throws(turn, /a server failed/);
        assert.deepEqual(ran, ['last', 'after'], 'the next served all the same');
        removeAfter();
        removeLast();
        removeLast = serveWhileWaiting(()=>{
            throw new Error('the last failed');
        });
        assert.throws(turn, e=>e instanceof AggregateError && e.errors.length === 2
            && /a server failed/.test(e.errors[0].message) && /the last failed/.test(e.errors[1].message));
        removeFailing();
        assert.throws(()=>serveWhileWaiting(/** @type {any} */ (1)), TypeError);
        // A turn of servers makes nothing of its own.
        removeLast();
        removeLast = serveWhileWaiting(()=>Atomics.store(words, 0, 1));
        const quiet = [serveWhileWaiting(()=>{}), serveWhileWaiting(()=>{})];
        const bytes = await bytesPerCall(()=>{
            turn(Infinity);
            return undefined;
        }, { calls: 2000, empty: ()=>undefined });
        quiet.forEach(remove=>remove());
        assert.ok(bytes < 1, `${bytes.toFixed(1)} bytes a turn: ${allocatedWhere()}`);
    }
    finally
    {
        removeFirst();
        removeSecond();
        removeThird();
        removeLast();
    }
});

test('a wait on a word of memory not shared: a blocking one is Cellar\'s CannotWait, counting no'
    + ' sleeper; one on the event loop answers what this thread moves', async()=>{
    const words = new Int32Array(new ArrayBuffer(12));
    assert.throws(()=>waitFor(words, WORD, 0, SLEEPS, Infinity, 0), (/** @type {any} */ e)=>
        e instanceof CannotWait && /its memory is not shared/.test(e.message));
    assert.throws(()=>waitFor(words, WORD, 0, SLEEPS, deadlineOf(1000)), CannotWait,
        'after its spin too');
    assert.equal(Atomics.load(words, SLEEPS), 0);
    assert.equal(await waitForAsync(words, WORD, 0, SLEEPS, deadlineOf(20)), 'timed-out');
    setTimeout(()=>publish(words, WORD, 1, SLEEPS), 5);
    assert.equal(await waitForAsync(words, WORD, 0, SLEEPS, deadlineOf(5000)), 'woke');
    assert.equal(Atomics.load(words, SLEEPS), 0);
});

test('a wait on the event loop ended by its owner answers closed, off the count of sleepers at'
    + ' once, and touches the doorbell no more', async()=>{
    const memory = createDoorbell();
    const bell = openDoorbell(memory);
    const words = new Int32Array(memory.buffer);
    const quit = { asleep: false, ended: false };
    const waiting = bell.waitAsync(bell.seen(), undefined, quit);
    assert.deepEqual([quit.asleep, words[memory.index + 1]], [true, 1], 'asleep, counted');
    bell.quit(quit);
    assert.equal(words[memory.index + 1], 0, 'off the count before the close returns');
    // Its memory used again at once: what the wait sees after is not its.
    words.fill(0);
    words[memory.index + 1] = 5;
    assert.equal(await waiting, 'closed');
    assert.equal(words[memory.index + 1], 5, 'nothing written after the end');
    bell.quit(quit);
    assert.equal(words[memory.index + 1], 5, 'a second end does nothing');
});

/**
 * A thread handed only a doorbell's memory - the plain `{ buffer, index }` a
 * placed doorbell answers, posted - opens it and rings it with nothing of its
 * layout: a translator's worker rings its engine's doorbell so. The rings made
 * while nobody sleeps notify nobody; one made while the owner is counted asleep
 * notifies it, and that wait ends `woke`. Neither side is owed more: a wait
 * ends `woke` with no ring notifying it where the count moved after it counted
 * itself and before its sleep (`WaitEnd`), and a ring notifies a wait whose
 * count read already held that ring, which sleeps on. So the owner waits until
 * the ringer says it notified, and the ringer rings once after saying it.
 */
test('a worker handed only a doorbell\'s memory rings it, notifying only a wait asleep',
    async()=>{
        const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
        const placed = createDoorbell({ memory, at: 128 });
        const bell = openDoorbell(placed);
        // Word 0: go; word 1: the ringer notified.
        const words = new Int32Array(new SharedArrayBuffer(8));
        const ringer = new Worker(`
            const { workerData, parentPort } = require('node:worker_threads');
            import(workerData.url).then(({ openDoorbell })=>{
                const bell = openDoorbell(workerData.bell);
                const words = new Int32Array(workerData.words);
                let notified = 0;
                for (let i = 0; i < 100; i++) notified += bell.ring() ? 1 : 0;
                parentPort.postMessage(notified);
                Atomics.wait(words, 0, 0);
                // The owner waits: rung until a ring notifies it, then said and rung
                // once more, so a wait begun before the word said it ends.
                let rings = 0;
                while (!bell.ring()) rings++;
                Atomics.store(words, 1, 1);
                bell.ring();
                parentPort.postMessage(rings);
            });`, { eval: true, workerData: { url: new URL('./bell.js', import.meta.url).href,
            bell: placed, words: words.buffer } });
        const [quiet] = await once(ringer, 'message');
        assert.equal(quiet, 0, 'nobody slept: no notify');
        assert.equal(bell.seen(), 100, 'every ring counted');
        const rang = once(ringer, 'message');
        Atomics.store(words, 0, 1);
        Atomics.notify(words, 0);
        // Asleep at once (no spin), on this thread, until the ringer says it notified:
        // the count read before the word, so a count that holds the last ring finds
        // the word said.
        const ends = new Set();
        for (;;)
        {
            const seen = bell.seen();
            if (Atomics.load(words, 1) !== 0)
            {
                break;
            }
            ends.add(bell.wait(seen, 10_000, 0));
        }
        assert.ok(ends.has('woke'), 'the wait a ring notified ends woke');
        assert.deepEqual([...ends].filter(end=>end !== 'woke' && end !== 'moved'), [],
            'no wait ran out');
        await rang;
        await ringer.terminate();
    });

test('a wait counted nowhere (sleeps -1) sleeps once, counts nothing, and ends at its deadline',
    ()=>{
        const words = new Int32Array(new SharedArrayBuffer(12));
        assert.equal(waitFor(words, WORD, 1, -1, Infinity, 0), 'moved', 'not the value: no sleep');
        const deadline = deadlineOf(20);
        assert.equal(waitFor(words, WORD, 0, -1, deadline, 0), 'woke',
            'one sleep, answered for its caller to look again');
        assert.equal(Atomics.load(words, SLEEPS), 0, 'no count moved');
        for (let end = waitFor(words, WORD, 0, -1, deadline, 0); end !== 'timed-out';
            end = waitFor(words, WORD, 0, -1, deadline, 0))
        {
            assert.equal(end, 'woke');
        }
        assert.throws(()=>asOnAPage(()=>waitFor(words, WORD, 0, -1, Infinity, 0)), CannotWait);
        assert.throws(()=>waitFor(new Int32Array(4), WORD, 0, -1, Infinity, 0),
            (/** @type {any} */ e)=>e instanceof CannotWait && /not shared/.test(e.message),
            'a word of memory not shared');
        assert.throws(()=>waitFor(words, 99, 0, -1, Infinity, 0), RangeError,
            'what else the engine refuses is its own');
        let served = 0;
        const unserve = serveWhileWaiting(()=>{
            served++;
        });
        try
        {
            assert.equal(waitFor(words, WORD, 0, -1, deadlineOf(5), 0), 'woke');
            assert.ok(served > 0, 'the thread\'s server served before the sleep');
            const from = performance.now();
            assert.equal(waitFor(words, WORD, 0, -1, deadlineOf(5000), 0), 'woke',
                'a sleep of a slice, the caller looking again');
            assert.ok(performance.now() - from < 1000, 'not the whole deadline');
            assert.equal(waitFor(words, WORD, 1, -1, Infinity, 0), 'moved',
                'not the value, with a server: no sleep');
            assert.throws(()=>asOnAPage(()=>waitFor(words, WORD, 0, -1, Infinity, 0)), CannotWait,
                'refused with a server too');
        }
        finally
        {
            unserve();
        }
    });

test('a doorbell in a buffer that ends mid-word opens and rings', ()=>{
    const memory = createDoorbell({ memory: new SharedArrayBuffer(64 + 64 + 3), at: 64 });
    const bell = openDoorbell(memory);
    const seen = bell.seen();
    bell.ring();
    assert.notEqual(bell.seen(), seen);
});

test('a doorbell past 4 GiB of a shared buffer opens and rings', ()=>{
    const at = 2 ** 32 + 64;
    const memory = createDoorbell({ memory: new SharedArrayBuffer(at + 64), at });
    const bell = openDoorbell(memory);
    const seen = bell.seen();
    bell.ring();
    assert.notEqual(bell.seen(), seen);
});

test('waits asleep at once on one doorbell and on several each end as their own, whatever record'
    + ' the thread keeps them in; one woken with its word still sleeps on', async()=>{
    const words = new Int32Array(new SharedArrayBuffer(16));
    // Word 0 waited on through bell word 2, its sleepers counted in word 1.
    /** @type {string[]} */
    const order = [];
    const first = waitForAsync(words, 0, 0, 1, Infinity, -1, 2);
    const timed = waitForAsync(words, 0, 0, 1, performance.now() + 60, -1, 2);
    const bell = openDoorbell(createDoorbell());
    const others = [0, 1, 2].map(n=>bell.waitAsync(bell.seen()).then(end=>{
        order.push(`${n} ${end}`);
    }));
    void first.then(end=>{
        order.push(`first ${end}`);
    });
    // Rung with nothing for them: both look again and sleep on.
    Atomics.add(words, 2, 1);
    Atomics.notify(words, 2);
    bell.ring();
    await Promise.all(others);
    assert.deepEqual(order, ['0 woke', '1 woke', '2 woke']);
    assert.equal(await timed, 'timed-out');
    assert.deepEqual(order.length, 3, 'the first sleeps still');
    assert.equal(Atomics.load(words, 1), 1, 'counted once');
    publish(words, 0, 1, 1, 2);
    assert.equal(await first, 'woke');
    assert.equal(Atomics.load(words, 1), 0);
});

test('an endless wait on the event loop keeps nothing of the wakes that find its word unmoved, and'
    + ' answers its last as soon after ten thousand of them as after one', async()=>{
    const session = new Session();
    session.connect();
    const heapUsed = async()=>{
        await session.post('HeapProfiler.collectGarbage');
        return process.memoryUsage().heapUsed;
    };
    const words = new Int32Array(new SharedArrayBuffer(8));
    /** @param {number} wakes */
    const wakeUnmoved = async wakes=>{
        for (let n = 0; n < wakes; n++)
        {
            // None notified: the wake before is not handed to it yet.
            while (Atomics.notify(words, 0) === 0)
            {
                await new Promise(resolve=>setImmediate(resolve));
            }
        }
    };
    const slept = waitForAsync(words, 0, 0, 1);
    let kept;
    try
    {
        await wakeUnmoved(1000);
        const before = await heapUsed();
        await wakeUnmoved(10_000);
        kept = (await heapUsed() - before) / 10_000;
    }
    finally
    {
        publish(words, 0, 1, 1);
    }
    assert.ok(kept < 16, `${kept.toFixed(1)} bytes kept a wake`);
    assert.equal(await slept, 'woke');
    assert.equal(words[1], 0, 'off the count');
    session.disconnect();
    // The turns of the queue of promises from its last ring to its answer.
    /** @type {number[]} */
    const turns = [];
    for (const wakes of [1, 10_000])
    {
        words[0] = 0;
        /** Ends the sleep of now; null until the next begins. @type {((end: string) => void) | null} */
        let sleeping = null;
        /** Rings, and gives the queue turns until `done`: how many. @param {() => boolean} done */
        const ring = async done=>{
            const end = sleeping;
            sleeping = null;
            end?.('ok');
            let turn = 0;
            for (; !done() && turn < 100_000; turn++)
            {
                await Promise.resolve();
            }
            return turn;
        };
        const waitAsync = ()=>({ async: true, value: new Promise(resolve=>{
            sleeping = resolve;
        }) });
        await replacing(/** @type {any} */ (Atomics), 'waitAsync', waitAsync, async()=>{
            let answered = false;
            waitForAsync(words, 0, 0, 1).then(()=>{
                answered = true;
            });
            for (let n = 0; n < wakes; n++)
            {
                await ring(()=>sleeping !== null);
            }
            words[0] = 1;
            turns.push(await ring(()=>answered));
        });
    }
    assert.equal(turns[1], turns[0], 'as many turns after many wakes');
});

test('a timed wait on the event loop sleeps once or twice, its last part of a millisecond too',
    async()=>{
        const bell = openDoorbell(createDoorbell());
        const real = /** @type {any} */ (Atomics).waitAsync;
        let sleeps = 0;
        const counted = (/** @type {any[]} */ ...args)=>{
            sleeps++;
            return real(...args);
        };
        await replacing(Atomics, 'waitAsync', counted, async()=>{
            for (let n = 0; n < 20; n++)
            {
                const began = performance.now();
                assert.equal(await bell.waitAsync(bell.seen(), 0.3 + n % 3), 'timed-out');
                assert.ok(performance.now() - began >= 0.3 + n % 3, 'not before its time');
            }
        });
        assert.ok(sleeps <= 40, `${sleeps} sleeps of 20 waits`);
    });

test('a sleep that fails ends its wait with the error: the promise\'s, a loop\'s told to `broke`',
    async()=>{
        const bell = openDoorbell(createDoorbell());
        await replacing(Atomics, 'waitAsync', ()=>({ async: true,
            value: Promise.reject(new Error('the sleep broke')) }), async()=>{
            await assert.rejects(bell.waitAsync(bell.seen()), /the sleep broke/);
            const told = new Promise((resolve, reject)=>{
                const quit = { asleep: false, ended: false, over: reject, broke: resolve };
                assert.equal(bell.waitOver(bell.seen(), undefined, quit), null);
            });
            assert.match(String(await told), /the sleep broke/);
        });
    });
