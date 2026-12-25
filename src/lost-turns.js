/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WebKit loses a wake of `Atomics.waitAsync` in a worker: its loop looks for work first and only
 * then asks to be told of more, so a wake between the two is told to nobody, and none after it is
 * either, until something else turns the loop (`WorkerDedicatedRunLoop::runInMode`, 2.52.6). The
 * timers of a worker do turn it: while a wait sleeps, one does.
 */

/** The first turn after a wait begins, as a wake is lost right where a turn of the loop ends. */
const SOON_MS = 1;
/** The longest between two turns, and so the longest a lost wake is late. */
const MOST_MS = 64;
/** A timer no further off is left as it is by a wait that begins. */
const NEAR_MS = 4;

/**
 * Whether this thread's waits lose wakes: a worker of WebKit's, which says so by name alone.
 *
 * @param {any} scope
 */
export const losesWakes = scope=>typeof scope.WorkerGlobalScope === 'function'
    && scope instanceof scope.WorkerGlobalScope && typeof scope.process === 'undefined'
    && /AppleWebKit\//.test(scope.navigator?.userAgent)
    && !/Chrom(?:e|ium)\//.test(scope.navigator.userAgent);

/**
 * The turns of a thread's loop while `asleep()` says a wait of it sleeps: soon after one begins
 * (`began`), then twice as far apart each time. One timer for them all.
 *
 * @param {() => boolean} asleep
 * @param {{ setTimeout: (fire: () => void, ms: number) => any,
 *     clearTimeout: (timer: any) => void }} [host]
 */
export function createTurns(asleep, host = globalThis){
    /** @type {any} */
    let timer = null;
    let gap = SOON_MS;
    const turn = ()=>{
        timer = null;
        if (asleep())
        {
            gap = Math.min(MOST_MS, gap * 2);
            timer = host.setTimeout(turn, gap);
        }
    };
    return {
        /** A wait began. */
        began(){
            if (timer !== null)
            {
                if (gap <= NEAR_MS)
                {
                    return;
                }
                host.clearTimeout(timer);
            }
            gap = SOON_MS;
            timer = host.setTimeout(turn, gap);
        },
    };
}
