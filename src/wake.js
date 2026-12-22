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
 * @type {WeakMap<Promise<unknown>, Set<Listener>>}
 */
const listening = new WeakMap();

/** @param {Promise<unknown>} answer */
function listenersOf(answer){
    const waiting = listening.get(answer);
    if (waiting)
    {
        return waiting;
    }
    /** @type {Set<Listener>} */
    const listeners = new Set();
    listening.set(answer, listeners);
    answer.then(()=>{
        listening.delete(answer);
        for (const listener of listeners)
        {
            listener.wake();
        }
    }, error=>{
        listening.delete(answer);
        for (const listener of listeners)
        {
            listener.fail(error);
        }
    });
    return listeners;
}

/**
 * `listener` told of the first of `answers` that settles, until `stopListening`.
 *
 * @param {readonly Promise<unknown>[]} answers @param {Listener} listener
 */
export function listen(answers, listener){
    for (let i = 0; i < answers.length; i++)
    {
        listenersOf(answers[i]).add(listener);
    }
}
/** @param {readonly Promise<unknown>[]} answers @param {Listener} listener */
export function stopListening(answers, listener){
    for (let i = 0; i < answers.length; i++)
    {
        listening.get(answers[i])?.delete(listener);
    }
}
/** Has a rejection of one of `answers` be somebody's. @param {readonly Promise<unknown>[]} answers */
export function observe(answers){
    for (let i = 0; i < answers.length; i++)
    {
        listenersOf(answers[i]);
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
    /** @type {Set<Listener>[]} */
    const lists = [];
    /** @type {Listener} */
    let listener;
    /** @type {Promise<T | 'woke'>} */
    const waiting = new Promise((resolve, reject)=>{
        listener = { wake: ()=>resolve('woke'), fail: reject };
        look.then(resolve, reject);
        for (const answer of wakes)
        {
            const list = listenersOf(answer);
            list.add(listener);
            lists.push(list);
        }
    });
    return waiting.finally(()=>{
        for (const list of lists)
        {
            list.delete(listener);
        }
    });
}
