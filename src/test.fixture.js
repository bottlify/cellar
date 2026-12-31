/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The one `test` every suite takes (lint refuses `node:test`'s own): each test
 * has a time limit of its own, `TEST_TIMEOUT_MS` unless it says another. The
 * limit is the test's, never the file's: a runner's `--test-timeout` would cap
 * a file's tests added up as well, and a file of many slow-machine seconds
 * would fail with none of its tests slow.
 */

import { afterEach, test as nodeTest } from 'node:test';

import { watchSegments } from './buddy.js';
import { useCore } from './core.js';

// `CELLAR_CORE=1`: every test over the walks written in Rust (`core.js`).
useCore(process.env.CELLAR_CORE === '1');

/**
 * Every keeper a test opened, looked at as the test ends: a segment that reaches past its room
 * lists stays so, whatever the test asked of it. Held weakly, for the tests of what is let go of.
 *
 * @type {WeakRef<object>[]}
 */
let keepers = [];
/** @type {WeakMap<object, () => string | null>} */
const looks = new WeakMap();
watchSegments.opened = (keeper, pastLists)=>{
    looks.set(keeper, pastLists);
    keepers.push(new WeakRef(keeper));
};
afterEach(()=>{
    keepers = keepers.filter(keeper=>keeper.deref() !== undefined);
    for (const keeper of keepers)
    {
        const one = keeper.deref();
        const said = one === undefined ? null : looks.get(one)?.() ?? null;
        if (said !== null)
        {
            keepers = [];
            throw new Error(`a keeper left not whole: ${said}`);
        }
    }
});

/** A test takes 30 s at most; its limit leaves room over that, as a hung one still fails. */
export const TEST_TIMEOUT_MS = 40_000;

/**
 * `node:test`'s `test`, its options given a timeout where they have none.
 *
 * @param {string} name
 * @param {import('node:test').TestOptions | import('node:test').TestFn} [options]
 * @param {import('node:test').TestFn} [fn]
 */
const limited = (name, options, fn)=>(typeof options === 'function'
    ? nodeTest(name, { timeout: TEST_TIMEOUT_MS }, options)
    : nodeTest(name, { timeout: TEST_TIMEOUT_MS, ...options }, fn));

/**
 * `work` run with `object[key]` replaced by `value`, put back once `work` (or the
 * promise it answers) settles.
 *
 * @template T @param {any} object @param {string} key @param {unknown} value
 * @param {() => T} work @returns {T}
 */
export const replacing = (object, key, value, work)=>{
    const was = object[key];
    object[key] = value;
    let answer;
    try
    {
        answer = work();
    }
    catch (e){
        object[key] = was;
        throw e;
    }
    if (typeof (/** @type {any} */ (answer))?.then !== 'function')
    {
        object[key] = was;
        return answer;
    }
    return /** @type {T} */ (/** @type {any} */ (answer).finally(()=>{
        object[key] = was;
    }));
};

/**
 * `work` run as on a page's own thread, where `mayWait()` is false: `Atomics.wait`
 * throws what a cross-origin isolated page's does.
 *
 * @template T @param {() => T} work @returns {T}
 */
export const asOnAPage = work=>replacing(Atomics, 'wait', ()=>{
    throw new TypeError('Atomics.wait cannot be called in this context');
}, work);

/**
 * `work` run with `performance.now` stopped where it is: a wait's deadline never
 * comes, so a wait that would sleep past its look does, however fast the look.
 *
 * @template T @param {() => T} work @returns {T}
 */
export const clockStopped = work=>{
    const now = performance.now();
    return replacing(performance, 'now', ()=>now, work);
};

export const test = Object.assign(limited, { before: nodeTest.before, after: nodeTest.after,
    beforeEach: nodeTest.beforeEach, afterEach: nodeTest.afterEach, skip: nodeTest.skip,
    todo: nodeTest.todo });
export default test;
