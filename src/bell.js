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

import { byNumber } from './by-number.js';
import { placeIn } from './bytes.js';
import { createDeadlines, createLateness, createTurns, createWakeTurns, inWebKit, losesWakes }
    from './lost-turns.js';
import { isShared, newBuffer } from './memory64.js';
import { sameRun } from './same-memory.js';
import { createSpares } from './spares.js';

/**
 * About how long a wait looks at most before it sleeps, in ms (`LOOKS_PER_MS`):
 * the other side often moves the word sooner.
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
 * Counted in looks: no clock is read for it. A wait that names how long it
 * looks (`spinMs`) to a side that keeps a spin names its `most` (`spinUpTo`):
 * it still learns, under that.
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
export const nextLooks = spin=>(++spin.waits % PROBE_EVERY === 0 ? spin.most
    : Math.min(spin.looks, spin.most));

/**
 * `spin`, looking at most `spinMs` from this wait on, what it learnt kept, in looks: one that
 * looked its whole way under a shorter most found that long enough, and grows past it only by a
 * wait that shows it is not. One that served no wait yet, or none that looked, begins with its
 * whole. What a side that keeps a spin waits with when a wait names how long it looks. More
 * threads than cores make a wait that looks as long as it was told hold, at every wait, a core
 * the thread it waits for wants (one waker and 15 sleepers on 4 cores took 2.1 times as long a
 * round as bare `Atomics.wait` with a fixed look of 50 us, 1.1 times learnt under it:
 * `scripts/bench-bell.mjs`); learnt, it looks that long only where the word moves within it.
 *
 * @param {Spin} spin @param {number} spinMs
 * @returns {Spin}
 */
export const spinUpTo = (spin, spinMs)=>{
    checkTimes(Infinity, spinMs);
    const most = spinMs > 0 ? looksFor(spinMs) : 0;
    if (spin.waits === 0 || spin.looks === 0)
    {
        spin.looks = most;
    }
    spin.most = most;
    return spin;
};

/** @type {Spin | null} */
let threadSpin = null;
/**
 * The spin of this thread's waits that name none of their own: one that learns,
 * from every such wait of the thread - a frame's, a lend's, a wait for room or
 * for a record. Made once.
 */
export const ownSpin = ()=>(threadSpin ??= createSpin());

/**
 * What a spin learns from a wait that looked `looks` times: whether it then
 * slept. Its looks, an eighth less, or kept at least twice what this wait needed.
 *
 * @param {Spin} spin @param {number} looks @param {boolean} slept
 * @returns {number}
 */
export const learnt = (spin, looks, slept)=>{
    // What it looks now: a spin learnt under a longer `most` than this one's.
    const now = Math.min(spin.looks, spin.most);
    return slept ? Math.max(Math.min(spin.most, SPIN_LOOKS + 1), now - (now >>> 3))
        : Math.min(spin.most, Math.max(now, looks * 2));
};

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
 * An open set: a minor version may add a value, so code that branches on it keeps a
 * default branch.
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
export const deadlineOf = timeoutMs=>(timeoutMs === undefined || timeoutMs === Infinity
    ? Infinity : clock.now() + checkTimeout(timeoutMs));

/**
 * `timeoutMs`, where it is a timeout `deadlineOf` takes, with no clock read: what
 * checks a timeout before a change it would wait after.
 *
 * @param {number | undefined} timeoutMs
 */
export const checkTimeout = timeoutMs=>{
    // NaN compares false to every time: a wait on it would never end, nor sleep.
    if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs)))
    {
        throw new RangeError(`bell: a timeout of ${timeoutMs} ms`);
    }
    return /** @type {number} */ (timeoutMs);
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
 * Deadlines by key - a call's slot or its number - each armed with what it `fire`s, handed its key,
 * and cleared when what it watches settles: the one table a Channel and a Link keep their calls'
 * deadlines in. One that fires is out of the table before `fire` runs; arming a key clears what it
 * had. One timer of the platform for them all, set for the earliest and left as they are cleared:
 * most calls are answered long before their time, and a timer made and cleared a call is several
 * objects of the engine's. With nothing armed it holds no Node thread.
 */
export function createTimers(){
    /** @typedef {{ key: number, deadline: number, fire: (key: number) => void }} Armed */
    /** @type {import('./by-number.js').ByNumber<Armed>} */
    const armed = byNumber();
    /** @type {Armed[]} */
    const spare = [];
    /** @type {any} */
    let timer = null;
    /** What the timer is set for. */
    let setFor = Infinity;
    /** The earliest left as a look ends, and what it found passed. */
    let earliest = Infinity;
    /** @type {Armed[]} */
    let passed = [];
    let now = 0;
    /** @param {Armed} one */
    const weigh = one=>{
        if (one.deadline <= now)
        {
            passed.push(one);
        }
        else if (one.deadline < earliest)
        {
            earliest = one.deadline;
        }
        return false;
    };
    /** @param {number} deadline */
    const setTo = deadline=>{
        setFor = deadline;
        // A timer past 2^31 - 1 ms fires at once: a longer wait is looked at in steps of that.
        const left = Math.max(Math.ceil(deadline - clock.now()), 0);
        timer = setTimeout(look, Math.min(left, 0x7fffffff));
    };
    const look = ()=>{
        timer = null;
        setFor = Infinity;
        earliest = Infinity;
        now = clock.now();
        armed.count(weigh);
        if (earliest !== Infinity)
        {
            setTo(earliest);
        }
        const due = passed;
        passed = [];
        /** @type {unknown[]} */
        const failed = [];
        for (const one of due)
        {
            // Cleared, or armed anew - for another key too - by one that fired before it.
            if (armed.get(one.key) !== one || one.deadline > now)
            {
                continue;
            }
            armed.delete(one.key);
            try
            {
                one.fire(one.key);
            }
            catch (e){
                failed.push(e);
            }
        }
        if (failed.length > 0)
        {
            throw failed.length === 1 ? failed[0]
                : new AggregateError(failed, 'bell: deadlines passed together threw');
        }
    };
    const nothing = ()=>{};
    return {
        /** @param {number} key @param {number} deadline @param {(key: number) => void} fire */
        arm(key, deadline, fire){
            const one = armed.get(key) ?? spare.pop() ?? { key, deadline, fire };
            one.key = key;
            one.deadline = deadline;
            one.fire = fire;
            armed.set(key, one);
            if (timer !== null && deadline < setFor)
            {
                clearTimeout(timer);
                timer = null;
            }
            if (timer === null)
            {
                setTo(deadline);
            }
            else if (armed.size === 1)
            {
                timer.ref?.();
            }
        },
        /** @param {number} key */
        clear(key){
            const one = armed.get(key);
            if (one === undefined)
            {
                return;
            }
            armed.delete(key);
            // Nothing of its call kept.
            one.fire = nothing;
            if (spare.length < TIMERS_KEPT)
            {
                spare.push(one);
            }
            if (armed.size === 0)
            {
                timer?.unref?.();
            }
        },
        /** None armed any more, and no timer of the platform left. */
        end(){
            armed.clear();
            timer !== null && clearTimeout(timer);
            timer = null;
            setFor = Infinity;
        },
    };
}
/** The most records of deadlines cleared kept for the next ones. */
const TIMERS_KEPT = 64;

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
 * One server of this thread's blocking waits (`serveWhileWaiting`): what it runs,
 * the word whose move says it has something to serve (`words[index]`, none where it
 * is run at every turn) and that word as its last turn read it, and the longest it
 * may sleep before it is looked at again while the thread waits on another word.
 *
 * @typedef {{ serve: () => void, live: boolean, words: Int32Array | null, index: number,
 *     seen: number, sliceMs: number }} Server
 */

/**
 * What this thread serves while it blocks: `servers`, Cellar's own and the host's
 * (`serveWhileWaiting`) in the order they came; `hook`, the one function every
 * blocking wait runs, made from them; `sliceMs`, the longest sleep between two
 * turns of it - the least any server asks, Infinity where none asks a bound.
 * `servers` is made anew at each change, never changed in place: a turn walks the
 * list it began with, a server added meanwhile runs from the next turn, and one
 * taken away (`live` false) is not run after.
 *
 * @type {{ hook: (() => void) | null, servers: readonly Server[], sliceMs: number,
 *     running: boolean }}
 */
const serving = { hook: null, servers: [], sliceMs: Infinity, running: false };

/**
 * `serving.hook` and `serving.sliceMs` made again from what the thread serves, once
 * a change: none where it serves nothing, the one server's function itself where
 * it is one with no bell. A turn makes nothing: a server with a bell is run only
 * where its bell moved since its last turn read it, the bell read before it runs,
 * so a ring while it serves is seen at the next turn; what a server throws is kept
 * (an array made only then) while the rest still run, and thrown once all have,
 * ending the wait - one alone as it was, more in an `AggregateError`.
 */
const madeHook = ()=>{
    const all = serving.servers;
    serving.sliceMs = all.reduce((least, one)=>Math.min(least, one.sliceMs), Infinity);
    serving.hook = all.length === 0 ? null
        : all.length === 1 && all[0].words === null ? all[0].serve : ()=>{
            /** @type {unknown[] | null} */
            let failed = null;
            // Indexed: the walk of a list's own iterator is an object a step.
            for (let k = 0; k < all.length; k++)
            {
                const one = all[k];
                if (!one.live)
                {
                    continue;
                }
                if (one.words !== null)
                {
                    const now = Atomics.load(one.words, one.index);
                    if (now === one.seen)
                    {
                        continue;
                    }
                    one.seen = now;
                }
                try
                {
                    one.serve();
                }
                catch (e){
                    (failed ??= []).push(e);
                }
            }
            if (failed !== null)
            {
                throw failed.length === 1 ? failed[0] : new AggregateError(failed,
                    'bell: what this thread serves while waiting threw');
            }
        };
};

/**
 * Where this thread says which word it sleeps on (`tellSleeps`): a word of each channel and each
 * doorbell it serves by, so that who asks it something wakes it out of a wait for something else.
 * `buffer` the last such word lay in, and whether that is the sign's memory: only there does a
 * place name it. `count` of servers say it. A doorbell's (`sleeps`, its word of sleepers) counts
 * among those while it says anything but 0 (`said`): who rings it reads that word alone.
 *
 * What the word says: 0, awake, or asleep where no place names it; `IN_TURN`, at what it serves;
 * `RUNG`, asked something since that turn began; else the place of the word it sleeps on, in words
 * and one more.
 *
 * @typedef {{ words: Int32Array, index: number, buffer: ArrayBufferLike | null, same: boolean,
 *     count: number, sleeps: number, said: boolean }} Sign
 */
const IN_TURN = -1;
const RUNG = -2;
/** What `sign` said taken back: its thread awake. @param {Sign} sign */
const unsay = sign=>{
    if (sign.said)
    {
        sign.said = false;
        Atomics.store(sign.words, sign.index, 0);
        sign.sleeps >= 0 && Atomics.sub(sign.words, sign.sleeps, 1);
    }
};
/** Held weakly, as the servers of `serveHere` are: a channel dropped without a close goes.
 * @type {readonly WeakRef<Sign>[]} */
let signs = [];
/**
 * Has every blocking wait of this thread that serves say where it sleeps, in word `index` of
 * `words`. Answers the function that ends it, which holds what says it.
 *
 * @param {Int32Array} words @param {number} index @param {number} [sleeps]  a doorbell's word of
 *     sleepers, -1 for none
 */
export const tellSleeps = (words, index, sleeps = -1)=>{
    const place = words.byteOffset / 4 + index;
    signs = signs.filter(one=>one.deref() !== undefined);
    /** @type {Sign | undefined} */
    let sign = signs.map(one=>one.deref()).find(one=>one !== undefined
        && one.words.byteOffset / 4 + one.index === place
        && sameRun(one.words.buffer, words.buffer));
    if (sign === undefined)
    {
        sign = { words, index, buffer: null, same: false, count: 0, sleeps, said: false };
        Atomics.store(words, index, 0);
        signs = [...signs, new WeakRef(sign)];
    }
    sign.count++;
    const its = sign;
    let live = true;
    return ()=>{
        if (live)
        {
            live = false;
            if (--its.count === 0)
            {
                signs = signs.filter(one=>one.deref() !== its);
                // Inside its own turn, maybe: what that said goes with it.
                unsay(its);
            }
        }
    };
};
/**
 * Every sign in the memory of `words` said `IN_TURN`: a wait on one of them serves.
 *
 * @param {Int32Array} words
 */
const sayInTurn = words=>{
    for (let i = 0; i < signs.length; i++)
    {
        const sign = signs[i].deref();
        if (sign === undefined)
        {
            continue;
        }
        if (sign.buffer !== words.buffer)
        {
            sign.buffer = words.buffer;
            sign.same = sameRun(sign.words.buffer, words.buffer);
        }
        if (!sign.same)
        {
            continue;
        }
        if (!sign.said && sign.sleeps >= 0)
        {
            // Before the turn, as the word itself: a ring that finds no sleeper came before it.
            Atomics.add(sign.words, sign.sleeps, 1);
        }
        sign.said = true;
        Atomics.store(sign.words, sign.index, IN_TURN);
    }
};
/**
 * Word `at` of `words` said slept on, the turn over: false where one was asked something since the
 * turn began, which the turn may not have seen.
 *
 * @param {Int32Array} words @param {number} at
 */
const sayAsleep = (words, at)=>{
    const place = words.byteOffset / 4 + at + 1 | 0;
    let quiet = true;
    for (let i = 0; i < signs.length; i++)
    {
        const sign = signs[i].deref();
        quiet = !sign?.same || Atomics.compareExchange(sign.words, sign.index, IN_TURN, place)
            !== RUNG && quiet;
    }
    return quiet;
};
const sayAwake = ()=>{
    for (let i = 0; i < signs.length; i++)
    {
        const sign = signs[i].deref();
        sign !== undefined && unsay(sign);
    }
};
/** Tries at a thread on its way to sleep: some 20 us, where it takes less than one. */
const WAKE_TRIES = 200;
/**
 * Has the thread that says in word `index` of `words` where it sleeps (`tellSleeps`) look at what
 * it serves, after what it is to see was published: another turn, where it is at one; else woken
 * out of its sleep, the word it sleeps on not moved, so its wait looks, serves and sleeps on.
 * It says that it sleeps an instant before it does, and a notify in between wakes nobody: tried
 * again, until it wakes one or the word says else. Past the tries, as with a thread the system took
 * off its core there, the wait's slice ends its sleep.
 *
 * @param {Int32Array} words @param {number} index
 * @param {Int32Array} memory  the memory's words from its first
 */
export const wakeAsleep = (words, index, memory)=>{
    for (let tries = 0; tries < WAKE_TRIES; tries++)
    {
        const at = Atomics.load(words, index);
        if (at === 0 || at === RUNG
            || at === IN_TURN && Atomics.compareExchange(words, index, IN_TURN, RUNG) === IN_TURN)
        {
            return;
        }
        // Past the buffer this side was opened over: grown since, its slice wakes it.
        if (at !== IN_TURN && ((at >>> 0) > memory.length
            || Atomics.notify(memory, (at >>> 0) - 1) > 0))
        {
            return;
        }
    }
};
/**
 * Past a doorbell's count and its sleepers': where its thread sleeps, asleep for something else
 * (`tellSleeps`), and what says that these words are a doorbell's, written as it is made. A place
 * of two words that its host laid out itself has other things of the host's there: with no mark
 * they are neither read nor written, and its waits hear another thread's ring once a slice.
 */
const SLEEPS_ON = 2;
const MARK = 3;
const DOORBELL = 0x42454c4c;
/**
 * The words from `at` made a doorbell's, its count and sleepers as they are.
 *
 * @param {Int32Array} words @param {number} at
 */
export const markDoorbell = (words, at)=>{
    words[at + SLEEPS_ON] = 0;
    words[at + MARK] = DOORBELL;
};
/**
 * Whether a doorbell was made at word `at` of `words`, not two words laid out by a host.
 *
 * @param {Int32Array} words @param {number} at
 */
const madeAt = (words, at)=>at + MARK < words.length && Atomics.load(words, at + MARK) === DOORBELL;

/**
 * A server of this thread's waits, checked: `sliceMs` a time a sleep may take, or
 * Infinity; `bell` the place of a word in shared memory, as a doorbell's memory is.
 *
 * @param {() => void} serve @param {DoorbellMemory | undefined} bell @param {number} sliceMs
 * @returns {Server}
 */
function serverOf(serve, bell, sliceMs){
    if (!(sliceMs === Infinity || (sliceMs > 0 && sliceMs <= MAX_SPIN_MS)))
    {
        throw new RangeError(`bell: slices of ${sliceMs} ms between turns of what is served`
            + ' while waiting');
    }
    if (bell === undefined)
    {
        return { serve, live: true, words: null, index: 0, seen: 0, sliceMs };
    }
    const words = new Int32Array(sharedOnly(bell?.buffer, 'bell: a server\'s bell'));
    whole('bell', 'a server\'s bell word', bell.index, 0, words.length - 1);
    const index = bell.index;
    // Seen as one less than it is: the first turn serves what came before it.
    return { serve, live: true, words, index, seen: (Atomics.load(words, index) - 1) | 0, sliceMs };
}

/**
 * Has `serve` run in every blocking wait of this thread - a link's or a channel's
 * `ask`, a ring's wait for room, a doorbell's, a place's or a reach's wait for the
 * spaces of frames to give pages, a frame read back - so a thread another one
 * waits on answers it even while it waits on that one itself. A thread has as
 * many as it serves things: each of them, Cellar's own (a remote keeper's channel,
 * `serveKeeperChannel`) and the host's, runs at every turn, in the order given.
 * A turn runs before the wait's first sleep and after each, the waited word looked
 * at again after it, and a wait inside a turn runs none of them again.
 *
 * With `bell` (a word's place, `{ buffer, index }`, as a doorbell's memory is),
 * `serve` runs only at a turn where that word moved since its last turn read it:
 * at the first turn after it was given, and after each ring. A ring this thread
 * made before the wait - a place's demand, raised before it waits for room - is
 * served before the wait's first sleep. A ring from another thread wakes nothing:
 * a sleep watches one word, the one the wait waits on. So the thread's waits
 * sleep `sliceMs` at most between turns while the server is given (1 ms by
 * default) - a ring of another thread is served that late at most, and a turn
 * where nothing rang costs a load a bell. A request on a channel this thread serves
 * does wake it, whatever word it sleeps on (`tellSleeps`), and so does a ring of
 * `bell`, where that is a doorbell (`createDoorbell`, a link's `bell.memory`) and no
 * other word: thousands asked one after another took a slice each.
 * `sliceMs` Infinity is a server served only at a turn the wait makes anyway:
 * before its first sleep and once its word moved - its events this thread's own,
 * or ringing the word the wait sleeps on.
 *
 * Answers the function that takes it away, at once even inside a turn. What it
 * throws does not keep the other servers from running; it is thrown after them
 * and ends the wait.
 *
 * @param {() => void} serve
 * @param {{ bell?: DoorbellMemory, sliceMs?: number }} [options]
 * @returns {() => void}
 */
export function serveWhileWaiting(serve, { bell, sliceMs = 1 } = {}){
    if (typeof serve !== 'function')
    {
        throw new TypeError('bell: what is served while waiting is a function');
    }
    const one = serverOf(serve, bell, sliceMs);
    const untell = one.words !== null && madeAt(one.words, one.index)
        ? tellSleeps(one.words, one.index + SLEEPS_ON, one.index + 1) : null;
    serving.servers = [...serving.servers, one];
    madeHook();
    return ()=>{
        if (one.live)
        {
            one.live = false;
            serving.servers = serving.servers.filter(other=>other !== one);
            madeHook();
            untell?.();
        }
    };
}

/**
 * Blocks until `words[index]` is no longer `seen`: for a thread that may
 * block (`mayWait`: a worker, never a page's own thread). The thread's servers
 * (`serveWhileWaiting`) run while it sleeps.
 *
 * @param {Int32Array} words @param {number} index @param {number} seen
 * @param {number} sleeps  the word counting the waits asleep on `index`, or -1: counted
 *     nowhere, for a word whose own value says a thread sleeps on it (a lock's state of
 *     sleepers, `words.js`), whose waker notifies by that value; then it sleeps once and
 *     answers, the caller looking at the word again, and `bell` is `index`
 * @param {number} [deadline]  on the clock of `performance.now()`; Infinity by default
 * @param {number | Spin} [spinMs]  how long it looks before it sleeps, 0 sleeps at once; or a
 *     spin that learns (`createSpin`), its side's own; by default this thread's own spin that
 *     learns, of `SPIN_MS` at most
 * @param {number} [closed]  a word that, once not zero, ends the wait (none by default)
 * @param {number} [bell]  the word it sleeps on, `index` by default
 * @param {(() => void) | null} [serve]  what this wait alone serves, beside the thread's hook
 *     and before it, in the same place: before each sleep, the word looked at again after it,
 *     what it throws ending the wait. The caller has every event it serves ring `bell`, so it
 *     takes no slice of its own: with no thread's hook the wait sleeps until the bell moves,
 *     with one the hook's slice bounds the sleep as in any wait
 * @returns {WaitEnd}
 */
export function waitFor(words, index, seen, sleeps, deadline = Infinity, spinMs = ownSpin(),
    closed = -1, bell = index, serve = null)
{
    seen |= 0;
    // Counted nowhere with no look first, nothing to close it and no hook to run: a
    // lock's sleep, straight after its caller's move (`sleepOnce`).
    if (sleeps < 0 && spinMs === 0 && closed < 0 && serve === null
        && (serving.hook === null || serving.running))
    {
        checkTimes(deadline, 0);
        const left = deadline === Infinity ? Infinity : deadline - clock.now();
        return left > 0 ? sleepOnce(words, seen, left === Infinity ? undefined : left, bell)
            : 'timed-out';
    }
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
        return sleepFor(words, index, seen, sleeps, deadline, closed, bell, serve);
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
            return sleepFor(words, index, seen, sleeps, deadline, closed, bell, serve);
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
                return sleepFor(words, index, seen, sleeps, deadline, closed, bell, serve);
            }
        }
    }
    if (spin !== null)
    {
        spin.looks = learnt(spin, looks, false);
    }
    return 'moved';
}

/** Whether a wait begun now runs no server of this thread's. */
const nothingServed = ()=>serving.hook === null || serving.running;

/** Run one turn without sleeping, including on threads that cannot block. */
export function serveTurn(){
    const hook = serving.running ? null : serving.hook;
    if (hook === null)
    {
        return false;
    }
    serving.running = true;
    try
    {
        hook();
        return true;
    }
    finally
    {
        serving.running = false;
    }
}

/**
 * A wait of `timeoutMs` on a word that is its own bell, with nothing of the thread's to serve: no
 * clock is read, as each reading is a number made on the heap, five of them a wait where a
 * side of a game waits a thousand times a second. The sleep is given the time as it came, so
 * a wait that looked first ends that much later: a spin's length at most, and never more than
 * its own time. A sleep that ends with the word where it was, which no ring does, is waited on
 * from the clock.
 *
 * @param {Int32Array} words @param {number} index @param {number} seen @param {number} sleeps
 * @param {number} timeoutMs @param {Spin} spin
 * @returns {WaitEnd}
 */
function waitTimed(words, index, seen, sleeps, timeoutMs, spin){
    seen |= 0;
    const most = nextLooks(spin);
    if (timeoutMs <= 0)
    {
        return Atomics.load(words, index) === seen ? 'timed-out' : 'moved';
    }
    const reach = timeoutMs >= MAX_SPIN_MS ? most : Math.min(most, looksFor(timeoutMs));
    let looks = 0;
    while (looks < reach && Atomics.load(words, index) === seen)
    {
        looks++;
    }
    if (Atomics.load(words, index) !== seen)
    {
        if (most > 0)
        {
            spin.looks = learnt(spin, looks, false);
        }
        return 'moved';
    }
    // One the time cut short says nothing of the side's waits (`waitFor`).
    if (most > 0 && looks >= most - (most >>> 3))
    {
        spin.looks = learnt(spin, looks, true);
    }
    const refused = refusalOf(words);
    if (refused !== null)
    {
        throw refused;
    }
    let ended;
    Atomics.add(words, sleeps, 1);
    try
    {
        ended = Atomics.wait(words, index, seen, timeoutMs);
    }
    finally
    {
        Atomics.sub(words, sleeps, 1);
    }
    if (Atomics.load(words, index) !== seen)
    {
        // It counted itself asleep: a move now is a wake.
        return 'woke';
    }
    return ended === 'timed-out' ? 'timed-out'
        : sleepFor(words, index, seen, sleeps, deadlineOf(timeoutMs), -1, index, null);
}

/**
 * The sleeping half of `waitFor`, with no look first.
 *
 * @param {Int32Array} words @param {number} index @param {number} seen @param {number} sleeps
 * @param {number} deadline @param {number} closed @param {number} bell
 * @param {(() => void) | null} serve
 * @returns {WaitEnd}
 */
function sleepFor(words, index, seen, sleeps, deadline, closed, bell, serve){
    if (signs.length === 0 || serving.hook === null || serving.running)
    {
        return sleepIn(words, index, seen, sleeps, deadline, closed, bell, serve, false);
    }
    try
    {
        return sleepIn(words, index, seen, sleeps, deadline, closed, bell, serve, true);
    }
    finally
    {
        sayAwake();
    }
}

/**
 * `sleepFor`, `told` where the thread says where it sleeps (`tellSleeps`).
 *
 * @param {Int32Array} words @param {number} index @param {number} seen @param {number} sleeps
 * @param {number} deadline @param {number} closed @param {number} bell
 * @param {(() => void) | null} serve @param {boolean} told
 * @returns {WaitEnd}
 */
function sleepIn(words, index, seen, sleeps, deadline, closed, bell, serve, told){
    let slept = false;
    // Each reading of the clock is a number made on the heap, and a wait that serves in slices of
    // a millisecond took two a slice. Read before the first, then once in some slices, `unread` how
    // many go without: never more than half of what is left holds, by how long the turns since the
    // last reading (`since`) took with what they served.
    let unread = 0;
    let lastLeft = 0;
    let since = 0;
    // Whether the sleep before was of all the time left, or there was none: its end is looked at
    // before anything is served again.
    let allLeft = true;
    // Read again only as the servers change: a field of a fraction or Infinity is a number made
    // at each reading.
    let { servers, sliceMs } = serving;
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
        /** @type {number | undefined} undefined for no end; a slice as it is, no number made */
        let sleep;
        if (deadline !== Infinity && allLeft)
        {
            const left = deadline - clock.now();
            if (left <= 0)
            {
                return 'timed-out';
            }
            sleep = left;
            lastLeft = left;
            since = 0;
        }
        // Asked before it serves or counts itself asleep: a wait it cannot make
        // leaves no sleeper and runs nothing.
        const refused = refusalOf(words);
        if (refused !== null)
        {
            throw refused;
        }
        // This wait's own server first: what the thread's hook does after it may wait on
        // what it serves. Its events ring the bell, so it asks no slice.
        if (serve !== null)
        {
            serve();
            if (Atomics.load(words, index) !== seen)
            {
                break;
            }
        }
        // Said before the turn, at each, as a wait inside `serve` said its own.
        told && sayInTurn(words);
        const served = serveTurn();
        if (served)
        {
            if (servers !== serving.servers)
            {
                ({ servers, sliceMs } = serving);
                unread = 0;
            }
            // What it served may be what this wait waits for.
            if (Atomics.load(words, index) !== seen)
            {
                break;
            }
        }
        // The time the server and the hook took is off the sleep: a serve of 85 ms
        // in a wait of 60 sleeps no more. An endless wait reads no clock.
        if (served && sliceMs !== Infinity)
        {
            sleep = sliceMs;
        }
        since++;
        if (unread > 0 && served)
        {
            unread--;
            allLeft = false;
        }
        else if (deadline !== Infinity && (serve !== null || served || !allLeft))
        {
            const left = deadline - clock.now();
            if (left <= 0)
            {
                return 'timed-out';
            }
            if (!served || left < sliceMs)
            {
                sleep = left;
            }
            allLeft = sleep === left;
            // 4, 2, 1 or none of what is left.
            const turn = (lastLeft - left) / since + sliceMs;
            unread = !served ? 0 : left > 8 * turn ? 4 : left > 4 * turn ? 2
                : left > 2 * turn ? 1 : 0;
            lastLeft = left;
            since = 0;
        }
        if (told && !sayAsleep(words, bell))
        {
            // Asked something as it served: another turn before it sleeps.
            continue;
        }
        if (sleeps < 0)
        {
            // Counted nowhere: one sleep of a slice at most, and its caller looks
            // again, serving the hook again in its next wait.
            return sleepOnce(words, seen, sleep, bell);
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
                Atomics.wait(words, bell, rung, sleep);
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
 * Why a blocking wait on `words` cannot be made on this thread (`CannotWait`), or null.
 *
 * @param {Int32Array} words
 */
const refusalOf = words=>(!isShared(words.buffer)
    ? new CannotWait('bell: a blocking wait on a word', 'shared memory', NOT_SHARED)
    : !mayBlock() ? new CannotWait() : null);

/**
 * The one sleep of a wait counted nowhere, of `left` ms (Infinity for no end),
 * the wait comparing the word itself: how it ended, its caller looking again.
 * A look here, before or after, would be one more load of a line the other
 * thread is writing, which a lock handed back and forth pays at every sleep.
 * With no look first, no closed word and nothing to serve, `waitFor` comes
 * here before it reads a spin; with a hook, `sleepFor` comes here once the
 * hook was served, a slice at most. Nothing stands between its caller's last
 * move of the word and the sleep - a lock's `xchg 2` and the sleep on 2: a
 * release that comes between them finds 2 and notifies nobody (the engine's
 * lock of waiters taken for nothing), and the sleep then finds the word moved
 * and its caller goes round again. Two to eight threads taking and giving a
 * lock as fast as they could took 1.3 times as long a take as the lock written
 * by hand with some 25 ns of work there, 1.2 times with the checks a sleep
 * makes (`scripts/bench-bell.mjs --modes lock`); so it asks why it cannot wait
 * (`refusalOf`) only where the engine refused the sleep.
 *
 * @param {Int32Array} words @param {number} seen @param {number | undefined} left
 * @param {number} bell
 * @returns {WaitEnd}
 */
function sleepOnce(words, seen, left, bell){
    try
    {
        return Atomics.wait(words, bell, seen, left)
            === 'not-equal' ? 'moved' : 'woke';
    }
    catch (e){
        throw refusalOf(words) ?? e;
    }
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
        if (typeof first === 'string' && quit?.over)
        {
            return Promise.resolve(quit.over(first));
        }
        return typeof first === 'string' ? ENDED[first]
            : sleptAsync(first, words, index, seen, sleeps, deadline, closed, bell, quit);
    }
    catch (e){
        return Promise.reject(e);
    }
}

/**
 * `waitForAsync` with no promise of its own: how the wait ended where it did without sleeping,
 * its caller going on at once, or null, and `quit.over` is called with the end as it wakes. What
 * a loop waits with that a kept function goes on with: a promise handed out is one more, and
 * each that waits on it makes another.
 *
 * @param {Int32Array} words @param {number} index @param {number} seen @param {number} sleeps
 * @param {number} deadline @param {WaitQuit} quit  with its `over`
 * @returns {WaitEnd | null}
 */
const waitOver = (words, index, seen, sleeps, deadline, quit)=>{
    seen |= 0;
    checkTimes(deadline, 0);
    const first = lookAsync(words, index, seen, sleeps, deadline, -1, index);
    if (typeof first === 'string')
    {
        return first;
    }
    // What `over` throws is nobody's to catch: said as any error of the loop is.
    void sleptAsync(first, words, index, seen, sleeps, deadline, -1, index, quit);
    return null;
};

/** What a wait on the event loop that ended without sleeping answers, by how. */
const ENDED = Object.freeze(/** @type {Record<WaitEnd, Promise<WaitEnd>>} */ ({
    moved: Promise.resolve('moved'),
    woke: Promise.resolve('woke'),
    'timed-out': Promise.resolve('timed-out'),
    closed: Promise.resolve('closed'),
}));

/**
 * One wait on the event loop while it sleeps: what it waits for, and `woken`, what its sleep
 * ends with, made once with the record. As many are kept as this thread's waits ever slept
 * at once, each used again by a later one, so a wait makes only what the engine makes: its
 * sleep, that sleep's promise and the one the wait is answered with. A wake that finds the
 * word unmoved makes the wait an answer of its own, `resolve`, which every later wake keeps:
 * the next sleep's promise answered instead would hold one more for each such wake.
 * `at`, its place among those asleep (`late`), and `movedAt`, when its word was first seen moved
 * with it asleep still, 0 for never.
 *
 * @typedef {{ words: Int32Array, index: number, seen: number, sleeps: number, deadline: number,
 *     closed: number, bell: number, quit: WaitQuit | null, at: number, movedAt: number,
 *     resolve: ((end: WaitEnd) => void) | null, reject: ((error: unknown) => void) | null,
 *     woken: () => WaitEnd | Promise<WaitEnd> | undefined,
 *     lost: (error: unknown) => WaitEnd | undefined }} Sleeper
 */

const late = losesWakes(globalThis) ? createLateness() : null;
/** @param {Sleeper} sleeper */
const watchSleep = sleeper=>{
    const { asleep } = /** @type {ReturnType<typeof createLateness>} */ (late);
    sleeper.at = asleep.length;
    sleeper.movedAt = 0;
    asleep.push(sleeper);
};
/** @param {Sleeper} sleeper */
const watchedWoke = sleeper=>{
    const { asleep, woke } = /** @type {ReturnType<typeof createLateness>} */ (late);
    const last = /** @type {Sleeper} */ (asleep.pop());
    if (last !== sleeper)
    {
        asleep[sleeper.at] = last;
        last.at = sleeper.at;
    }
    sleeper.movedAt !== 0 && woke(sleeper.movedAt);
};
/**
 * How late this thread's event loop came to its waits, in ms, where the platform loses wakes (a
 * worker of WebKit's), null elsewhere: `turnMs` the longest turn (`Doorbell.turnThen`), `timerMs`
 * the latest its timer came that turns the loop while a wait sleeps, `asleepMs` the longest a wait
 * slept on once that timer saw its word moved, and `lost` how many did: a wake that came late or
 * never. Each with when it was, on this thread's `performance.now()`.
 */
export const loopLateness = ()=>(late === null ? null : { ...late.said });

/** The records of waits that sleep no more. */
const spareSleepers = /** @type {typeof createSpares<Sleeper>} */ (createSpares)();
const NO_WORDS = new Int32Array(0);
/** @returns {Sleeper} */
const newSleeper = ()=>{
    /** @type {Sleeper} */
    const sleeper = { words: NO_WORDS, index: 0, seen: 0, sleeps: 0, deadline: Infinity, closed: -1,
        bell: 0, quit: null, at: -1, movedAt: 0, resolve: null, reject: null,
        woken: ()=>sleepOver(sleeper),
        lost: error=>sleepLost(sleeper, error) };
    return sleeper;
};
/** A wait of `quit` asleep now: one `idle` holds its thread no more. @param {WaitQuit | null} quit */
const asleepBy = quit=>{
    if (quit !== null)
    {
        quit.asleep = true;
        if (quit.idle === true)
        {
            letGo();
        }
    }
};
/**
 * `awake` of a wait made with `quit`: one `idle` let go of its thread as it slept.
 *
 * @param {WaitQuit | null} quit @param {Int32Array} words @param {number} sleeps
 */
export const awakeBy = (quit, words, sleeps)=>{
    if (quit?.idle === true)
    {
        Atomics.sub(words, sleeps, 1);
        return;
    }
    awake(words, sleeps);
};
/**
 * A wait that sleeps (`sleeping`, `lookAsync`'s), its end answered by the promise.
 *
 * @param {Promise<unknown>} sleeping @param {Int32Array} words @param {number} index
 * @param {number} seen @param {number} sleeps @param {number} deadline @param {number} closed
 * @param {number} bell @param {WaitQuit | null} quit
 * @returns {Promise<WaitEnd>}
 */
const sleptAsync = (sleeping, words, index, seen, sleeps, deadline, closed, bell, quit)=>{
    const sleeper = spareSleepers.pop() ?? newSleeper();
    sleeper.words = words;
    sleeper.index = index;
    sleeper.seen = seen;
    sleeper.sleeps = sleeps;
    sleeper.deadline = deadline;
    sleeper.closed = closed;
    sleeper.bell = bell;
    sleeper.quit = quit;
    asleepBy(quit);
    late !== null && watchSleep(sleeper);
    return /** @type {Promise<WaitEnd>} */ (sleeping.then(sleeper.woken, sleeper.lost));
};
/**
 * The wait of `sleeper` over, ended as `end` says or by what its look threw (`error`): its
 * record spare, holding nothing of it, and its answer told where it has one of its own.
 *
 * @param {Sleeper} sleeper @param {WaitEnd | null} end  null: `error` ended it
 * @param {unknown} [error] @returns {WaitEnd | undefined}
 */
const endSleep = (sleeper, end, error)=>{
    const { resolve, reject, quit } = sleeper;
    sleeper.words = NO_WORDS;
    sleeper.quit = null;
    sleeper.resolve = null;
    sleeper.reject = null;
    spareSleepers.push(sleeper);
    try
    {
        if (end === null)
        {
            if (quit?.broke)
            {
                quit.broke(error);
                return undefined;
            }
            throw error;
        }
        const answer = quit?.over ? quit.over(end) : end;
        resolve?.(answer);
        return answer;
    }
    catch (e){
        if (reject === null)
        {
            throw e;
        }
        reject(e);
        return undefined;
    }
};
/**
 * A sleep of `sleeper` that failed, as one a host put in place of the platform's may: off the
 * count, and its wait ended by the error.
 *
 * @param {Sleeper} sleeper @param {unknown} error @returns {WaitEnd | undefined}
 */
const sleepLost = (sleeper, error)=>{
    late !== null && watchedWoke(sleeper);
    const { quit } = sleeper;
    if (quit === null || !quit.ended)
    {
        awakeBy(quit, sleeper.words, sleeper.sleeps);
    }
    if (quit !== null)
    {
        quit.asleep = false;
    }
    return endSleep(sleeper, null, error);
};
/**
 * The answer of a wait whose word stood still at a wake, made once a wait at most. Apart from
 * `sleepOver`, which would make room for these functions at each sleep of any wait.
 *
 * @param {Sleeper} sleeper @returns {Promise<WaitEnd>}
 */
const ownAnswer = sleeper=>new Promise((resolve, reject)=>{
    sleeper.resolve = resolve;
    sleeper.reject = reject;
});
/**
 * A sleep of `sleeper` over: how its wait ended, or, where its word stands still, asleep
 * again, the wait's own answer the first time and nothing after.
 *
 * @param {Sleeper} sleeper @returns {WaitEnd | Promise<WaitEnd> | undefined}
 */
const sleepOver = sleeper=>{
    late !== null && watchedWoke(sleeper);
    DEADLINES?.look();
    const { words, index, seen, sleeps, quit } = sleeper;
    // Ended by its owner (`Doorbell.quit`): off the count already.
    if (quit === null || !quit.ended)
    {
        awakeBy(quit, words, sleeps);
    }
    if (quit !== null)
    {
        quit.asleep = false;
        if (quit.ended)
        {
            return endSleep(sleeper, 'closed');
        }
    }
    // Its word moved, as nearly every wake is for: its time is a fraction, a number made as it
    // is read.
    if (Atomics.load(words, index) !== seen)
    {
        return endSleep(sleeper, 'woke');
    }
    const { deadline, closed, bell } = sleeper;
    let end;
    try
    {
        end = lookAsync(words, index, seen, sleeps, deadline, closed, bell);
    }
    catch (e){
        return endSleep(sleeper, null, e);
    }
    if (typeof end === 'string')
    {
        // It counted itself asleep: a move now is a wake.
        return endSleep(sleeper, end === 'moved' ? 'woke' : end);
    }
    asleepBy(quit);
    late !== null && watchSleep(sleeper);
    end.then(sleeper.woken, sleeper.lost);
    // One that tells its quit has no promise to keep.
    return sleeper.resolve !== null || quit?.broke ? undefined : ownAnswer(sleeper);
};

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
        // An endless wait reads no clock.
        const left = deadline === Infinity ? Infinity : deadline - clock.now();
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
                // Node drops the part of a millisecond: a sleep of the last 0.3 ms ended at
                // once, slept again some 50 times till the deadline. Rounded up there.
                // A word of memory not shared only this thread moves, between turns:
                // looked at again on a later turn, as where there is no waitAsync.
                const waited = isShared(words.buffer) ? /** @type {any} */ (Atomics).waitAsync
                    ?.(words, bell, rung, left === Infinity || DEADLINES !== null ? undefined
                        : NODE ? Math.ceil(left) : left) : undefined;
                if (waited?.async || !waited)
                {
                    waited && left !== Infinity && DEADLINES?.add(words, bell, deadline);
                    hold();
                    // No waitAsync here, or memory not shared: look again on a later turn.
                    // cold loop: a timer's turn only where the platform has no other wait.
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
/** What turns the loop while a wait sleeps, where the platform loses wakes. */
export const TURNS = losesWakes(globalThis) ? createTurns(()=>held > 0, (turn, ms)=>
    setTimeout(()=>{
        DEADLINES?.look();
        turn();
    }, ms), asked=>late?.looked(asked)) : null;
/** The deadlines of this thread's waits, where the platform's own are not to be used. */
const DEADLINES = losesWakes(globalThis) ? createDeadlines({
    later: (then, ms)=>setTimeout(then, ms), now: ()=>performance.now(),
    // On a word nobody moves or notifies: it always runs to its end, and no two at once.
    beat: ms=>/** @type {any} */ (Atomics).waitAsync(still ??= new Int32Array(newBuffer(4)), 0, 0,
        ms).value }) : null;
/** @type {Int32Array | null} */
let still = null;
/**
 * Node lets a thread whose loop has only async waits end: something of the
 * loop's own keeps it while any sleeps, one for all of them, not a timer
 * made a sleep. A browser keeps its threads, and a wait costs a timer in WebKit
 * alone, which loses wakes (`lost-turns.js`).
 */
export const hold = ()=>{
    held++;
    TURNS?.began();
    if (NODE && held === 1)
    {
        holding ??= setInterval(()=>{}, 1 << 30);
        // Kept between waits, holding the thread only while one sleeps.
        /** @type {any} */ (holding).ref();
    }
};
export const letGo = ()=>{
    if (--held === 0 && holding !== null)
    {
        /** @type {any} */ (holding).unref();
    }
};

/**
 * `promise`, the thread's loop turned while it is awaited: for one the engine itself settles from
 * another thread as it settles `Atomics.waitAsync` (`WebAssembly.compile` and `instantiate`),
 * whose wake a worker of WebKit's loses the same way (`lost-turns.js`). Itself elsewhere.
 *
 * @template T @param {Promise<T>} promise @returns {Promise<T>}
 */
export const turning = promise=>{
    if (TURNS === null)
    {
        return promise;
    }
    hold();
    return promise.finally(letGo);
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
    checkTimes(deadline, 0);
    Atomics.add(words, sleeps, 1);
    try
    {
        for (let seen = Atomics.load(words, index); !ready(); seen = Atomics.load(words, index))
        {
            // Its sleep awaited here, not a promise of the wait's own over it.
            const sleeping = lookAsync(words, index, seen, sleeps, deadline, -1, index);
            if (typeof sleeping !== 'string')
            {
                await sleeping;
                awake(words, sleeps);
            }
            else if (sleeping === 'timed-out')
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
 * Where a doorbell lies, from word `index` of the buffer: `doorbellBytes()` of it, all Cellar's,
 * whatever of them it uses (`createDoorbell`). Its first word is the count it is rung by, the
 * second the count of the waits asleep on it.
 *
 * @typedef {{ buffer: SharedArrayBuffer, index: number }} DoorbellMemory
 */

/** The bytes a doorbell takes where it is placed, a line of their own: none of them is the host's. */
export const doorbellBytes = ()=>64;

/**
 * A doorbell at byte `at` of `memory` (a range of one shared memory,
 * `doorbellBytes()` long, as every primitive is placed), or of its own. All of that range is the
 * doorbell's: how many of its words are used is Cellar's to change.
 *
 * @param {{ memory?: WebAssembly.Memory | SharedArrayBuffer, at?: number }} [place]
 * @returns {DoorbellMemory}
 */
export function createDoorbell({ memory, at } = {}){
    if (memory === undefined)
    {
        const buffer = newBuffer(16);
        markDoorbell(new Int32Array(buffer), 0);
        return { buffer, index: 0 };
    }
    const place = placeIn('doorbell', { memory, at }, doorbellBytes());
    markDoorbell(new Int32Array(place.buffer, place.at, 4), 0);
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
    const buffer = memory.buffer;
    // Whole words of the buffer read once: it may end mid-word or past 4 GiB.
    const words = new Int32Array(buffer, 0, Math.floor(buffer.byteLength / 4));
    const at = memory.index;
    const sleeps = at + 1;
    const sleepsOn = madeAt(words, at) ? at + SLEEPS_ON : -1;
    /** The spin of this opening's waits: the thread that waits on it opens it. */
    const spin = createSpin();
    return {
        memory,
        /** What this opening's waits learnt of their spin, for diagnostics. */
        spin,
        /** The count now. */
        seen: ()=>Atomics.load(words, at),
        /**
         * Blocks until the count is no longer `seen`, looking first as long as
         * this opening's waits learnt to (`createSpin`): up to `spinMs` where it
         * is named (`spinUpTo`), and for this opening's waits after it. For a
         * thread that may block.
         *
         * @param {number} seen @param {number} [timeoutMs] @param {number} [spinMs]
         * @returns {WaitEnd}
         */
        wait: (seen, timeoutMs, spinMs)=>{
            const looking = spinMs === undefined ? spin : spinUpTo(spin, spinMs);
            // One of no time serves nothing: it looks and answers.
            if (timeoutMs === undefined || timeoutMs === Infinity
                || !(timeoutMs <= 0 || nothingServed()))
            {
                return waitFor(words, at, seen, sleeps, deadlineOf(timeoutMs), looking);
            }
            return waitTimed(words, at, seen, sleeps, checkTimeout(timeoutMs), looking);
        },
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
         * `waitAsync` for a loop: how it ended, where it did without sleeping, or null, and
         * `quit.over` is told as it wakes. Makes what the platform makes for a wait alone.
         *
         * @param {number} seen @param {number | undefined} timeoutMs
         * @param {import('./bell.js').WaitQuit} quit
         * @returns {WaitEnd | null}
         */
        waitOver: (seen, timeoutMs, quit)=>waitOver(words, at, seen, sleeps,
            deadlineOf(timeoutMs), quit),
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
                awakeBy(quit, words, sleeps);
            }
        },
        /** Moves the count on and wakes the waits asleep on it. */
        ring(){
            if (!ring(words, at, sleeps))
            {
                return false;
            }
            // Not from inside this thread's own turn, whose next sees the count moved.
            if (sleepsOn >= 0 && !serving.running)
            {
                wakeAsleep(words, sleepsOn, words);
            }
            return true;
        },
        /**
         * A promise settled after one turn of this thread's event loop: its timers
         * due, messages and other tasks queued before it run first. Node's
         * `setImmediate` twice where there is one: one pass of its loop runs an
         * immediate after its I/O but its timers only at the start of the next, so a
         * timer due before a turn begun inside a timer runs only before the second
         * (measured, Node 24). Elsewhere an async wait on this thread's own word, which
         * the thread notifies itself at once: its waking is a task of its own, not a
         * nested zero timeout, which a browser clamps to 4 ms. Notified before this answers, it
         * sleeps no more: nothing counts it, and its promise is the platform's own.
         *
         * @returns {Promise<unknown>}
         */
        turn: ()=>{
            const next = nextTurn();
            if (next !== null)
            {
                return next;
            }
            // No waitAsync here: a turn by a timer, as such a wait's.
            const woken = waitForAsync(words, at, Atomics.load(words, at), sleeps);
            ring(words, at, sleeps);
            return woken;
        },
        /**
         * `turn` for a loop: `then`, a function its caller keeps, called after the turn.
         *
         * @param {() => void} then
         */
        turnThen: then=>turnThen(then),
    };
}

/** Whether the thread has Node's `setImmediate`, a turn of its loop (`turn`). */
const IMMEDIATE = typeof setImmediate === 'function';
/** @param {(value?: any) => void} resolve */
const immediate = resolve=>{
    setImmediate(setImmediate, resolve);
};
/**
 * How long a thread serves one side that asks on and on before its event loop has a turn: the
 * loop serves the others, and one of those may be what that side asks on for.
 */
export const SERVE_MS = 8;
/**
 * An async wait on this thread's own word, notified at once: its promise, null where the platform
 * has none.
 *
 * @returns {Promise<unknown> | null}
 */
const wokenHere = ()=>{
    const word = ownWord();
    const waited = isShared(word.buffer)
        ? /** @type {any} */ (Atomics).waitAsync?.(word, 0, word[0]) : undefined;
    waited?.async && Atomics.notify(word, 0);
    return waited?.async ? waited.value : null;
};

const noTurn = ()=>{};
/** The functions turns under way go on with, in their order. @type {(() => void)[]} */
const turns = [];
let turnsFrom = 0;
let turnsTo = 0;
/** @type {MessagePort | null} */
let turnPort = null;
const turned = ()=>{
    late?.turnOver();
    const then = turns[turnsFrom];
    turns[turnsFrom++] = noTurn;
    // Written over from the start once all went on: the list keeps its room.
    if (turnsFrom === turnsTo)
    {
        turnsFrom = turnsTo = 0;
    }
    then();
};
const WEBKIT = inWebKit(globalThis);
/** @type {MessagePort | null} */
let rowPort = null;
/** @param {() => void} then */
const inRow = then=>{
    if (rowPort === null)
    {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = then;
        rowPort = port2;
    }
    rowPort.postMessage(0);
};
const wakeTurn = createWakeTurns(turned, { woken: wokenHere, later: then=>setTimeout(then, 0),
    inRow, now: ()=>performance.now() });
/**
 * `then` called after a turn of this thread's event loop, as `nextTurn`'s promise is settled: in a
 * browser by a message this thread sends itself, whose handler is one for all. A wait on a word
 * makes the engine's answer, its promise and the one of its `then` at each turn, some 150 bytes in
 * Chrome where a message makes 16. The order is `nextTurn`'s (`hosts.cases.fixture.js`).
 *
 * In WebKit by a wait on this thread's own word that wakes, and by a timer now and then
 * (`createWakeTurns`). The wait alone runs before every timer and message of a worker, which had
 * one timer in a second of turns; a port's messages pass through the page's thread, and a turn
 * took as long as that was busy, 41 ms (measured, 2.52.6).
 *
 * @param {() => void} then
 */
export const turnThen = then=>{
    if (IMMEDIATE)
    {
        setImmediate(setImmediate, then);
        return;
    }
    turns[turnsTo++] = then;
    if (WEBKIT)
    {
        late?.turnBegan();
        // Its wake is the engine's as any wait's: the timer that turns the loop is kept for it too.
        TURNS?.began();
        DEADLINES?.look();
        wakeTurn();
        return;
    }
    if (turnPort === null)
    {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = turned;
        turnPort = port2;
    }
    turnPort.postMessage(0);
};
/**
 * A promise settled after a turn of this thread's event loop (`Doorbell.turn`), null where the
 * platform has no way to one but a timer.
 *
 * @returns {Promise<unknown> | null}
 */
export const nextTurn = ()=>{
    if (IMMEDIATE)
    {
        return new Promise(immediate);
    }
    return WEBKIT ? new Promise(/** @type {any} */ (turnThen)) : wokenHere();
};

/** @typedef {ReturnType<typeof openDoorbell>} Doorbell */

/**
 * What a wait on the event loop is ended by at once (`Doorbell.quit`): whether it
 * sleeps now, and whether it was ended. Made once by its owner, `ended` false again
 * before each wait.
 *
 * `over`, where it is given, is told how the wait ended and answers what the wait's promise
 * is settled with, or throws what it fails with: what an owner does as its wait ends, with
 * no promise of its own over the wait's. `broke` is told in its place what the wait itself failed
 * with, for one with no promise (`Doorbell.waitOver`). `idle`, the wait does not hold a Node
 * thread, as a watch kept beside waits that do.
 *
 * @typedef {{ asleep: boolean, ended: boolean, over?: (end: WaitEnd) => any,
 *     broke?: (error: unknown) => void,
 *     idle?: boolean }} WaitQuit
 */

/**
 * The servers of this thread a blocking wait of the same thread would wait
 * for, by the number of what their requests are written to (`drawNumber`): the
 * loop that would answer them is the one the wait blocks, so the wait serves
 * them in place. One for every kind of server (a channel's, a link's side). By
 * the number its memory holds, not by a view: two readings of one place, or two
 * copies of one memory posted apart, are two objects over one server. The number
 * as its text, made once at open: a number of 53 bits is no small integer, and
 * would be boxed at each look.
 *
 * Held weakly: the server's owner holds it (through the function `serveHere`
 * answers), so a side its host dropped without closing it - or whose other side
 * closed - goes with everything it holds, not kept by this thread's registry for
 * the run; `gone` drops its entry. A look (`serverLook`) remembers what it found
 * until any server of the thread comes or goes (`epoch`): a hot look pays no
 * `deref`, a call into the runtime, and what it remembers is held by its owner
 * (the other side of the same link), never by the registry.
 *
 * @type {Map<string, WeakRef<() => number>>}
 */
const servers = new Map();
/** Moved as a server of this thread comes or goes: a look made at another looks again. */
let epoch = 0;

/** Drops the entry of a server collected, where no other server took its number since. */
const gone = new FinalizationRegistry(/** @param {string} number */ number=>{
    if (servers.get(number)?.deref() === undefined)
    {
        servers.delete(number);
        epoch++;
    }
});

/**
 * Has a blocking wait of this thread for what `number` names (its text) run `serve`
 * (which says how many requests it answered) until the function returned is called.
 * The registry holds `serve` weakly: the caller keeps the function returned, which
 * holds it, for as long as it serves.
 *
 * @param {string} number @param {() => number} serve
 * @returns {() => void}
 */
export function serveHere(number, serve){
    servers.set(number, new WeakRef(serve));
    gone.register(serve, number, serve);
    epoch++;
    return ()=>{
        gone.unregister(serve);
        if (servers.get(number)?.deref() === serve)
        {
            servers.delete(number);
        }
        epoch++;
    };
}

/**
 * A look for the server of what `number` names (its text) in this thread, made once
 * by whoever waits for it (`servedHere`).
 *
 * @param {string} number
 * @returns {{ number: string, epoch: number, serve: (() => number) | undefined }}
 */
export const serverLook = number=>({ number, epoch: -1, serve: undefined });

/** @typedef {ReturnType<typeof serverLook>} ServerLook */

/**
 * Serves what `look` names in place where its server is in this thread: how many it
 * answered, or -1 where it is not here.
 *
 * @param {ServerLook} look
 */
export const servedHere = look=>{
    if (look.epoch !== epoch)
    {
        look.serve = servers.get(look.number)?.deref();
        look.epoch = epoch;
    }
    return look.serve === undefined ? -1 : look.serve();
};
