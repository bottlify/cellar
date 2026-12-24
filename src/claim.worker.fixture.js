/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread of the claims' gate (`claim.itest.js`): joins the identities, reads
 * the cache through a remote keeper over its channel with a reader of its
 * identity, and runs each `{ op }` it is sent, posting what it saw.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openClient } from './channel.js';
import { openIdentities } from './identity.js';
import { createReader } from './reader.js';
import { openKeeperClient } from './remote.js';

const { channel, shared, table, count, control } = workerData;
const port = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
const identity = openIdentities({ memory: table, at: 0, count }).join();
const reader = createReader({ shared, identity,
    keeper: openKeeperClient(openClient(channel)).keeper });
const words = new Int32Array(control);

/** The body of name number `n`, `length` bytes. @param {number} n @param {number} length */
const bodyOf = (n, length)=>Uint8Array.from({ length }, (_, i)=>(i * 7 + n * 13) & 255);
/** Whether `body` is name number `n`'s. @param {Uint8Array} body @param {number} n */
const isBodyOf = (body, n)=>body.length > 0 && body.every((byte, i)=>byte === ((i * 7 + n * 13)
    & 255));
/** Sleeps `ms` with the thread blocked, as a translator forming a region does. @param {number} ms */
const busy = ms=>{
    Atomics.wait(words, 2, 0, ms);
};
/** Blocks until terminated. */
const hang = ()=>{
    for (;;)
    {
        Atomics.wait(words, 3, 0);
    }
};

/**
 * A seeded generator: the same seed, the same steps.
 *
 * @param {number} seed
 */
const random = seed=>{
    let state = seed >>> 0 || 1;
    return ()=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) / 2 ** 32;
    };
};

/** @type {Record<string, (message: any) => any>} */
const ops = {
    claim: ({ name, timeoutMs = 0, barrier = false })=>{
        if (barrier)
        {
            Atomics.add(words, 1, 1);
            Atomics.notify(words, 1);
            Atomics.wait(words, 0, 0);
        }
        const started = performance.now();
        const got = reader.claim(name, timeoutMs);
        const ended = performance.now();
        // `at`: when it answered on a clock every thread of the process shares (to
        // a millisecond: each thread's origin is read from the wall clock), so a
        // test orders it against what another thread did.
        return { got, ms: ended - started, at: performance.timeOrigin + ended };
    },
    put: ({ name, n, length })=>({ put: reader.put(name, bodyOf(n, length)) }),
    abandon: ({ name })=>{
        reader.abandon(name);
        return {};
    },
    read: ({ name, n })=>({ right: reader.with(name, body=>isBodyOf(body, n)) ?? null }),
    hang: ()=>{
        port.postMessage({ said: { hanging: true } });
        hang();
    },
    /**
     * Steps over names every worker writes at once: bodies put, claimed, reserved and given up,
     * held, dropped. A mortal thread ends the run hanging, with a claim, a reservation and a
     * kept body.
     */
    churn: ({ seed, names, steps, mortal })=>{
        const next = random(seed);
        const nameOf = ()=>`${next() < 0.5 ? 'a' : 'b'}/${Math.floor(next() * names)}`;
        let refused = 0;
        for (let step = 0; step < steps; step++)
        {
            const name = nameOf();
            const roll = next();
            if (roll < 0.4)
            {
                refused += reader.put(name, bodyOf(step, 1 + Math.floor(next() * 9000))) ? 0 : 1;
            }
            else if (roll < 0.6)
            {
                reader.reserve(name, 1 + Math.floor(next() * 9000)) && reader.abandon(name);
            }
            else if (roll < 0.8)
            {
                reader.claim(name) === 'claimed' && reader.abandon(name);
            }
            else if (roll < 0.9)
            {
                reader.keep(name) && reader.unkeep(name);
            }
            else
            {
                reader.drop(name);
            }
        }
        if (mortal)
        {
            const left = [reader.claim(`a/claimed ${seed}`), reader.reserve(`b/begun ${seed}`, 5000)
                !== null, reader.put(`a/kept ${seed}`, bodyOf(1, 3000))
                && reader.keep(`a/kept ${seed}`)];
            port.postMessage({ dying: { left } });
            hang();
        }
        return { refused };
    },
    /**
     * Steps of a seeded program over `names` names until every name has a body
     * or `steps` ran: a claim with a wait; a body found read and checked; a name
     * claimed put after a while, given up, or - a mortal thread, once - held
     * while the thread hangs to be terminated and said gone. A put counted in
     * `puts` beside the name, so the gate sees a name put twice.
     */
    random: ({ seed, names, steps, mortal, puts })=>{
        const next = random(seed);
        const counted = new Int32Array(puts);
        const seen = { claimed: 0, making: 0, found: 0, timedOut: 0, wrong: 0, refused: 0,
            gaveUp: 0 };
        for (let step = 0; step < steps; step++)
        {
            let done = true;
            for (let n = 0; n < names && done; n++)
            {
                done = reader.look(`r/${n}`) !== null;
            }
            if (done)
            {
                break;
            }
            const n = Math.floor(next() * names);
            const name = `r/${n}`;
            const got = reader.claim(name, 10_000);
            if (got === 'making')
            {
                seen.timedOut++;
                continue;
            }
            if (got !== 'claimed')
            {
                seen.found++;
                if (reader.with(name, body=>isBodyOf(body, n), { wait: true }) !== true)
                {
                    seen.wrong++;
                }
                continue;
            }
            seen.claimed++;
            busy(Math.floor(next() * 3));
            const roll = next();
            if (mortal && roll < 0.3)
            {
                seen.making = reader.figures().making;
                port.postMessage({ dying: { seen } });
                hang();
            }
            if (roll < 0.5)
            {
                seen.gaveUp++;
                reader.abandon(name);
                continue;
            }
            Atomics.add(counted, n, 1);
            if (!reader.put(name, bodyOf(n, 64 + Math.floor(next() * 2000))))
            {
                seen.refused++;
            }
        }
        seen.making = reader.figures().making;
        return { seen };
    },
};

port.on('message', message=>{
    try
    {
        port.postMessage({ said: ops[message.op](message) });
    }
    catch (e){
        port.postMessage({ error: String(/** @type {Error} */ (e)?.stack ?? e) });
    }
});
port.postMessage({ id: identity.id });
