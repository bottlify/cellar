/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { createTurns, losesWakes } from './lost-turns.js';

/** A host of timers on a clock moved by hand. */
const byHand = ()=>{
    let now = 0;
    /** @type {{ at: number, fire: () => void } | null} */
    let armed = null;
    /** @type {number[]} */
    const fired = [];
    return { fired,
        setTimeout: (/** @type {() => void} */ fire, /** @type {number} */ ms)=>{
            assert.equal(armed, null, 'one timer at a time');
            return armed = { at: now + ms, fire };
        },
        clearTimeout: (/** @type {any} */ timer)=>{
            assert.equal(timer, armed);
            armed = null;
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

test('while a wait sleeps the loop turns, soon after it began and then ever further apart, and no'
    + ' more once none does', ()=>{
    const host = byHand();
    let asleep = true;
    const turns = createTurns(()=>asleep, host);
    turns.began();
    host.to(300);
    assert.deepEqual(host.fired, [1, 3, 7, 15, 31, 63, 127, 191, 255]);
    // Another begins amid a long gap: it is not left to its end.
    turns.began();
    host.to(302);
    assert.equal(host.fired.at(-1), 301);
    asleep = false;
    host.to(10_000);
    assert.equal(host.fired.filter(at=>at > 302).length, 1, 'the one armed, and none after it');
});

test('waits begun again and again leave a timer near as it is', ()=>{
    const host = byHand();
    let armed = 0;
    const turns = createTurns(()=>true, { ...host, setTimeout: (fire, ms)=>{
        armed++;
        return host.setTimeout(fire, ms);
    } });
    for (let n = 0; n < 1000; n++)
    {
        turns.began();
    }
    assert.equal(armed, 1);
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
