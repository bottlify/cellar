/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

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
/** Records of answers that settled, used again by later ones. @type {Listened[]} */
const spare = [];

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
 * A short, one-shot wait alongside longer lived host answers. Drop this
 * wait's subscriptions on any outcome. The caller owns the short wait and
 * cancels it when an answer wins.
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
    // Its listener taken off as it settles, not by a `finally`: that is two promises more a wait.
    return new Promise((resolve, reject)=>{
        /** @type {Listener} */
        const listener = { wake: ()=>{
            stopListening(wakes, listener);
            resolve('woke');
        }, fail: error=>{
            stopListening(wakes, listener);
            reject(error);
        } };
        look.then(value=>{
            stopListening(wakes, listener);
            resolve(value);
        }, listener.fail);
        listen(wakes, listener);
    });
}
