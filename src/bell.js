/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The one way two threads wait on each other through shared memory: a word
 * one side moves and the other waits on, and beside it a count of the waits
 * asleep on that word.
 *
 * A wait looks at the word for a short while before it sleeps: the other
 * side mostly moves it within microseconds, and waking a sleeping thread
 * costs tens of them on a loaded machine. A side that moves the word
 * notifies only when the count says a wait sleeps: a notify takes a lock
 * every thread of the page shares, and the other side was mostly still
 * looking.
 *
 * No wake is lost between a wait's last look and its sleep. The wait adds
 * itself to the count before it looks a last time, and the side moving the
 * word stores it before it reads the count, both sequentially consistent: a
 * mover that finds no sleeper knows a wait yet to come sees what it stored,
 * and one that finds a sleeper notifies under the lock the wait takes.
 *
 * Words are indices into an `Int32Array` over a SharedArrayBuffer; a word
 * that says the conversation is over (`closed`) ends every wait on it.
 *
 * A wait sleeps on the word it waits for, or on a bell word beside it
 * (`bell`) when the word it waits for means something and may not be moved
 * by anyone but its owner - a count of requests, say. Whoever moves the word
 * then moves the bell too, but only when a wait sleeps; and a close moves the
 * bell, which a close could not do to the word: a wait that looked at the
 * closed word just before the close and sleeps just after finds its bell
 * moved and returns, where a notify alone would have found nobody asleep yet. A wait
 * takes its terms as arguments, not an object: it is made once a call on the
 * hottest paths, and makes no garbage.
 */

import { placeIn } from './bytes.js';
import { isShared, newBuffer } from './memory64.js';

/**
 * About how long a wait looks before it sleeps, in ms (`LOOKS_PER_MS`): the
 * other side often moves the word sooner.
 */
export const SPIN_MS = 0.05;

/** Looks between two checks of the closed word while a wait spins, less one (a mask). */
const SPIN_LOOKS = 255;

/**
 * Looks a millisecond of spin is taken to hold: a spin counts looks, not
 * time. Each reading of the clock is a number made on the heap, and a wait
 * that spins to its end on every call (a handler slower than the spin) would
 * make garbage on every call; a clock a browser coarsens could not time a
 * spin this short either. How long a look takes differs from one processor
 * to another: a spin of `spinMs` lasts about that, never more than its looks.
 */
const LOOKS_PER_MS = 100_000;

/** The longest spin a wait takes, in ms: its looks stay a count a loop reaches. */
const MAX_SPIN_MS = 1000;

/** @param {number} spinMs @returns {number} looks a spin of `spinMs` takes */
const looksFor = spinMs=>Math.max(SPIN_LOOKS + 1, Math.round(spinMs * LOOKS_PER_MS));

/**
 * A spin that learns from the waits it serves, for one waiting side: a side
 * whose word usually moves while it looks keeps looking as long as `most`; one
 * that went to sleep all the same looks an eighth less, down to a few hundred
 * (slowly: a side whose waits are mostly short loses little to a long one), so
 * a side that waits on long work does not burn a core for nothing -- on a
 * machine short of cores it is the other side's core. One wait in
 * `PROBE_EVERY` looks the whole way, and one that saw the word move at look
 * `k` keeps at least `2k`: a side whose waits grew short gets its spin back.
 * Counted in looks: no clock is read for it.
 *
 * @typedef {{ most: number, looks: number, waits: number }} Spin
 */

/** One wait in so many takes the whole spin, whatever was learnt. */
const PROBE_EVERY = 16;

/**
 * A spin of `spinMs` at most that learns (`Spin`).
 *
 * @param {number} [spinMs]
 * @returns {Spin}
 */
export function createSpin(spinMs = SPIN_MS){
    checkTimes(Infinity, spinMs);
    const most = spinMs > 0 ? looksFor(spinMs) : 0;
    return { most, looks: most, waits: 0 };
}

/**
 * How many looks the next wait of a spin takes: what it learnt, or the whole
 * spin when this wait is the one in `PROBE_EVERY` that looks again.
 *
 * @param {Spin} spin
 * @returns {number}
 */
export const nextLooks = spin=>(++spin.waits % PROBE_EVERY === 0 ? spin.most : spin.looks);

/**
 * What a spin learns from a wait that looked `looks` times: whether it then
 * slept. Its looks, an eighth less, or kept at least twice what this wait needed.
 *
 * @param {Spin} spin @param {number} looks @param {boolean} slept
 * @returns {number}
 */
export const learnt = (spin, looks, slept)=>slept
    ? Math.max(Math.min(spin.most, SPIN_LOOKS + 1), spin.looks - (spin.looks >>> 3))
    : Math.min(spin.most, Math.max(spin.looks, looks * 2));

/**
 * How a wait ended: the word moved before it counted itself asleep (`moved`)
 * or after (`woke`: a mover may have seen the count and notified it, whether
 * or not the sleep itself began), the deadline passed (`timed-out`), or the
 * closed word was set with the word not moved (`closed`): a word moved
 * before the close is what the wait was for, and the close after it takes
 * nothing from it (an answer written,
     then the channel closed). `woke` is what a mover's notifies are
 * held to, not a count of the times the thread slept: a wait that counted
 * itself asleep and found its word moved at its last look never slept.
 *
 * @typedef {'moved' | 'woke' | 'timed-out' | 'closed'} WaitEnd
 */


const clock = globalThis.performance ?? Date;

/** Whether this is node, whose threads end with nothing but a wait in their loop. */
const NODE = typeof (/** @type {any} */ (globalThis).process)?.versions?.node === 'string';

/**
 * The deadline of a wait of `timeoutMs`, on the clock waits read: a negative
 * one is a deadline already past, as `0` (a time left counted down gives it).
 *
 * @param {number | undefined} timeoutMs
 */
export const deadlineOf = timeoutMs=>{
    if (timeoutMs === undefined || timeoutMs === Infinity)
    {
        return Infinity;
    }
    // NaN compares false to every time: a wait on it would never end, nor sleep.
    if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs))
    {
        throw new RangeError(`bell: a timeout of ${timeoutMs} ms`);
    }
    return clock.now() + timeoutMs;
};

/**
 * Throws where `limit` is no bound: a whole number of what it bounds, at
 * least 0, or `Infinity` for none. One domain for every queue's bound.
 *
 * @param {string} owner @param {string} name @param {number} limit
 */
export const checkBound = (owner, name, limit)=>{
    if (limit !== Infinity && !(Number.isInteger(limit) && limit >= 0))
    {
        throw new RangeError(`${owner}: ${name} ${String(limit)} is not a count or Infinity`);
    }
};

/**
 * `value`, where it is an integer from `least` to `most`; a RangeError naming
 * `owner` and `what` where it is not. The one rule for every position, length
 * and sequence a public method takes: a fraction is never truncated into
 * another place. A call of `Number.isInteger` and two comparisons.
 *
 * @param {string} owner @param {string} what @param {unknown} value
 * @param {number} [least] @param {number} [most]
 * @returns {number}
 */
export const whole = (owner, what, value, least = 0, most = Number.MAX_SAFE_INTEGER)=>{
    if (!(Number.isInteger(value) && /** @type {number} */ (value) >= least
        && /** @type {number} */ (value) <= most))
    {
        notWhole(owner, what, value, least, most);
    }
    return /** @type {number} */ (value);
};
/**
 * `whole`'s refusal, apart: the message made only when it throws keeps
 * `whole` small enough for the engine to inline into a hot call beside the
 * others it makes (a ring's write measured 3.5% slower with it inline).
 *
 * @param {string} owner @param {string} what @param {unknown} value
 * @param {number} least @param {number} most @returns {never}
 */
function notWhole(owner, what, value, least, most){
    throw new RangeError(`${owner}: ${what} ${String(value)}, not an integer from ${least}`
        + ` to ${most}`);
}

/**
 * Calls `fire` on the event loop once `deadline` passes, a finite one: a
 * watch whose `clear()` ends it. A timer past 2^31-1 ms fires at once, so a
 * longer wait is armed in steps of that.
 *
 * @param {number} deadline @param {() => void} fire
 * @returns {{ clear: () => void }}
 */
export function timerAt(deadline, fire){
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    let cleared = false;
    const arm = ()=>{
        const left = deadline - clock.now();
        timer = setTimeout(()=>{
            timer = null;
            if (cleared)
            {
                return;
            }
            if (clock.now() < deadline)
            {
                arm();
                return;
            }
            fire();
        }, Math.min(Math.max(left, 0), 0x7fffffff));
    };
    arm();
    return {
        clear(){
            cleared = true;
            if (timer !== null)
            {
                clearTimeout(timer);
                timer = null;
            }
        },
    };
}

/**
 * Timers by key - a call's slot or its number - each armed for a deadline
 * (`timerAt`) and cleared when what it watches settles: the one table a
 * Channel and a Link keep their calls' deadlines in. A timer that fires is
 * out of the table before `fire` runs; arming a key clears what it had.
 */
export function createTimers(){
    /** @type {Map<number, { clear: () => void }>} */
    const timers = new Map();
    return {
        /** @param {number} key @param {number} deadline @param {() => void} fire */
        arm(key, deadline, fire){
            timers.get(key)?.clear();
            timers.set(key, timerAt(deadline, ()=>{
                timers.delete(key);
                fire();
            }));
        },
        /** @param {number} key */
        clear(key){
            const timer = timers.get(key);
            if (timer !== undefined)
            {
                timer.clear();
                timers.delete(key);
            }
        },
    };
}

/** @param {number} deadline @param {number} spinMs */
const checkTimes = (deadline, spinMs)=>{
    // A deadline may be Infinity (none); a spin is a time up to a second, or
    // none: past that a wait sleeps rather than spin.
    if (typeof deadline !== 'number' || Number.isNaN(deadline)
        || typeof spinMs !== 'number' || !(spinMs <= MAX_SPIN_MS) || Number.isNaN(spinMs))
    {
        throw new RangeError(`bell: a deadline of ${deadline}, a spin of ${spinMs} ms`);
    }
};

/**
 * `buffer`, where it is shared between threads; a RangeError naming `what`
 * where it is not. Words every thread opens over one memory must lie in a
 * shared one: a memory not shared is a copy per thread, and its buffer is
 * detached by the first grow, so views kept over it come loose.
 *
 * @param {ArrayBufferLike} buffer @param {string} what
 * @returns {SharedArrayBuffer}
 */
export function sharedOnly(buffer, what){
    if (!isShared(buffer))
    {
        throw new RangeError(`${what}: the memory is not shared, and its words are for threads`);
    }
    return buffer;
}

/** @type {Int32Array | null} */
let own = null;
/**
 * A shared word of this thread's own, made once: a pause waits on it, a journal's
 * reader stores to it between its copy and its check. Nobody else writes it.
 */
export const ownWord = ()=>(own ??= new Int32Array(newBuffer(4)));
/** This thread asleep `ms` on its own word, where it may block. @param {number} ms */
export const pause = ms=>{
    Atomics.wait(ownWord(), 0, Atomics.load(ownWord(), 0), ms);
};

/**
 * Whether this thread may block on a shared word (`waitFor`): a worker may;
 * a page's own thread may not, even cross-origin isolated, where it has
 * `SharedArrayBuffer` but `Atomics.wait` throws. Asked of the thread by a
 * wait that ends at once.
 *
 * @returns {boolean}
 */
export function mayWait(){
    if (typeof SharedArrayBuffer !== 'function')
    {
        return false;
    }
    try
    {
        pause(0);
        return true;
    }
    catch {
        return false;
    }
}

/** The `Atomics.wait` this thread was last asked of, and its answer (`mayBlock`). */
let askedOf = /** @type {Function | null} */ (null);
let blocks = false;
/**
 * `mayWait()`, asked once a thread and kept: asked again only where `Atomics.wait`
 * is another function than the one it was asked of (a host, or a test as a page's
 * own thread, that replaced it). A load and a compare where it is kept.
 *
 * @returns {boolean}
 */
export const mayBlock = ()=>{
    if (askedOf !== Atomics.wait)
    {
        askedOf = Atomics.wait;
        blocks = mayWait();
    }
    return blocks;
};

/**
 * A wait that cannot be made: a blocking one on a thread that may not block (a
 * page's own), or one on a word of memory that is not shared, which no other
 * thread can move. The one error of every blocking wait of Cellar there, before
 * the wait counts itself asleep. Its message names what was waited for, why it
 * cannot be, and what to use instead.
 */
export class CannotWait extends Error {
    /**
     * @param {string} [what]  what was waited for
     * @param {string} [instead]  what the caller uses instead
     * @param {string} [why]  why it cannot wait
     */
    constructor(what = 'bell: a blocking wait on a shared word',
        instead = 'its async form, or a worker',
        why = 'this thread may not block (a page\'s own thread)')
    {
        super(`${what}: ${why}; use ${instead}`);
        this.name = 'CannotWait';
    }
}

/** Why a wait on a word of a memory not shared cannot be: nobody else moves it. */
export const NOT_SHARED = 'its memory is not shared, so no other thread moves its word';

/**
 * What this thread serves while it blocks, and how long it sleeps between two
 * turns of it: `hook`, the one function every blocking wait runs, made of what
 * Cellar's own servers of this thread serve (`served`, `serveWhileWaiting`) and
 * then the host's (`own`, `whileWaiting`). `served` is made anew at each change,
 * never changed in place: a turn walks the list it began with, a server added
 * meanwhile runs from the next turn, and one taken away (`live` false) is not
 * run after.
 *
 * @type {{ hook: (() => void) | null, own: (() => void) | null,
 *     served: readonly { serve: () => void, live: boolean }[], sliceMs: number,
 *     running: boolean }}
 */
const serving = { hook: null, own: null, served: [], sliceMs: 1, running: false };

/**
 * `serving.hook` made again from what the thread serves, once a change: none
 * where it serves nothing, the host's hook itself where Cellar serves nothing
 * here. A turn makes nothing: what a server or the host's hook throws is kept
 * (an array made only then) while the rest still run, and thrown once all
 * have, ending the wait as a hook's throw does - one alone as it was, more in
 * an `AggregateError`.
 */
const madeHook = ()=>{
    const { own: host, served } = serving;
    serving.hook = served.length === 0 ? host : ()=>{
        /** @type {unknown[] | null} */
        let failed = null;
        for (const one of served)
        {
            try
            {
                if (one.live)
                {
                    one.serve();
                }
            }
            catch (e){
                (failed ??= []).push(e);
            }
        }
        try
        {
            host?.();
        }
        catch (e){
            (failed ??= []).push(e);
        }
        if (failed !== null)
        {
            throw failed.length === 1 ? failed[0]
                : new AggregateError(failed, 'bell: what this thread serves while waiting threw');
        }
    };
};

/**
 * Gives this thread something to serve while any blocking wait of Cellar holds
 * it - a link's `ask`, a channel's, a ring's wait for room, a doorbell's, a
 * frame's restore: `hook` runs before each sleep and between sleeps of
 * `sliceMs` at most, so a thread another one waits on answers it even while it
 * waits on that one itself (a keeper's thread asking a worker that faults on a
 * page only the keeper can read back). It is the thread's, not a wait's: every
 * wait serves it, at any depth, and a wait inside the hook does not run it again.
 * What it throws ends the wait it ran in. Null takes it away.
 *
 * @param {(() => void) | null} hook @param {number} [sliceMs]
 */
export function whileWaiting(hook, sliceMs = 1){
    if (hook !== null && typeof hook !== 'function')
    {
        throw new TypeError('bell: a hook to serve while waiting is a function or null');
    }
    if (!(sliceMs > 0 && sliceMs <= MAX_SPIN_MS))
    {
        throw new RangeError(`bell: slices of ${sliceMs} ms between turns of the hook`);
    }
    serving.own = hook;
    serving.sliceMs = sliceMs;
    madeHook();
}

/**
 * Has `serve` run in every blocking wait of this thread, as `whileWaiting`'s
 * hook does and before it: a server of Cellar's own on this thread (a remote
 * keeper's channel, `serveKeeperChannel`) answers whoever this thread waits on
 * and needs it back, whatever the wait and whatever the host's hook. Answers
 * the function that takes it away again, at once even inside a turn. What it
 * throws does not keep the others or the host's hook from running; it is
 * thrown after them and ends the wait (`madeHook`).
 *
 * @param {() => void} serve @returns {() => void}
 */
export function serveWhileWaiting(serve){
    if (typeof serve !== 'function')
    {
        throw new TypeError('bell: what is served while waiting is a function');
    }
    const one = { serve, live: true };
    serving.served = [...serving.served, one];
    madeHook();
    return ()=>{
        if (one.live)
        {
            one.live = false;
            serving.served = serving.served.filter(other=>other !== one);
            madeHook();
        }
    };
}

/**
 * Blocks until `words[index]` is no longer `seen`: for a thread that may
 * block (`mayWait`: a worker, never a page's own thread). The thread's hook
 * (`whileWaiting`) runs while it sleeps.
 *
 * @param {Int32Array} words @param {number} index @param {number} seen
 * @param {number} sleeps  the word counting the waits asleep on `index`, or -1: counted
 *     nowhere, for a word whose own value says a thread sleeps on it (a lock's state of
 *     sleepers, `words.js`), whose waker notifies by that value; then it sleeps once and
 *     answers, the caller looking at the word again, and `bell` is `index`
 * @param {number} [deadline]  on the clock of `performance.now()`; Infinity by default
 * @param {number | Spin} [spinMs]  how long it looks before it sleeps (`SPIN_MS`), 0 sleeps at
 *     once; or a spin that learns (`createSpin`), its side's own
 * @param {number} [closed]  a word that, once not zero, ends the wait (none by default)
 * @param {number} [bell]  the word it sleeps on, `index` by default
 * @returns {WaitEnd}
 */
export function waitFor(words, index, seen, sleeps, deadline = Infinity, spinMs = SPIN_MS,
    closed = -1, bell = index)
{
    seen |= 0;
    const spin = typeof spinMs === 'object' ? spinMs : null;
    checkTimes(deadline, spin === null ? /** @type {number} */ (spinMs) : 0);
    /** @type {number} */
    let most;
    if (spin === null)
    {
        most = /** @type {number} */ (spinMs) > 0 ? looksFor(/** @type {number} */ (spinMs)) : 0;
    }
    else
    {
        most = nextLooks(spin);
    }
    if (most <= 0)
    {
        return sleepFor(words, index, seen, sleeps, deadline, closed, bell);
    }
    // A wait with a deadline reads the clock once, here, and spins no more
    // looks than the time left holds: each answer of the clock is a number
    // made on the heap, and read every few hundred looks a timed wait that
    // spun its whole millisecond made 5.6 KB of them. The sleep after it reads
    // the clock again, so a processor slower than `LOOKS_PER_MS` passes the
    // deadline by a spin's length at most, never by a sleep.
    let reach = most;
    if (deadline !== Infinity)
    {
        const left = deadline - clock.now();
        if (left <= 0)
        {
            return sleepFor(words, index, seen, sleeps, deadline, closed, bell);
        }
        reach = Math.min(most, looksFor(Math.min(left, MAX_SPIN_MS)));
    }
    let looks = 1;
    for (; Atomics.load(words, index) === seen; looks++)
    {
        if ((looks & SPIN_LOOKS) === 0)
        {
            if (closed >= 0 && Atomics.load(words, closed) !== 0)
            {
                if (Atomics.load(words, index) !== seen)
                {
                    break;
                }
                return 'closed';
            }
            if (looks >= reach)
            {
                // A spin the deadline cut short says nothing of how long the
                // side's waits are - but one that looked past what a sleep teaches it
                // to shrink to (an eighth less) saw the word stand that long: a
                // deadline of the spin's own length, read a few microseconds before
                // the spin began (a serve's look for its next call), cuts its last
                // block of looks and is the whole spin all the same.
                if (spin !== null && looks >= most - (most >>> 3))
                {
                    spin.looks = learnt(spin, looks, true);
                }
                return sleepFor(words, index, seen, sleeps, deadline, closed, bell);
            }
        }
    }
    if (spin !== null)
    {
        spin.looks = learnt(spin, looks, false);
    }
    return 'moved';
}

/**
 * The sleeping half of `waitFor`, with no look first.
 *
 * @param {Int32Array} words @param {number} index @param {number} seen @param {number} sleeps
 * @param {number} deadline @param {number} closed @param {number} bell
 * @returns {WaitEnd}
 */
function sleepFor(words, index, seen, sleeps, deadline, closed, bell){
    let slept = false;
    // Counted nowhere it does not look first: its wait compares the word itself.
    for (;;)
    {
        if (sleeps >= 0 && Atomics.load(words, index) !== seen)
        {
            break;
        }
        if (closed >= 0 && Atomics.load(words, closed) !== 0)
        {
            if (Atomics.load(words, index) !== seen)
            {
                break;
            }
            return 'closed';
        }
        let left = deadline === Infinity ? Infinity : deadline - clock.now();
        if (left <= 0)
        {
            return 'timed-out';
        }
        // Asked before it serves or counts itself asleep: a wait it cannot make
        // leaves no sleeper and runs nothing.
        if (!isShared(words.buffer))
        {
            throw new CannotWait('bell: a blocking wait on a word', 'shared memory', NOT_SHARED);
        }
        if (!mayBlock())
        {
            throw new CannotWait();
        }
        const hook = serving.running ? null : serving.hook;
        if (hook !== null)
        {
            serving.running = true;
            try
            {
                hook();
            }
            finally
            {
                serving.running = false;
            }
            // What it served may be what this wait waits for.
            if (Atomics.load(words, index) !== seen)
            {
                break;
            }
            left = Math.min(left, serving.sliceMs);
        }
        if (sleeps < 0)
        {
            // Counted nowhere: one sleep, the wait comparing the word itself, and
            // its caller looks again. A look here, before or after, would be one
            // more load of a line the other thread is writing, which a lock handed
            // back and forth pays at every sleep.
            return Atomics.wait(words, bell, seen, left === Infinity ? undefined : left)
                === 'not-equal' && !slept ? 'moved' : 'woke';
        }
        Atomics.add(words, sleeps, 1);
        slept = true;
        try
        {
            // The bell read after the count rose and before the last looks: a
            // move or a close after it moves the bell, and the sleep returns.
            const rung = bell === index ? seen : Atomics.load(words, bell);
            if (Atomics.load(words, index) === seen
                && (closed < 0 || Atomics.load(words, closed) === 0))
            {
                Atomics.wait(words, bell, rung, left === Infinity ? undefined : left);
            }
        }
        finally
        {
            Atomics.sub(words, sleeps, 1);
        }
    }
    return slept ? 'woke' : 'moved';
}

/**
 * `waitFor` without blocking the thread: what a thread with an event loop to
 * keep, a page's own above all, waits with. It does not look before it
 * sleeps: its thread has other work.
 *
 * @param {Int32Array} words @param {number} index @param {number} seen
 * @param {number} sleeps @param {number} [deadline] @param {number} [closed]
 * @param {number} [bell]  as `waitFor`'s
 * @param {WaitQuit | null} [quit]  what its owner ends it by at once (`Doorbell.quit`)
 * @returns {Promise<WaitEnd>}
 */
export function waitForAsync(words, index, seen, sleeps, deadline = Infinity,
    closed = -1, bell = index, quit = null)
{
    // Not an async function: a wait that ends without sleeping - its word
    // moved, its deadline passed, its channel closed - answers a promise made
    // once (`ENDED`), and one that sleeps makes only its sleep and the one
    // promise it is answered with: a graphics worker waiting on a channel
    // tens of thousands of times a second made most of its garbage here.
    try
    {
        seen |= 0;
        checkTimes(deadline, 0);
        const first = lookAsync(words, index, seen, sleeps, deadline, closed, bell);
        return typeof first === 'string' ? ENDED[first]
            : sleptAsync(first, words, index, seen, sleeps, deadline, closed, bell, quit);
    }
    catch (e){
        return Promise.reject(e);
    }
}

/** What a wait on the event loop that ended without sleeping answers, by how. */
const ENDED = Object.freeze(/** @type {Record<WaitEnd, Promise<WaitEnd>>} */ ({
    moved: Promise.resolve('moved'),
    woke: Promise.resolve('woke'),
    'timed-out': Promise.resolve('timed-out'),
    closed: Promise.resolve('closed'),
}));

/**
 * The rest of a wait on the event loop that sleeps: each sleep awaited, then
 * looked again (`lookAsync`).
 *
 * @param {Promise<unknown>} sleeping @param {Int32Array} words @param {number} index
 * @param {number} seen @param {number} sleeps @param {number} deadline @param {number} closed
 * @param {number} bell @param {WaitQuit | null} quit
 * @returns {Promise<WaitEnd>}
 */
async function sleptAsync(sleeping, words, index, seen, sleeps, deadline, closed, bell, quit){
    for (;;)
    {
        if (quit !== null)
        {
            quit.asleep = true;
        }
        try
        {
            await sleeping;
        }
        finally
        {
            // Ended by its owner (`Doorbell.quit`): off the count already.
            if (quit === null || !quit.ended)
            {
                awake(words, sleeps);
            }
        }
        if (quit !== null)
        {
            quit.asleep = false;
            if (quit.ended)
            {
                return 'closed';
            }
        }
        const end = lookAsync(words, index, seen, sleeps, deadline, closed, bell);
        if (typeof end === 'string')
        {
            // It counted itself asleep: a move now is a wake.
            return end === 'moved' ? 'woke' : end;
        }
        sleeping = end;
    }
}

/**
 * One look of a wait on the event loop, with no await: how it ended, or the
 * promise its sleep ends with, the wait counted asleep (and the thread held)
 * until its caller calls `awake`. The shared half of `waitForAsync` and of a
 * caller that keeps a loop of its own (a channel's pump of answers).
 *
 * @param {Int32Array} words @param {number} index @param {number} seen @param {number} sleeps
 * @param {number} deadline @param {number} closed @param {number} bell
 * @returns {WaitEnd | Promise<unknown>}
 */
export function lookAsync(words, index, seen, sleeps, deadline, closed, bell){
    let counted = false;
    while (Atomics.load(words, index) === seen)
    {
        if (closed >= 0 && Atomics.load(words, closed) !== 0)
        {
            if (Atomics.load(words, index) !== seen)
            {
                break;
            }
            return 'closed';
        }
        const left = deadline - clock.now();
        if (left <= 0)
        {
            return 'timed-out';
        }
        Atomics.add(words, sleeps, 1);
        counted = true;
        try
        {
            const rung = bell === index ? seen : Atomics.load(words, bell);
            if (Atomics.load(words, index) === seen
                && (closed < 0 || Atomics.load(words, closed) === 0))
            {
                // A word of memory not shared only this thread moves, between turns:
                // looked at again on a later turn, as where there is no waitAsync.
                const waited = isShared(words.buffer) ? /** @type {any} */ (Atomics).waitAsync
                    ?.(words, bell, rung, left === Infinity ? undefined : left) : undefined;
                if (waited?.async || !waited)
                {
                    hold();
                    // No waitAsync here: look again on a later turn of the loop.
                    return waited ? waited.value : new Promise(resolve=>setTimeout(resolve, 1));
                }
            }
        }
        catch (e){
            Atomics.sub(words, sleeps, 1);
            throw e;
        }
        // The bell moved before the sleep began: off the count, and look again.
        Atomics.sub(words, sleeps, 1);
    }
    return counted ? 'woke' : 'moved';
}

/**
 * Ends a sleep `lookAsync` began: the wait off the count of `sleeps`, and the
 * thread let go.
 *
 * @param {Int32Array} words @param {number} sleeps
 */
export function awake(words, sleeps){
    Atomics.sub(words, sleeps, 1);
    letGo();
}

/** The waits on the event loop asleep in this thread, and what holds it for them. */
let held = 0;
/** @type {ReturnType<typeof setInterval> | null} */
let holding = null;
/**
 * Node lets a thread whose loop has only async waits end: something of the
 * loop's own keeps it while any sleeps, one for all of them, not a timer
 * made a sleep. A browser keeps its threads, and a wait costs no timer there.
 */
const hold = ()=>{
    if (NODE && held++ === 0)
    {
        holding = setInterval(()=>{}, 1 << 30);
    }
};
const letGo = ()=>{
    if (NODE && --held === 0 && holding !== null)
    {
        clearInterval(holding);
        holding = null;
    }
};

/**
 * Wakes the waits asleep on `words[index]`, which the caller has just stored,
 * when the count `words[sleeps]` says one sleeps: through their bell, moved
 * first, where they sleep on one (`bell`).
 *
 * @param {Int32Array} words @param {number} index @param {number} sleeps
 * @param {number} [bell]  the word the waits sleep on, `index` by default
 * @returns {boolean} whether it notified
 */
export function wake(words, index, sleeps, bell = index){
    if (Atomics.load(words, sleeps) === 0)
    {
        return false;
    }
    if (bell !== index)
    {
        Atomics.add(words, bell, 1);
    }
    Atomics.notify(words, bell);
    return true;
}

/**
 * Stores `value` in `words[index]` and wakes what sleeps on it.
 *
 * @param {Int32Array} words @param {number} index @param {number} value @param {number} sleeps
 * @param {number} [bell]  as `wake`'s
 * @returns {boolean} whether it notified
 */
export function publish(words, index, value, sleeps, bell = index){
    Atomics.store(words, index, value | 0);
    return wake(words, index, sleeps, bell);
}

/**
 * Moves a doorbell on by one and wakes what sleeps on it: for a word several
 * writers ring, whose waits compare the count they read before they looked.
 *
 * @param {Int32Array} words @param {number} index @param {number} sleeps
 * @returns {boolean} whether it notified
 */
export function ring(words, index, sleeps){
    Atomics.add(words, index, 1);
    return wake(words, index, sleeps);
}

/**
 * Blocks until `ready()` holds, or `deadline` passes: whether it held. The
 * wait counts itself on `sleeps` before it takes the doorbell's count and
 * looks, so a side that publishes and then rings only where it finds a wait
 * counted (its load of `sleeps` after its store, both sequentially consistent:
 * the index's commit word, a journal's commit) either finds it counted and
 * rings, or published before the look, which sees it: nothing published is
 * missed. Woken by a ring, it looks
 * again. Serves the thread's hook while it sleeps, as every wait does. Throws
 * `CannotWait` before it counts itself, where the thread may not block or the
 * words lie in memory not shared, naming `what` and `instead`.
 *
 * @param {Int32Array} words @param {number} index @param {number} sleeps
 * @param {() => boolean} ready @param {number} deadline
 * @param {string} what  what is waited for @param {string} instead  what to use instead
 * @returns {boolean}
 */
export function waitUntil(words, index, sleeps, ready, deadline, what, instead){
    if (!isShared(words.buffer))
    {
        throw new CannotWait(what, instead, NOT_SHARED);
    }
    if (!mayBlock())
    {
        throw new CannotWait(what, instead);
    }
    Atomics.add(words, sleeps, 1);
    try
    {
        for (let seen = Atomics.load(words, index); !ready(); seen = Atomics.load(words, index))
        {
            if (waitFor(words, index, seen, sleeps, deadline) === 'timed-out')
            {
                return ready();
            }
        }
        return true;
    }
    finally
    {
        Atomics.sub(words, sleeps, 1);
    }
}

/**
 * `waitUntil` on the event loop: a promise of the same answer. Over memory not
 * shared it looks again turn by turn, for what this thread publishes.
 *
 * @param {Int32Array} words @param {number} index @param {number} sleeps
 * @param {() => boolean} ready @param {number} deadline
 * @returns {Promise<boolean>}
 */
export async function waitUntilAsync(words, index, sleeps, ready, deadline){
    Atomics.add(words, sleeps, 1);
    try
    {
        for (let seen = Atomics.load(words, index); !ready(); seen = Atomics.load(words, index))
        {
            if (await waitForAsync(words, index, seen, sleeps, deadline) === 'timed-out')
            {
                return ready();
            }
        }
        return true;
    }
    finally
    {
        Atomics.sub(words, sleeps, 1);
    }
}

/**
 * Where a doorbell lies: the count it is rung by at `index` of the buffer's
 * words, and the count of the waits asleep on it in the word after.
 *
 * @typedef {{ buffer: SharedArrayBuffer, index: number }} DoorbellMemory
 */

/** The bytes a doorbell takes where it is placed: its two words, on a line of their own. */
export const doorbellBytes = ()=>64;

/**
 * A doorbell: two words at byte `at` of `memory` (a range of one shared memory,
 * `doorbellBytes()` long, as every primitive is placed), or of its own.
 *
 * @param {{ memory?: WebAssembly.Memory | SharedArrayBuffer, at?: number }} [place]
 * @returns {DoorbellMemory}
 */
export function createDoorbell({ memory, at } = {}){
    if (memory === undefined)
    {
        return { buffer: newBuffer(8), index: 0 };
    }
    const place = placeIn('doorbell', { memory, at }, doorbellBytes());
    return { buffer: place.buffer, index: place.at / 4 };
}

/**
 * A word several writers ring and one thread waits on: one wait for everything
 * that thread is sent, whatever it was sent through. The waiting side reads
 * the count (`seen`) before it looks at what it serves, and waits for the
 * count to move from that, so whatever is written after its look rings it.
 *
 * @param {DoorbellMemory} memory
 */
export function openDoorbell(memory){
    const words = new Int32Array(memory.buffer);
    const at = memory.index;
    const sleeps = at + 1;
    /** The spin of this opening's waits: the thread that waits on it opens it. */
    const spin = createSpin();
    return {
        memory,
        /** What this opening's waits learnt of their spin, for diagnostics. */
        spin,
        /** The count now. */
        seen: ()=>Atomics.load(words, at),
        /**
         * Blocks until the count is no longer `seen`, looking first: for
         * `spinMs`, or by default as long as this opening's waits learnt to
         * (`createSpin`). For a thread that may block.
         *
         * @param {number} seen @param {number} [timeoutMs] @param {number} [spinMs]
         * @returns {WaitEnd}
         */
        wait: (seen, timeoutMs, spinMs)=>waitFor(words, at, seen, sleeps,
            deadlineOf(timeoutMs), spinMs ?? spin),
        /**
         * The same on the event loop; with `quit`, one its owner can end at once.
         *
         * @param {number} seen @param {number} [timeoutMs]
         * @param {import('./bell.js').WaitQuit} [quit]  named so where the doorbell's type is
         *     written into another module's
         * @returns {Promise<WaitEnd>}
         */
        waitAsync: (seen, timeoutMs, quit)=>waitForAsync(words, at, seen, sleeps,
            deadlineOf(timeoutMs), -1, at, quit),
        /**
         * Ends at once the wait on the event loop made with `quit`, where it sleeps: rung
         * awake, taken off the count of sleepers and its thread let go of here, so once
         * this returns it reads and writes nothing of the doorbell's memory again - its
         * owner may give that memory back. The wait answers `closed`.
         *
         * @param {import('./bell.js').WaitQuit} quit
         */
        quit: quit=>{
            if (quit.asleep && !quit.ended)
            {
                ring(words, at, sleeps);
                quit.ended = true;
                awake(words, sleeps);
            }
        },
        /** Moves the count on and wakes the waits asleep on it. */
        ring: ()=>ring(words, at, sleeps),
        /**
         * A promise settled after one turn of this thread's event loop: its timers
         * due, messages and other tasks queued before it run first. Node's
         * `setImmediate` twice where there is one: one pass of its loop runs an
         * immediate after its I/O but its timers only at the start of the next, so a
         * timer due before a turn begun inside a timer runs only before the second
         * (measured, Node 24). Elsewhere an async wait on this doorbell, which
         * the thread rings itself at once: its waking is a task of its own, neither a
         * nested zero timeout, which a browser clamps to 4 ms, nor a message, which
         * would run before the other tasks waiting. A wait sharing this doorbell is
         * woken by that ring too, and looks again.
         *
         * @returns {Promise<unknown>}
         */
        turn: ()=>{
            if (IMMEDIATE)
            {
                return new Promise(immediate);
            }
            const woken = waitForAsync(words, at, Atomics.load(words, at), sleeps);
            ring(words, at, sleeps);
            return woken;
        },
    };
}

/** Whether the thread has Node's `setImmediate`, a turn of its loop (`turn`). */
const IMMEDIATE = typeof setImmediate === 'function';
/** @param {(value?: any) => void} resolve */
const immediate = resolve=>{
    setImmediate(()=>setImmediate(resolve));
};

/** @typedef {ReturnType<typeof openDoorbell>} Doorbell */

/**
 * What a wait on the event loop is ended by at once (`Doorbell.quit`): whether it
 * sleeps now, and whether it was ended. Made once by its owner, `ended` false again
 * before each wait.
 *
 * @typedef {{ asleep: boolean, ended: boolean }} WaitQuit
 */

/**
 * The servers of this thread a blocking wait of the same thread would wait
 * for, by the memory their requests are written to: the loop that would
 * answer them is the one the wait blocks, so the wait serves them in place.
 * One for every kind of server (a channel's, a link's side).
 *
 * @type {WeakMap<object, () => number>}
 */
const servers = new WeakMap();

/**
 * Has a blocking wait of this thread for `memory` run `serve` (which says how
 * many requests it answered) until the function returned is called.
 *
 * @param {object} memory @param {() => number} serve
 * @returns {() => void}
 */
export function serveHere(memory, serve){
    servers.set(memory, serve);
    return ()=>{
        if (servers.get(memory) === serve)
        {
            servers.delete(memory);
        }
    };
}

/**
 * Serves `memory` in place where its server is in this thread: how many it
 * answered, or -1 where it is not here.
 *
 * @param {object} memory
 */
export const servedHere = memory=>servers.get(memory)?.() ?? -1;
