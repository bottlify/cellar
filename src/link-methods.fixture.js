/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of methods of a fixed schema (`link-methods.itest.js`): methods and a
 * program of calls made from a seed, and the handlers that answer them. The same
 * program runs over a link whose caller declares the methods (their records of
 * bytes, asks in place where a slot holds them) and over one that does not (value
 * calls): every answer, failure and the order each side ran its handlers in must
 * be the same.
 */

import { random } from './link-gate.fixture.js';

const TYPES = /** @type {const} */ (['i32', 'u32', 'f64']);

/**
 * Values of each type, its edges among them: as a value call carries them, so as a
 * method must.
 *
 * @param {() => number} next @param {string} type
 */
const valueOf = (next, type)=>{
    const pick = next();
    if (type === 'i32')
    {
        return pick < 0.2 ? [0, 1, -1, 2 ** 31 - 1, -(2 ** 31)][Math.floor(next() * 5)]
            : Math.floor(next() * 2 ** 32) - 2 ** 31;
    }
    if (type === 'u32')
    {
        return pick < 0.2 ? [0, 1, 2 ** 32 - 1, 2 ** 31][Math.floor(next() * 4)]
            : Math.floor(next() * 2 ** 32);
    }
    return pick < 0.3 ? [0, -0, NaN, Infinity, -Infinity, Number.MIN_VALUE, 2 ** 53 + 2,
        -1.5][Math.floor(next() * 8)] : (next() - 0.5) * 10 ** Math.floor(next() * 12);
};

/**
 * The methods of a seed, `m0` to `m5` of target `t`: each up to four arguments of the
 * three types and an answer of one of them or none - some longer than a slot of
 * `slotBytes` holds, which go as records.
 *
 * @param {number} seed
 */
export const methodsOf = seed=>{
    const next = random(seed ^ 0x5eed);
    /** @type {Record<string, { args: ('i32' | 'u32' | 'f64')[], answer: 'i32' | 'u32' | 'f64' | 'void' }>} */
    const t = {};
    for (let m = 0; m < 6; m++)
    {
        const args = Array.from({ length: Math.floor(next() * 5) },
            ()=>TYPES[Math.floor(next() * 3)]);
        const answers = [...TYPES, 'void'];
        t[`m${m}`] = { args, answer: /** @type {any} */ (answers[Math.floor(next() * 4)]) };
    }
    return { t };
};

/**
 * One call of a program: told, called for a promise, or asked blocking; its method and
 * arguments. Or a burst of calls told of one method (`each`), a list of arguments each.
 *
 * @typedef {{ how: 'tell' | 'call' | 'ask', method: string, args: number[] }
 *     | { how: 'each', method: string, args: number[][] }} Step
 */

/**
 * The program of a seed: `count` steps over its methods.
 *
 * @param {number} seed @param {number} count
 * @returns {Step[]}
 */
export const programOf = (seed, count)=>{
    const methods = methodsOf(seed).t;
    const next = random(seed);
    return Array.from({ length: count }, ()=>{
        const method = `m${Math.floor(next() * 6)}`;
        const pick = next();
        /** One call's arguments. */
        const args = ()=>methods[method].args.map(type=>valueOf(next, type));
        if (pick < 0.1)
        {
            return { how: 'each', method, args: Array.from({ length: 1 + Math.floor(next() * 4) },
                args) };
        }
        return { how: pick < 0.25 ? 'tell' : pick < 0.5 ? 'call' : 'ask', method, args: args() };
    });
};

/** A number's bits mixed: what a handler's answer and its way of answering are made from. @param {number[]} args */
const mix = args=>args.reduce((h, v)=>Math.imul(h ^ (Object.is(v, -0) ? 7 : v | 0), 0x9e3779b1)
    ^ (Number.isNaN(v) ? 3 : 0), args.length + 1) >>> 0;

/**
 * The handlers of the serving side over `methods`: each logs its call, then answers a
 * value of its answer's type made from the arguments, or throws a failure with what it
 * says of itself, or - one in four - answers once it asked the calling side back.
 *
 * @param {ReturnType<typeof methodsOf>} methods @param {any[]} log
 * @param {string[]} failed  the failures of calls told, which the log answers sorted
 * @param {() => import('./link.js').Link} link
 */
export const handlersOf = (methods, log, failed, link)=>{
    /** @type {Record<string, (...args: number[]) => any>} */
    const t = {};
    for (const [name, { answer }] of Object.entries(methods.t))
    {
        t[name] = (...args)=>{
            log.push([name, ...args]);
            const h = mix(args);
            /** The answer of the call, or its failure, thrown. */
            const settle = ()=>{
                if (h % 7 === 3)
                {
                    const failure = new RangeError(`${name} refused ${h}`);
                    Object.assign(failure, { code: h % 100, list: [name] });
                    throw failure;
                }
                return answer === 'void' ? undefined : answer === 'i32' ? h | 0
                    : answer === 'u32' ? h : args.reduce((sum, v)=>sum + v, h / 7);
            };
            if (h % 4 === 1)
            {
                return link().call('back', 'note', [name, h]).then(settle);
            }
            return settle();
        };
    }
    return { t, log: { get: ()=>({ log, failed: [...failed].sort() }) } };
};

/**
 * What a call ended with, as the gate compares it: its value, or its failure's kind,
 * message and what it says of itself.
 *
 * @param {Promise<any> | (() => any)} made
 */
export const outcomeOf = async made=>{
    try
    {
        return { value: await (typeof made === 'function' ? made() : made) };
    }
    catch (e){
        const { name, message, ...own } = /** @type {any} */ (e);
        return { error: name, message, own: { ...own } };
    }
};
