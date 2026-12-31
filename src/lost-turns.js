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
 * @param {(asked: number) => void} [told]  called at each, with how many ms ahead it was asked, and
 *     with 0 as the first of a row is
 */
export function createTurns(asleep, later = setTimeout, told = ()=>{}){
    let turning = false;
    let begun = false;
    let left = 0;
    let asked = TURN_MS;
    const turn = ()=>{
        told(asked);
        left = begun || asleep() ? LEFT_TURNS : left - 1;
        turning = left > 0;
        asked = begun ? TURN_MS : IDLE_MS;
        turning && later(turn, asked);
        begun = false;
    };
    return {
        /** A wait began. */
        began(){
            begun = true;
            if (!turning)
            {
                turning = true;
                asked = TURN_MS;
                told(0);
                later(turn, TURN_MS);
            }
        },
    };
}

/** How often a turn is a timer's in WebKit. */
const TIMED_MS = 8;
/** And where the thread stood as long between its turns, as one that turns once a picture. */
const RARE_MS = 100;
/**
 * A turn of WebKit's, where a wake runs before every timer and message, and a timer only once no
 * message is left to be read: the function answered calls `goOn` once for each call of it, by the
 * wake of a wait on this thread's own word, and once in `TIMED_MS` by a timer, so that the thread's
 * others have their time. While messages come on and on no timer comes, and a
 * turn in a flood of them stood 5.6 s: a message to this thread itself stands in their row, and
 * whichever is first makes the turn. The turn after one a message made is a wake's again: the
 * message was the row's last, and with one in it at every turn no timer of the thread came, in a
 * minute of such a flood in Safari. Not a wait with an end of its own: while one stood, other
 * threads' wakes came some 10 ms late (measured, 2.52.6).
 *
 * Each message is an event the engine makes and collects late: a thread that turns once a picture
 * made one for each. It stood between, and its timers had their time then, so it needs few.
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
    /** Whether a message made the last timed turn, the timer of it to come still. */
    let byMessage = false;
    /** When the last turn was over. */
    let overAt = -Infinity;
    const go = ()=>{
        goOn();
        overAt = now();
    };
    const first = ()=>{
        if (due)
        {
            due = false;
            go();
        }
    };
    const read = ()=>{
        byMessage ||= due;
        first();
    };
    return ()=>{
        const at = now();
        // While one waits so already, the next go on by their wakes.
        if (!due && !byMessage
            && at - timedAt >= (at - overAt >= TIMED_MS ? RARE_MS : TIMED_MS))
        {
            timedAt = at;
            due = true;
            later(first);
            inRow(read);
            return;
        }
        byMessage = false;
        const wakes = woken();
        // No waitAsync here: a turn by a timer, as such a wait's.
        wakes === null ? void later(go) : void wakes.then(go);
    };
}

/**
 * How late this thread's event loop came to its waits, kept where the platform loses wakes and
 * null elsewhere (`loopLateness`): the longest of each, and when it was, on the thread's clock.
 */
export function createLateness(now = ()=>performance.now()){
    /** The waits asleep on the event loop. @type {import('./bell.js').Sleeper[]} */
    const asleep = [];
    const said = { turnMs: 0, turnAt: 0, timerMs: 0, timerAt: 0, asleepMs: 0, asleepAt: 0,
        lost: 0 };
    let began = 0;
    let looked = 0;
    return {
        asleep,
        said,
        turnBegan(){
            // The first of those under way: they end in their order.
            began = began === 0 ? now() : began;
        },
        turnOver(){
            const took = began === 0 ? 0 : now() - began;
            began = 0;
            if (took > said.turnMs)
            {
                said.turnMs = took;
                said.turnAt = now();
            }
        },
        /** The timer's turn, asked for `asked` ms ahead; 0, it begins. @param {number} asked */
        looked(asked){
            const at = now();
            const over = asked === 0 ? 0 : at - looked - asked;
            looked = at;
            if (over > said.timerMs)
            {
                said.timerMs = over;
                said.timerAt = at;
            }
            for (let i = 0; i < asleep.length; i++)
            {
                const { words, index, seen, movedAt } = asleep[i];
                if (movedAt === 0 && Atomics.load(words, index) !== seen)
                {
                    asleep[i].movedAt = at;
                }
            }
        },
        /** `sleeper` awake, its word seen moved at `movedAt`. @param {number} movedAt */
        woke(movedAt){
            const at = now();
            said.lost++;
            if (at - movedAt > said.asleepMs)
            {
                said.asleepMs = at - movedAt;
                said.asleepAt = at;
            }
        },
    };
}

/** The longest a deadline is late where a flood of messages lets no timer come. */
const BEAT_MS = 500;
/**
 * The deadlines of a WebKit worker's waits on the event loop, kept here and not by the engine:
 * `Atomics.waitAsync` given a time makes a timer of its own that a wake does not end, held with
 * its wait till it fires, some 100 a second in a game and for good where the thread comes to no
 * timer; and as one fires another thread's wake is lost now and then, 10 ms until the loop turns.
 * One timer for them all, set for the earliest: what sleeps on a word whose time came is woken by
 * a notify, and looks at the clock itself. One woken before its time leaves it to be met, which
 * wakes whoever sleeps there then once for nothing. A timer comes late while messages come on and
 * on: whatever runs meanwhile looks as well (`look`), and one wait of the engine's, `BEAT_MS` long
 * and never woken, while any deadline is left.
 *
 * @param {{ later: (then: () => void, ms: number) => unknown, now: () => number,
 *     beat: (ms: number) => Promise<unknown> | null }} host
 */
export function createDeadlines({ later, now, beat }){
    /** @typedef {{ words: Int32Array, index: number, at: number }} Due */
    /** @type {Due[]} */
    const pending = [];
    /** @type {Due[]} */
    const spare = [];
    const none = new Int32Array(0);
    /** The earliest of them, and what the last timer set was set for. */
    let earliest = Infinity;
    let setFor = Infinity;
    let beats = false;
    const fired = ()=>{
        setFor = Infinity;
        look();
        arm();
    };
    const arm = ()=>{
        if (earliest < setFor)
        {
            setFor = earliest;
            later(fired, Math.max(0, Math.ceil(earliest - now())));
        }
        if (earliest !== Infinity && !beats)
        {
            beats = true;
            void beat(BEAT_MS)?.then(beaten);
        }
    };
    const beaten = ()=>{
        beats = false;
        look();
        arm();
    };
    /** Wakes what sleeps on each word whose time came. */
    const look = ()=>{
        const at = earliest === Infinity ? 0 : now();
        if (earliest > at)
        {
            return;
        }
        earliest = Infinity;
        for (let k = pending.length - 1; k >= 0; k--)
        {
            const one = pending[k];
            if (one.at > at)
            {
                earliest = Math.min(earliest, one.at);
                continue;
            }
            const last = /** @type {Due} */ (pending.pop());
            if (last !== one)
            {
                pending[k] = last;
            }
            Atomics.notify(one.words, one.index);
            one.words = none;
            spare.push(one);
        }
    };
    return {
        look,
        /** The words there are deadlines for, for a test. */
        size: ()=>pending.length,
        /**
         * What sleeps on `words[index]` is woken at `at`, or before.
         *
         * @param {Int32Array} words @param {number} index @param {number} at
         */
        add(words, index, at){
            let k = pending.length - 1;
            while (k >= 0 && (pending[k].words !== words || pending[k].index !== index))
            {
                k--;
            }
            if (k < 0)
            {
                const one = spare.pop() ?? { words, index, at };
                one.words = words;
                one.index = index;
                one.at = at;
                pending.push(one);
            }
            else if (at < pending[k].at)
            {
                pending[k].at = at;
            }
            earliest = Math.min(earliest, at);
            arm();
        },
    };
}
