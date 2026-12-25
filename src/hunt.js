/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A build that hunts one hang, never a release: a call of a link whose answer never comes. The
 * keeper's thread leaves in the shared memory what it does and since when, so the thread that waits
 * may say it even where the keeper's says nothing any more; each says its part on the console, on
 * lines that begin with HUNT.
 */

/** What the keeper's thread does, by its number; 0 between its turns. */
const DOES = ['its event loop', 'answers a call of a link', 'answers wants of pages',
    'disk read', 'disk write', 'disk flush', 'disk truncate', 'waits for room', 'sleeps',
    'sweeps', 'waits for room in the stash of a link, to send a record'];
export const [LOOP, SERVES, WANTS, DISK_READ, DISK_WRITE, DISK_FLUSH, DISK_TRUNCATE, ROOM, SLEEPS,
    SWEEPS, STASH] = DOES.map((_, n)=>n);
/** The words: what it does, since when, its lines said, the wants answered, in one loop, the last
 *  call of a link taken and done, since when a pack opens (0 none), its depth, the calls taken. */
const [W_DOES, W_SINCE, , W_WANTS, W_SPIN, W_TAKEN, W_DONE, W_OPENS, W_DEPTH, W_CALLS,
    W_PUMPS, W_PUMPED, W_SLEPT, W_OWED, W_UNSENT, W_OWES, W_TURN] = Array.from({ length: 17 }, (_, n)=>n);
export const HUNT_WORDS = 24;
const SAY_MS = 5000;

/** @type {Int32Array | null} */
let words = null;
let isKeeper = false;
/** One that answers null is over. @type {(() => string | null)[]} */
const parts = [];
const partsNow = ()=>{
    const said = [];
    for (let n = parts.length - 1; n >= 0; n--)
    {
        try
        {
            const one = parts[n]();
            one === null ? parts.splice(n, 1) : said.push(one);
        }
        catch (e){
            said.push(String(e));
        }
    }
    return said.reverse().join(' | ');
};
const clock = ()=>Date.now() | 0;
/** @param {number} since */
const msSince = since=>clock() - since | 0;
const me = ()=>/** @type {any} */ (globalThis).name || (typeof document === 'undefined' ? 'worker'
    : 'page');
/** @param {string} what */
export const say = what=>console.warn(`HUNT ${new Date().toISOString().slice(11, 23)} [${me()}${
    isKeeper ? ', keeper' : ''}] ${what}`);

/** @param {Int32Array} head @param {number} at */
export const huntIn = (head, at)=>{
    words ??= head.subarray(at, at + HUNT_WORDS);
};
/** What is said beside the keeper's words: read of the shared memory, by whichever thread speaks. @param {() => string | null} part */
export const huntPart = part=>{
    // The first opening's: every one of a thread reads the same words.
    parts.length === 0 && parts.push(part);
};
/** The keeper opens on this thread. */
export const huntKeeper = ()=>{
    if (isKeeper)
    {
        return;
    }
    isKeeper = true;
    // No timer here: one that turns this thread's loop would heal the wake that is hunted.
    say('the hunt is on: the keeper is here');
};
/** What the keeper's thread does now, by the shared words. */
export const keeperNow = ()=>{
    if (words === null)
    {
        return 'no account of this memory here';
    }
    const at = (/** @type {number} */ n)=>Atomics.load(/** @type {Int32Array} */ (words), n);
    const opens = at(W_OPENS);
    return `keeper: ${DOES[at(W_DOES)]} for ${msSince(at(W_SINCE))} ms${at(W_DEPTH) === 0 ? ''
        : `, NOT BACK IN ITS EVENT LOOP for ${msSince(at(W_TURN))} ms (depth ${at(W_DEPTH)})`}, calls`
        + ` taken ${at(W_CALLS)}, the last n ${at(W_TAKEN)}, done n ${at(W_DONE)}; wants answered`
        + ` ${at(W_WANTS)}, ${at(W_SPIN)} in one loop; ${opens === 0 ? 'no pack opens'
            : `a pack opens for ${msSince(opens)} ms`}; its links pumped ${at(W_PUMPS)} times, last ${
            msSince(at(W_PUMPED))} ms ago; sleeps on its loop begun ${at(W_SLEPT)}; ${at(W_OWED) === 0 ? 'no answer kept back'
            : `AN ANSWER IS READY AND NOT PUBLISHED for ${msSince(at(W_OWED))} ms (answersOwed), on the`
                + ` link at ${at(W_OWES)}: ${at(W_UNSENT)} records before it unsent`}`;
};
/**
 * The keeper's thread begins `what`: what it did, for `ends`. Nothing on another.
 *
 * @param {number} what
 */
export const begins = what=>{
    if (!isKeeper || words === null)
    {
        return -1;
    }
    const was = Atomics.exchange(words, W_DOES, what);
    Atomics.store(words, W_SINCE, clock());
    if (Atomics.add(words, W_DEPTH, 1) === 0)
    {
        Atomics.store(words, W_TURN, clock());
    }
    return was;
};
/** @param {number} was */
export const ends = was=>{
    if (was < 0 || words === null)
    {
        return;
    }
    const took = msSince(Atomics.load(words, W_SINCE));
    const what = Atomics.load(words, W_DOES);
    Atomics.store(words, W_DOES, was);
    Atomics.store(words, W_SINCE, clock());
    Atomics.sub(words, W_DEPTH, 1);
    took >= 1000 && say(`${DOES[what]} took ${took} ms`);
};
/** @param {number} n */
export const callTaken = n=>{
    if (isKeeper && words !== null)
    {
        Atomics.store(words, W_TAKEN, n);
        Atomics.add(words, W_CALLS, 1);
    }
};
/** @param {number} n */
export const callDone = n=>{
    isKeeper && words !== null && Atomics.store(words, W_DONE, n);
};
/** A link of the keeper's thread was pumped. */
export const pumped = ()=>{
    if (isKeeper && words !== null)
    {
        Atomics.add(words, W_PUMPS, 1);
        Atomics.store(words, W_PUMPED, clock());
    }
};
/** A wait on the keeper's event loop began. */
export const loopSleeps = ()=>{
    isKeeper && words !== null && Atomics.add(words, W_SLEPT, 1);
};
/**
 * An answer of the keeper's thread waits for `unsent` records of its link's side to go; 0, none.
 *
 * @param {number} link @param {number} unsent
 */
export const owes = (link, unsent)=>{
    if (!isKeeper || words === null || (unsent === 0 && Atomics.load(words, W_OWES) !== link))
    {
        return;
    }
    Atomics.store(words, W_UNSENT, unsent);
    if (unsent === 0)
    {
        Atomics.store(words, W_OWED, 0);
    }
    else if (Atomics.load(words, W_OWED) === 0 || Atomics.load(words, W_OWES) !== link)
    {
        Atomics.store(words, W_OWES, link);
        Atomics.store(words, W_OWED, clock() || 1);
    }
};
/** @param {boolean} now */
export const packOpens = now=>{
    isKeeper && words !== null && Atomics.store(words, W_OPENS, now ? clock() || 1 : 0);
};
let loopBegan = 0;
let loopSaid = 0;
/** One answer of the wants, the `spin`th of a loop that has not slept; said where that lasts. @param {number} spin */
export const wanted = spin=>{
    if (words === null)
    {
        return;
    }
    Atomics.add(words, W_WANTS, 1);
    Atomics.store(words, W_SPIN, spin);
    if (spin <= 1)
    {
        loopBegan = clock();
        loopSaid = 0;
    }
    else if (msSince(loopBegan) > SAY_MS * (loopSaid + 1))
    {
        loopSaid++;
        say(`THE LOOP OF WANTS DOES NOT END: ${spin} answers in a row in ${msSince(loopBegan)} ms |`
            + ` ${partsNow()}`);
    }
};

/** How often each place that slept long was said: not more than thrice. @type {Map<string, number>} */
const slept = new Map();
/**
 * `Atomics.wait`, a sleep past 5 s said with where it was made.
 *
 * @param {Int32Array} view @param {number} index @param {number} value @param {number} [ms]
 */
export const huntedWait = (view, index, value, ms = Infinity)=>{
    // A slice of a longer wait: what that waits for is said, not that it sleeps.
    const was = ms > SAY_MS || words === null || Atomics.load(words, W_DEPTH) === 0 ? begins(SLEEPS) : -1;
    try
    {
        if (!(ms > SAY_MS))
        {
            return Atomics.wait(view, index, value, ms);
        }
        const first = Atomics.wait(view, index, value, SAY_MS);
        if (first !== 'timed-out')
        {
            return first;
        }
        const where = String(new Error('asleep').stack).split('\n').slice(1, 12).join(' < ');
        const times = slept.get(where) ?? 0;
        slept.set(where, times + 1);
        times < 3 && say(`asleep past 5 s: word ${index} stays ${value} | ${keeperNow()} | ${where}`);
        const moved = Atomics.load(view, index) !== value;
        moved && say(`A WAKE WAS LOST HERE: word ${index} had moved from ${value} and nobody woke this thread`);
        return Atomics.wait(view, index, value, ms - SAY_MS);
    }
    finally
    {
        ends(was);
    }
};

/**
 * A call of a link waited for: said at 5 s; at 10 s the other side is rung as ever, which wakes
 * only where somebody is counted asleep; at 15 s whoever sleeps there is woken past the count.
 *
 * @param {() => string} said @param {() => void} ring @param {() => number} wake
 */
export const huntCall = (said, ring, wake)=>{
    const began = performance.now();
    const atFirst = said();
    let stage = 0;
    let did = '';
    let at = 0;
    let next = began + SAY_MS;
    return {
        /** The longest the next sleep may be. */
        slice: ()=>Math.max(1, next - performance.now()),
        look(){
            const now = performance.now();
            if (now < next)
            {
                return;
            }
            stage++;
            say(`NO ANSWER in ${Math.round(now - began)} ms: ${said()} | as it began: ${atFirst} | ${
                keeperNow()} | ${partsNow()}`);
            if (stage === 2)
            {
                ring();
                did = 'a second ring';
                at = performance.now();
                say(`${did}, as every ring is`);
            }
            else if (stage === 3)
            {
                const woken = wake();
                did = 'the wake past the count';
                at = performance.now();
                say(`${did}: ${woken} woken`);
            }
            next = now + (stage < 4 ? SAY_MS : 30_000);
        },
        came(){
            stage > 0 && say(`THE ANSWER CAME after ${Math.round(performance.now() - began)} ms, ${
                did === '' ? 'with nothing done for it' : `${Math.round(performance.now() - at)} ms`
                    + ` after ${did}`}: ${said()} | ${keeperNow()}`);
        },
    };
};
