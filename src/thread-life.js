/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether a browser's worker has ended. `terminate()` answers at once and says nothing after: the
 * thread writes on into the run's memory, 16 ms in WebKit and 2 s in Chromium where it computes
 * (measured), and what it had, given back meanwhile, was another's by then. A lock of the browser's
 * own is let go of as its holder's thread is gone: the worker holds one from before it joins, and
 * who ends it asks for that lock.
 */

/** How long a worker is waited for where the browser has no locks, or none for this origin. */
const LAST_MS = 5000;
/** How long the one that ended a worker holds its lock: one ended as it was joining joins no more. */
const HELD_MS = 30_000;

/** @returns {LockManager | undefined} */
const locksHere = ()=>globalThis.navigator?.locks;

/** A name for a worker's life, no other's. */
export const lifeName = ()=>`@bottlify/cellar ${performance.timeOrigin} ${Math.random()} ${
    Math.random()}`;

/**
 * This thread's life held under `name` until it ends. Whether it may go on: false where the one
 * that attached it ended it by then.
 *
 * @param {string} name @returns {Promise<boolean>}
 */
export const holdLife = name=>new Promise(resolve=>{
    const locks = locksHere();
    if (locks === undefined)
    {
        resolve(true);
        return;
    }
    // Never settled where it is had: held for as long as the thread is there.
    locks.request(name, { ifAvailable: true }, lock=>{
        resolve(lock !== null);
        return lock === null ? undefined : new Promise(()=>{});
    }).catch(()=>resolve(true));
});

/**
 * `then` once the thread whose life `name` is has ended, which was told to.
 *
 * @param {string} name @param {() => void} then
 */
export const lifeOver = (name, then)=>{
    const locks = locksHere();
    if (locks === undefined)
    {
        setTimeout(then, LAST_MS);
        return;
    }
    let told = false;
    locks.request(name, ()=>{
        told = true;
        then();
        return new Promise(resolve=>setTimeout(resolve, HELD_MS));
    }).catch(()=>{
        told || setTimeout(then, LAST_MS);
    });
};
