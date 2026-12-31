/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { loopLateness, turning } from './bell.js';
import { createDeadlines, createLateness, createTurns, createWakeTurns, losesWakes }
    from './lost-turns.js';

/** Timers on a clock moved by hand, one at a time. */
const byHand = ()=>{
    let now = 0;
    /** @type {{ at: number, fire: () => void } | null} */
    let armed = null;
    /** @type {number[]} */
    const fired = [];
    return { fired,
        later: (/** @type {() => void} */ fire, /** @type {number} */ ms)=>{
            assert.equal(armed, null, 'one timer at a time');
            armed = { at: now + ms, fire };
        },
        to(/** @type {number} */ ms){
            while (armed !== null && armed.at <= ms)
            {
                const { at, fire } = armed;
                now = at;
                armed = null;
                fired.push(at);
                fire();
            }
            now = ms;
        } };
};

test('while a wait sleeps the loop turns, never further apart than a frame, and stops a while'
    + ' after none does', ()=>{
    const host = byHand();
    let asleep = true;
    const turns = createTurns(()=>asleep, host.later);
    turns.began();
    host.to(100);
    assert.deepEqual(host.fired, [8, 16, 32, 48, 64, 80, 96]);
    asleep = false;
    host.to(10_000);
    const last = /** @type {number} */ (host.fired.at(-1));
    assert.ok(last > 500 && last < 1500, `the last at ${last}`);
    // And begins again with the next.
    asleep = true;
    turns.began();
    host.to(10_020);
    assert.equal(host.fired.at(-1), 10_016);
});

test('waits begun again and again arm no timer of their own', ()=>{
    const host = byHand();
    let armed = 0;
    const turns = createTurns(()=>true, (fire, ms)=>{
        armed++;
        host.later(fire, ms);
    });
    for (let ms = 0; ms < 80; ms++)
    {
        for (let n = 0; n < 100; n++)
        {
            turns.began();
        }
        host.to(ms);
    }
    assert.ok(armed <= 11, `${armed} timers for 8,000 waits`);
});

test('a worker of WebKit\'s alone loses wakes', ()=>{
    const scopeOf = (/** @type {string} */ userAgent, more = {})=>{
        class WorkerGlobalScope {
            WorkerGlobalScope = WorkerGlobalScope;

            navigator = { userAgent };
        }
        return Object.assign(new WorkerGlobalScope(), more);
    };
    const safari = 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2'
        + ' Safari/605.1.15';
    assert.equal(losesWakes(scopeOf(safari)), true);
    assert.equal(losesWakes(scopeOf('AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0'
        + ' Safari/537.36')), false);
    assert.equal(losesWakes(scopeOf('Gecko/20100101 Firefox/146.0')), false);
    assert.equal(losesWakes(scopeOf(safari, { process: {} })), false);
    assert.equal(losesWakes({ navigator: { userAgent: safari } }), false, 'a page\'s own thread');
    assert.equal(losesWakes(globalThis), false);
});

test('where no wake is lost a promise is handed on as it is', ()=>{
    const promise = Promise.resolve(1);
    assert.equal(turning(promise), promise);
});

test('a turn of WebKit\'s is made once for each asked, by its wake, and once in 8 ms by a timer or'
    + ' a message to the thread itself, whichever is first', async()=>{
    let now = 0;
    /** @type {(() => void)[]} */
    const timers = [];
    /** @type {(() => void)[]} */
    const messages = [];
    let asked = 0;
    let made = 0;
    const turn = createWakeTurns(()=>made++, { woken: ()=>Promise.resolve(),
        later: then=>timers.push(then), inRow: then=>messages.push(then), now: ()=>now });
    const ask = async()=>{
        turn();
        asked++;
        await Promise.resolve();
    };
    const arrive = (/** @type {(() => void)[]} */ of)=>of.splice(0).forEach(then=>then());
    // The first waits for a timer; a flood of messages lets none come, and its own is in the row.
    await ask();
    assert.deepEqual([made, timers.length, messages.length], [0, 1, 1]);
    arrive(messages);
    assert.equal(made, 1);
    // The next go on by their wakes, the timer that came too late making none.
    await ask();
    await ask();
    assert.deepEqual([made, timers.length], [3, 1]);
    arrive(timers);
    assert.equal(made, 3);
    // After one a message made, the next leaves the row alone, however late it is.
    now = 100;
    await ask();
    arrive(messages);
    now = 200;
    await ask();
    assert.deepEqual([made, messages.length], [asked, 0]);
    now = 300;
    await ask();
    assert.equal(messages.length, 1);
    arrive(timers);
    arrive(messages);
    assert.equal(made, asked);
    // Ever so many, their timers and messages in any order, some late by many turns.
    let state = 7;
    const chance = (/** @type {number} */ of)=>(state = state * 48271 % 2147483647) % of === 0;
    for (let n = 0; n < 5000; n++)
    {
        now += chance(3) ? 5 : 0;
        await ask();
        chance(4) && arrive(timers);
        chance(5) && arrive(messages);
        assert.ok(made <= asked && made >= asked - 1, `${made} of ${asked}`);
    }
    arrive(messages);
    arrive(timers);
    assert.equal(made, asked);
});

test('a thread that turns once a picture is sent a message now and then, one that turns on and on'
    + ' once in 8 ms', async()=>{
    let now = 0;
    let sent = 0;
    /** @type {(() => void)[]} */
    let timers = [];
    const turn = createWakeTurns(()=>{}, { woken: ()=>Promise.resolve(),
        later: then=>timers.push(then), inRow: ()=>sent++, now: ()=>now });
    /** Turns `every` ms apart for a second: the messages sent. */
    const second = async(/** @type {number} */ every)=>{
        sent = 0;
        for (const end = now + 1000; now < end; now += every)
        {
            turn();
            await Promise.resolve();
            const due = timers;
            timers = [];
            due.forEach(then=>then());
        }
        return sent;
    };
    const pictures = await second(16);
    assert.ok(pictures >= 8 && pictures <= 12, `${pictures} messages for 60 pictures`);
    const flood = await second(1);
    assert.ok(flood > 100, `${flood} for a thousand turns`);
});

test('a turn where no wait can be made is a timer\'s', ()=>{
    let made = 0;
    const turn = createWakeTurns(()=>made++, { woken: ()=>null, later: then=>then(),
        inRow: ()=>{}, now: ()=>0 });
    turn();
    turn();
    assert.equal(made, 2);
});

test('how late a loop came to its waits is kept: its longest turn, its timer, and a wait asleep on'
    + ' though its word had moved', ()=>{
    let now = 1000;
    const late = createLateness(()=>now);
    const host = byHand();
    let held = 0;
    const turns = createTurns(()=>true, (fire, ms)=>host.later(()=>{
        now += held;
        held = 0;
        fire();
    }, ms), late.looked);
    const to = (/** @type {number} */ ms)=>{
        now = 1000 + ms;
        host.to(ms);
    };
    turns.began();
    const words = new Int32Array(new SharedArrayBuffer(4));
    const sleeper = /** @type {any} */ ({ words, index: 0, seen: 0, movedAt: 0 });
    late.asleep.push(sleeper);
    to(8);
    assert.deepEqual([late.said.timerMs, sleeper.movedAt], [0, 0]);
    // Moved, and nobody told the loop: the timer sees it at its next turn.
    Atomics.store(words, 0, 1);
    held = 40;
    to(16);
    assert.deepEqual([late.said.timerMs, late.said.timerAt], [40, 1056]);
    assert.equal(sleeper.movedAt, 1056);
    now = 2070;
    late.woke(sleeper.movedAt);
    late.turnBegan();
    now = 2100;
    late.turnOver();
    late.turnBegan();
    now = 2105;
    late.turnOver();
    assert.deepEqual(late.said, { turnMs: 30, turnAt: 2100, timerMs: 40, timerAt: 1056,
        asleepMs: 1014, asleepAt: 2070, lost: 1 });
    // No platform that loses no wakes keeps any.
    assert.equal(loopLateness(), null);
});

test('the deadlines of a thread\'s waits have one timer, however many waits woken before their time'
    + ' there were, and wake what sleeps there at the earliest', async()=>{
    let now = 0;
    /** @type {{ at: number, then: () => void }[]} */
    let timers = [];
    /** @type {(() => void) | null} */
    let beaten = null;
    let beats = 0;
    const due = createDeadlines({ now: ()=>now,
        later: (then, ms)=>timers.push({ at: now + ms, then }),
        beat: ()=>{
            beats++;
            return new Promise(resolve=>{
                beaten = ()=>resolve(undefined);
            });
        } });
    const to = (/** @type {number} */ ms)=>{
        now = ms;
        const passed = timers.filter(timer=>timer.at <= now);
        timers = timers.filter(timer=>timer.at > now);
        passed.forEach(timer=>timer.then());
    };
    const words = new Int32Array(new SharedArrayBuffer(16));
    const asleep = (/** @type {number} */ index)=>{
        const one = { woken: false };
        void /** @type {any} */ (Atomics).waitAsync(words, index, 0).value.then(()=>{
            one.woken = true;
        });
        return one;
    };
    const settled = ()=>new Promise(resolve=>setTimeout(resolve, 5));
    // Ten thousand waits of a minute on one word, each over at once.
    for (let k = 0; k < 10_000; k++)
    {
        now += 0.01;
        due.add(words, 0, now + 60_000);
    }
    assert.deepEqual([timers.length, due.size(), beats], [1, 1, 1]);
    // One sooner on another word: its own time, and the others' still.
    const [soon, later] = [asleep(1), asleep(0)];
    due.add(words, 1, 104);
    to(103.5);
    await settled();
    assert.equal(soon.woken, false);
    to(105);
    await settled();
    assert.deepEqual([soon.woken, later.woken, due.size()], [true, false, 1]);
    // No timer comes, as in a flood of messages: what runs meanwhile looks, or the beat does.
    const [third, fourth] = [asleep(2), asleep(3)];
    due.add(words, 2, 110);
    now = 111;
    due.look();
    await settled();
    assert.equal(third.woken, true);
    due.add(words, 3, 120);
    now = 700;
    /** @type {any} */ (beaten)();
    await settled();
    assert.deepEqual([fourth.woken, later.woken, beats], [true, false, 2]);
    to(70_000);
    await settled();
    assert.deepEqual([later.woken, due.size(), timers.length], [true, 0, 0]);
});
