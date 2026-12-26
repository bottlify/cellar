/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createSpares } from './spares.js';

/**
 * A fetch or host call can outlive thousands of short idle waits. Give each
 * outstanding answer just one reaction and keep only its current listeners.
 * A pending answer with no owner must itself be collectible.
 *
 * @typedef {{ wake: () => void, fail: (error: unknown) => void }} Listener
 * @typedef {{ answer: Promise<unknown> | null, count: number, listeners: (Listener | null)[],
 *     settled: () => void, failed: (error: unknown) => void }} Listened  `count` of
 *     `listeners` listen: a list kept long, as one cut short is made again to grow
 * @type {WeakMap<Promise<unknown>, Listened>}
 */
const listening = new WeakMap();
/** Records of answers that settled, used again by later ones. */
const spare = /** @type {typeof createSpares<Listened>} */ (createSpares)();

/**
 * The listeners of `one` told, its answer settled: `failed`, with `error`.
 *
 * @param {Listened} one @param {boolean} failed @param {unknown} error
 */
const tell = (one, failed, error)=>{
    listening.delete(/** @type {Promise<unknown>} */ (one.answer));
    one.answer = null;
    // The answer is listened to no more: nothing adds to the list or takes off it now.
    for (let i = 0; i < one.count; i++)
    {
        const listener = /** @type {Listener} */ (one.listeners[i]);
        one.listeners[i] = null;
        failed ? listener.fail(error) : listener.wake();
    }
    one.count = 0;
    spare.push(one);
};

/** @returns {Listened} */
const newListened = ()=>{
    /** @type {Listened} */
    const one = { answer: null, count: 0, listeners: [null],
        settled: ()=>tell(one, false, undefined), failed: error=>tell(one, true, error) };
    return one;
};

/** @param {Promise<unknown>} answer */
function listenedOf(answer){
    let one = listening.get(answer);
    if (one === undefined)
    {
        one = spare.pop() ?? newListened();
        one.answer = answer;
        listening.set(answer, one);
        answer.then(one.settled, one.failed);
    }
    return one;
}

/**
 * `listener` told of the first of `answers` that settles, until `stopListening`.
 *
 * @param {readonly Promise<unknown>[]} answers @param {Listener} listener
 */
export function listen(answers, listener){
    for (let i = 0; i < answers.length; i++)
    {
        const one = listenedOf(answers[i]);
        one.listeners[one.count++] = listener;
    }
}
/** @param {readonly Promise<unknown>[]} answers @param {Listener} listener */
export function stopListening(answers, listener){
    for (let i = 0; i < answers.length; i++)
    {
        const one = listening.get(answers[i]);
        const at = one === undefined ? -1 : one.listeners.indexOf(listener);
        if (one !== undefined && at >= 0)
        {
            one.listeners[at] = one.listeners[--one.count];
            one.listeners[one.count] = null;
        }
    }
}
/** Has a rejection of one of `answers` be somebody's. @param {readonly Promise<unknown>[]} answers */
export function observe(answers){
    for (let i = 0; i < answers.length; i++)
    {
        listenedOf(answers[i]);
    }
}

/**
 * One wait of `waitForWake`, a listener of its answers: what it was asked, and what it is
 * answered by, null once it is. Made with the functions it hands out, and used again by a later
 * wait once its short wait has settled too, which may be after an answer won.
 *
 * @typedef {Listener & { wakes: readonly Promise<unknown>[],
 *     resolve: ((value: any) => void) | null, reject: ((error: unknown) => void) | null,
 *     looked: (value: any) => void, lookFailed: (error: unknown) => void }} Waiter
 */

/** The records of waits that are over. */
const spareWaiters = /** @type {typeof createSpares<Waiter>} */ (createSpares)();
/** @type {readonly Promise<unknown>[]} */
const NONE = [];

/**
 * `waiter`'s answer told, once: with `value`, or `failed` with it. Its listener is taken off
 * here and not by a `finally`, which is two promises more a wait.
 *
 * @param {Waiter} waiter @param {boolean} failed @param {any} value
 */
const answer = (waiter, failed, value)=>{
    const { resolve, reject, wakes } = waiter;
    if (resolve === null)
    {
        return;
    }
    waiter.resolve = waiter.reject = null;
    waiter.wakes = NONE;
    stopListening(wakes, waiter);
    failed ? /** @type {(error: unknown) => void} */ (reject)(value) : resolve(value);
};

/** @returns {Waiter} */
const newWaiter = ()=>{
    /** @type {Waiter} */
    const waiter = { wakes: NONE, resolve: null, reject: null,
        wake: ()=>answer(waiter, false, 'woke'), fail: error=>answer(waiter, true, error),
        looked: value=>{
            answer(waiter, false, value);
            spareWaiters.push(waiter);
        },
        lookFailed: error=>{
            answer(waiter, true, error);
            spareWaiters.push(waiter);
        } };
    return waiter;
};

/** The wait whose promise is being made: one function takes its two ends, for them all. */
let taking = /** @type {Waiter} */ (/** @type {unknown} */ (null));
/** @param {(value: any) => void} resolve @param {(error: unknown) => void} reject */
const take = (resolve, reject)=>{
    taking.resolve = resolve;
    taking.reject = reject;
};

/**
 * A short, one-shot wait alongside longer lived host answers. Drop this
 * wait's subscriptions on any outcome. The caller owns the short wait and
 * cancels it when an answer wins. `wakes` stays as given until the wait is over.
 *
 * @template T
 * @param {Promise<T>} look
 * @param {readonly Promise<unknown>[]} wakes
 * @returns {Promise<T | 'woke'>}
 */
export function waitForWake(look, wakes){
    if (wakes.length === 0)
    {
        return look;
    }
    const waiter = spareWaiters.pop() ?? newWaiter();
    taking = waiter;
    const answered = new Promise(take);
    waiter.wakes = wakes;
    look.then(waiter.looked, waiter.lookFailed);
    listen(wakes, waiter);
    return answered;
}
