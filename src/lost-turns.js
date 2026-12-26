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

/** Between two turns, and so the longest a lost wake is late: within a frame. */
const TURN_MS = 8;
/** The same where no wait began since the last: a wake is lost as the loop turns, seldom then. */
const IDLE_MS = 16;
/** How many turns with nobody asleep are made before they stop: a busy thread's waits come soon. */
const LEFT_TURNS = 60;

/**
 * Whether the thread's engine is WebKit, a page or a worker: it says so by name alone.
 *
 * @param {any} scope
 */
export const inWebKit = scope=>typeof scope.process === 'undefined'
    && /AppleWebKit\//.test(scope.navigator?.userAgent)
    && !/Chrom(?:e|ium)\//.test(scope.navigator.userAgent);
/**
 * Whether this thread's waits lose wakes: a worker of WebKit's.
 *
 * @param {any} scope
 */
export const losesWakes = scope=>typeof scope.WorkerGlobalScope === 'function'
    && scope instanceof scope.WorkerGlobalScope && inWebKit(scope);

/**
 * The turns of a thread's loop while `asleep()` says a wait of it sleeps, and a while after. One
 * timer for them all, armed by itself alone: a thread begins thousands of waits a second, and one
 * that begins (`began`) only leaves word of it.
 *
 * @param {() => boolean} asleep
 * @param {(fire: () => void, ms: number) => unknown} [later]
 */
export function createTurns(asleep, later = setTimeout){
    let turning = false;
    let begun = false;
    let left = 0;
    const turn = ()=>{
        left = begun || asleep() ? LEFT_TURNS : left - 1;
        turning = left > 0;
        turning && later(turn, begun ? TURN_MS : IDLE_MS);
        begun = false;
    };
    return {
        /** A wait began. */
        began(){
            begun = true;
            if (!turning)
            {
                turning = true;
                later(turn, TURN_MS);
            }
        },
    };
}

/** How often a turn is a timer's in WebKit. */
const TIMED_MS = 8;
/**
 * A turn of WebKit's, where a wake runs before every timer and message, and a timer only once no
 * message is left to be read: the function answered calls `goOn` once for each call of it, by the
 * wake of a wait on this thread's own word, and once in `TIMED_MS` by a timer begun in that wake,
 * so that the thread's others have their time. While messages come on and on no timer comes, and a
 * turn in a flood of them stood 5.6 s: a message to this thread itself stands in their row, and
 * whichever is first makes the turn. Not a wait with an end of its own: while one stood, other
 * threads' wakes came some 10 ms late (measured, 2.52.6).
 *
 * @param {() => void} goOn
 * @param {{ woken: () => Promise<unknown> | null, later: (then: () => void) => unknown,
 *     inRow: (then: () => void) => void, now: () => number }} host  `inRow` calls the same
 *     function each time, once this thread read the messages sent to it by now
 */
export function createWakeTurns(goOn, { woken, later, inRow, now }){
    /** Whether a turn waits for a timer or a message: the second of them finds none. */
    let due = false;
    let timedAt = -Infinity;
    const first = ()=>{
        if (due)
        {
            due = false;
            goOn();
        }
    };
    const timed = ()=>{
        if (due)
        {
            // Another turn waits so already: this one goes on as it is.
            goOn();
            return;
        }
        due = true;
        later(first);
        inRow(first);
    };
    return ()=>{
        const at = now();
        const byTimer = at - timedAt >= TIMED_MS;
        timedAt = byTimer ? at : timedAt;
        const wakes = woken();
        // No waitAsync here: a turn by a timer, as such a wait's.
        wakes === null ? void later(goOn) : void wakes.then(byTimer ? timed : goOn);
    };
}
