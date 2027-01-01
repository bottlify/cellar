/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread of `kernel.test.js`: bodies placed, looked at and given back over lists another thread
 * works on from the other side, each step under one lock. A body of this thread's that another's
 * step moved, took or named is an error here.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { createPlainBuddy } from './buddy-plain.js';
import { createBuddy } from './buddy.js';
import { randomOf } from './buddy-work.fixture.js';

const { side, memory, at, size, seed, steps } = workerData;
/** @type {Int32Array} */
const turns = workerData.turns;
const LOCK = 0;
const LAST = 1;
const STARTED = 2;
const ENDED = 3;
const make = side === 'plain' ? createPlainBuddy : createBuddy;
const buddy = make(size, { memory, at, fresh: false });
const random = randomOf(seed);
/** @type {{ offset: number, length: number, owner: number }[]} */
const held = [];
let [placed, switches] = [0, 0];

/** @template T @param {() => T} work @returns {T} */
const locked = work=>{
    while (Atomics.compareExchange(turns, LOCK, 0, 1) !== 0)
    {
        Atomics.wait(turns, LOCK, 1, 1);
    }
    try
    {
        switches += turns[LAST] === seed ? 0 : 1;
        Atomics.store(turns, LAST, seed);
        return work();
    }
    finally
    {
        Atomics.store(turns, LOCK, 0);
        Atomics.notify(turns, LOCK, 1);
    }
};

const step = ()=>{
    for (const { offset, length, owner } of held)
    {
        if (!buddy.holds(offset) || buddy.ownerOf(offset) !== owner
            || buddy.lengthOf(offset) < length)
        {
            throw new Error(`${side}: the body at ${offset} is no more as it was placed`);
        }
    }
    if (held.length > 12 || (held.length > 0 && random(2) === 0))
    {
        const [one] = held.splice(random(held.length), 1);
        buddy.give(one.offset, one.length);
        return;
    }
    const length = 1 + random(size / 24);
    const owner = seed * 1e6 + placed;
    const offset = buddy.place(length, size, owner);
    if (offset >= 0)
    {
        placed++;
        held.push({ offset, length, owner });
    }
};

/**
 * Waits till the other had a turn, where it has any left: whatever the cores do, neither runs on
 * alone, which would change nothing under the other.
 */
const othersTurn = ()=>{
    while (Atomics.load(turns, ENDED) === 0 && Atomics.load(turns, LAST) === seed)
    {
        Atomics.wait(turns, LAST, seed, 1);
    }
};

Atomics.add(turns, STARTED, 1);
Atomics.notify(turns, STARTED);
while (Atomics.load(turns, STARTED) < 2)
{
    Atomics.wait(turns, STARTED, 1, 100);
}
for (let k = 0; k < steps; k++)
{
    locked(step);
    random(16) === 0 && othersTurn();
}
Atomics.store(turns, ENDED, 1);
locked(()=>held.forEach(({ offset, length })=>buddy.give(offset, length)));
parentPort?.postMessage({ placed, switches });
