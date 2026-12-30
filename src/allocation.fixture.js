/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many bytes a wait or a call allocates, for a test that holds a hot path
 * to its garbage: V8's sampling heap profiler, the objects collected
 * meanwhile included, over many calls each awaited before the next, less what
 * the same loop makes around `empty`, the least of `ROUNDS` samples. The profiler
 * samples every allocation (an interval of one byte), so its count is the bytes
 * made, not an estimate: at the 64 bytes it sampled at before, an awaited body
 * that makes nothing read up to 4.2 bytes a call beside four CPU hogs, the
 * size of the bound of a path that makes nothing; at one, 0.01 or less, and a
 * value call 544.0 run after run. `NOISE_BYTES` is the room a bound keeps for
 * what is left. Node counts a promise dearer than a browser does (its async
 * hooks): a bound is for node.
 *
 * What node's async hooks allocate is left out (every subtree under a frame of
 * `async_hooks`): its map of the promises it tracks grows by a rehash of half a
 * megabyte to a megabyte now and then, which falls at random into the body's
 * sample or the empty loop's and made a body that allocates nothing read 80 to
 * 115 bytes a call. It is node's bookkeeping a promise, which a browser has
 * none of; each promise itself is still counted where it is made.
 *
 * A body that answers no promise is called in a plain loop, not awaited: an
 * await of what is not a promise makes about 300 bytes of its own a call,
 * which the empty loop's sample took back out only within the sampler's
 * noise - a few bytes a call either way, as large as the bound of a path
 * that makes nothing. Called plainly, such a body is measured by its own
 * bytes alone: one that makes nothing gives the sampler nothing to sample.
 */

import { Session } from 'node:inspector/promises';

/** Bytes between two samples: one, every allocation sampled at its size. */
const INTERVAL = 1;

/**
 * The bytes a call a measurement may read over what the body makes: measured
 * at 0.05 at most for bodies that make nothing (awaited or not, beside four CPU
 * hogs), the rest a call's share of a map or a list grown now and then.
 */
export const NOISE_BYTES = 1;

/**
 * The samples of a body, the least kept. The engine's own work - a function
 * compiled again, its code and its feedback - is counted where it happens, to
 * whatever function runs then: beside six CPU hogs a round of an ask that makes
 * nothing read 6 to 31 KB of it (sleepFor, waitFor, leave, ask in turn), most
 * often in its second round, and once in all three of three (1.44 bytes an ask
 * of 4000). A path's own bytes are in every round; the engine's are in some.
 */
const ROUNDS = 6;

/** A promise settled once: what the empty body answers. */
const SETTLED = Promise.resolve();

/** Whether a profile's node is node's async hooks, left out (the header). @param {any} node */
const hooks = node=>String(node.callFrame.url).endsWith('async_hooks');

/** @param {any} node @returns {number} the sampled bytes of a profile's tree */
const total = node=>(hooks(node) ? 0 : node.selfSize
    + node.children.reduce((/** @type {number} */ sum, /** @type {any} */ child)=>sum + total(child), 0));

/**
 * Where a profile's bytes were allocated, the most first: function, file
 * and line, the bytes a call.
 *
 * @param {any} head @param {number} calls @returns {string[]}
 */
const sitesOf = (head, calls)=>{
    /** @type {Map<string, number>} */
    const bytes = new Map();
    /** @param {any} node */
    const walk = node=>{
        if (hooks(node))
        {
            return;
        }
        if (node.selfSize > 0)
        {
            const frame = node.callFrame;
            const where = `${frame.functionName || '(anonymous)'} `
                + `${String(frame.url).split('/').pop()}:${frame.lineNumber + 1}`;
            bytes.set(where, (bytes.get(where) ?? 0) + node.selfSize);
        }
        node.children.forEach(walk);
    };
    walk(head);
    return [...bytes].sort((a, b)=>b[1] - a[1])
        .map(([where, sum])=>`${where} ${(sum / calls).toFixed(1)} B`);
};

/** Where the last measurement's least round allocated (`allocatedWhere`). */
let lastSites = ['not measured'];

/**
 * Where the bytes of the last `bytesPerCall` were allocated, its least round:
 * for a test's message, so that a measurement over its bound says where. The `most` that
 * made the most, 4 unless said.
 *
 * @param {number} [most]
 */
export const allocatedWhere = (most = 4)=>lastSites.slice(0, most).join('; ');

/**
 * Where a plain loop puts each answer: a body's answer kept nowhere is one an
 * optimising compiler may leave unmade, and a path would read as making less
 * than it does wherever its answer is used.
 *
 * @type {unknown[]}
 */
const sink = [undefined];

/** Whether `value` is a promise, or anything an await would wait for. @param {unknown} value */
const awaitable = value=>typeof (/** @type {any} */ (value)?.then) === 'function';

/**
 * @param {Session} session @param {() => unknown} body @param {number} calls
 * @param {boolean} awaits  whether `body` answers a promise, awaited each call
 * @returns {Promise<{ bytes: number, head: any }>}
 */
async function sampled(session, body, calls, awaits){
    await session.post('HeapProfiler.startSampling', { samplingInterval: INTERVAL,
        includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
    if (awaits)
    {
        for (let i = 0; i < calls; i++)
        {
            await body();
        }
    }
    else
    {
        for (let i = 0; i < calls; i++)
        {
            sink[0] = body();
        }
        sink[0] = undefined;
    }
    const { profile } = await session.post('HeapProfiler.stopSampling');
    return { bytes: total(profile.head), head: profile.head };
}

/**
 * The bytes `body` allocates a call, measured over `calls` calls after as
 * many to warm it.
 *
 * @param {() => unknown} body  awaited when it answers a promise
 * @param {{ calls?: number, empty?: () => unknown }} [options]  `empty`: the same
 *     loop without what is measured: by default an awaited settled promise where `body` answers
 *     one, else a call that makes nothing. Less the promise, a plain body of 104 bytes read 0
 * @returns {Promise<number>}
 */
export async function bytesPerCall(body, { calls = 2000, empty: given } = {}){
    const session = new Session();
    session.connect();
    try
    {
        await session.post('HeapProfiler.enable');
        // A body answers a promise each call or none: what the first answers says
        // which loop measures it.
        const first = body();
        const bodyAwaits = awaitable(first);
        await first;
        const empty = given ?? (bodyAwaits ? ()=>SETTLED : ()=>undefined);
        const firstEmpty = empty();
        const emptyAwaits = awaitable(firstEmpty);
        await firstEmpty;
        for (let i = 0; i < calls; i++)
        {
            const made = body();
            if (awaitable(made) !== bodyAwaits)
            {
                throw new Error('bytesPerCall: a body that answers a promise only at times');
            }
            await made;
            await empty();
        }
        let around = Infinity;
        let made = Infinity;
        for (let round = 0; round < ROUNDS; round++)
        {
            around = Math.min(around, (await sampled(session, empty, calls, emptyAwaits))
                .bytes);
            const sample = await sampled(session, body, calls, bodyAwaits);
            if (sample.bytes < made)
            {
                made = sample.bytes;
                lastSites = sitesOf(sample.head, calls);
            }
        }
        return Math.max(0, made - around) / calls;
    }
    finally
    {
        session.disconnect();
    }
}
