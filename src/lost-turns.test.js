/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { turning } from './bell.js';
import { createTurns, losesWakes } from './lost-turns.js';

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
