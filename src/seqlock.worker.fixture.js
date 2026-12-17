/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One thread of the seqlock's gate (`seqlock.itest.js`). The writer writes
 * blocks by a seed, each a value `v` in its first word and every other word a
 * mix of `v` and its index - in one `write`, or word by word in an order of the
 * seed - until the reader count it is told stops. A reader copies the block
 * (`read`, or `tryRead` where it answers a copy) and checks every word follows
 * from the first: a copy with words of two writes fails it. A `guest` reader
 * reads by the layout's bytes alone, as a guest's code does. `stop` begins a
 * write and never ends it: a writer stopped inside. A `racer` reads the block,
 * and writes the next of what it read only where its begin from that copy's
 * generation wins (`begin(expected)`), `minimum` times: every copy whole, and
 * every win one on from the write it read, so two wins from one generation leave
 * the count of wins past the block's value.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openSeqlock } from './seqlock.js';
import { guestRead } from './seqlock-guest.fixture.js';

const { role, memory, seed, done, minimum, generationsLeast = 0, budgetMs = Infinity,
    guest = false } = workerData;
const lock = openSeqlock(memory);
const flags = new Int32Array(done);
const words = lock.words;

/** Word `index` of the block whose first word is `value`. @param {number} value @param {number} index */
const mixOf = (value, index)=>(index === 0 ? value : Math.imul(value ^ index, 0x9e3779b1) ^ index);

let state = seed >>> 0 || 1;
const next = ()=>{
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
};

if (role === 'writer')
{
    const block = new Int32Array(words);
    const order = Array.from({ length: words }, (_, i)=>i);
    let writes = 0;
    // Until every reader has checked its least, and at least `minimum` writes.
    while (Atomics.load(flags, 0) > 0 || writes < minimum)
    {
        const value = next() | 0;
        for (let i = 0; i < words; i++)
        {
            block[i] = mixOf(value, i);
        }
        if ((next() & 1) === 0)
        {
            lock.write(block);
        }
        else
        {
            for (let i = words - 1; i > 0; i--)
            {
                const j = next() % (i + 1);
                [order[i], order[j]] = [order[j], order[i]];
            }
            lock.begin();
            for (const i of order)
            {
                lock.store(i, block[i]);
            }
            lock.end();
        }
        writes++;
    }
    parentPort?.postMessage({ writes });
}
else if (role === 'reader')
{
    const into = new Int32Array(words);
    let copies = 0;
    let torn = 0;
    let missed = 0;
    let generations = 0;
    let last = -1;
    // Generations are seen only while the writer runs at once with this reader: on
    // a machine with more threads than cores they come at its switches, a few
    // tens a second, so past `budgetMs` a reader stops with what it saw.
    const until = performance.now() + budgetMs;
    let looks = 0;
    while (copies < minimum
        || generations < generationsLeast && ((++looks & 1023) !== 0 || performance.now() < until))
    {
        const read = guest ? guestRead(memory.buffer, lock.layout, into)
            : (next() & 1) === 0 ? lock.read(into, 10_000) : lock.tryRead(into);
        if (read < 0)
        {
            missed++;
            continue;
        }
        // The block as made, before the writer's first: zeros, no write's.
        if (read === 0)
        {
            continue;
        }
        copies++;
        if (read !== last)
        {
            generations++;
            last = read;
        }
        for (let i = 1; i < words; i++)
        {
            if (into[i] !== mixOf(into[0], i))
            {
                torn++;
                break;
            }
        }
    }
    Atomics.sub(flags, 0, 1);
    parentPort?.postMessage({ copies, torn, missed, generations });
}
else if (role === 'racer')
{
    const into = new Int32Array(words);
    let wins = 0;
    let losses = 0;
    let torn = 0;
    while (wins < minimum)
    {
        const read = lock.tryRead(into);
        if (read < 0)
        {
            continue;
        }
        // The block as made, zeros, is no write's: its value 0 all the same.
        for (let i = 1; i < words; i++)
        {
            if (read > 0 && into[i] !== mixOf(into[0], i))
            {
                torn++;
                break;
            }
        }
        if (!lock.begin(read))
        {
            losses++;
            continue;
        }
        const value = (into[0] + 1) | 0;
        for (let i = 0; i < words; i++)
        {
            lock.store(i, mixOf(value, i));
        }
        lock.end();
        wins++;
    }
    parentPort?.postMessage({ wins, losses, torn });
}
else if (role === 'stop')
{
    lock.begin();
    lock.store(0, 1);
    parentPort?.postMessage('inside');
    // Stopped inside its write for good, until the test ends the thread.
    Atomics.wait(flags, 1, 0);
}
else if (role === 'sleeper')
{
    const into = new Int32Array(words);
    parentPort?.postMessage('reading');
    try
    {
        parentPort?.postMessage({ read: lock.read(into, 4000), first: into[0] });
    }
    catch (e){
        parentPort?.postMessage({ error: String(e) });
    }
}
