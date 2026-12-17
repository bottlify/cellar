/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { replacing } from './test.fixture.js';
import { GONE_BOUND_MS } from './identity.js';
import { STOPPED } from './frames.fixture.js';

const atomics = /** @type {any} */ (Atomics);
const names = Object.getOwnPropertyNames(Atomics).filter(name=>name !== 'toString'
    && typeof atomics[name] === 'function');

/**
 * `work` run as a thread that ends after `steps` operations on shared memory: every one
 * after them throws `STOPPED`, until `work` is unwound. Whether it ended.
 *
 * @param {number | ((name: string, args: any[]) => boolean)} steps
 * @param {() => unknown} work
 */
export const endingAfter = (steps, work)=>{
    const saved = Object.fromEntries(names.map(name=>[name, atomics[name]]));
    let made = 0;
    for (const name of names)
    {
        atomics[name] = (/** @type {unknown[]} */ ...args)=>{
            if (typeof steps === 'function' && steps(name, args))
            {
                steps = made + 1;
            }
            if (++made > (typeof steps === 'number' ? steps : Infinity))
            {
                throw STOPPED;
            }
            return saved[name](...args);
        };
    }
    try
    {
        work();
        return false;
    }
    catch (e){
        if (e !== STOPPED)
        {
            throw e;
        }
        return true;
    }
    finally
    {
        Object.assign(atomics, saved);
    }
};

/**
 * Advance the clock through contention. Let the frames lock go on the second
 * look, after lockOwned has seen its holder for the full bound.
 * @template T @param {Int32Array} lock @param {() => T} work
 */
export const throughBound = (lock, work)=>{
    let now = performance.now();
    let seen = 0;
    return replacing(performance, 'now', ()=>{
        if (Atomics.load(lock, 1) && ++seen >= 2)
        {
            Atomics.store(lock, 1, 0);
        }
        return now += GONE_BOUND_MS + 1;
    }, work);
};

/**
 * Stop a fresh opening after each successive atomic operation, including
 * the first run that completes. Bound the sweep in case the work starts waiting.
 * @param {(step: number) => Promise<boolean>} run whether the opening stopped
 */
export const eachStop = async run=>{
    for (let step = 1; step <= 300; step++)
    {
        if (!await run(step))
        {
            return;
        }
    }
    throw new Error('the stop sweep did not reach completion');
};
