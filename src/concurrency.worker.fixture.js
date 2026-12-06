/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One thread of the cache's concurrency gate (`concurrency.itest.js`): reads,
 * writes and drops names of a shared pool by a seed, through the remote
 * keeper, and checks every body it reads, in place, twice.
 *
 * A body says whose it is: its first words are its name's hash, a version and
 * its length, and every byte after them follows from those. A body read that
 * names another name, or whose bytes change between the two passes, is one
 * the keeper gave away while this thread was inside it.
 *
 * Each thread also owns names of its own (`o<thread>-<i>`), which only it
 * writes, each write one version up; every thread reads them. A version read
 * below one this thread read or wrote before is a stale record the index led
 * to: a body written over since.
 *
 * And it puts names once (`u<thread>-<n>-...`, long), reads them and drops
 * them: they leave the index at a sweep, their records go to other names
 * and the keeper packs the names while this thread remembers where they lay.
 * A body read for one that names another is a record or a place the reader
 * took for its name's after it went to another name.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openClient } from './channel.js';
import { openKeeperClient } from './remote.js';
import { createReader } from './reader.js';
import { hashName } from './shared.js';

const { channel, shared, seed, operations, least, unique, pool, thread, threads,
    owned, onceShare = 0 } = workerData;
const reader = createReader({ shared, keeper: openKeeperClient(openClient(channel)).keeper });

let state = seed >>> 0 || 1;
const next = ()=>{
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
};

/** How long a reader holds a body between its two passes, in ms. */
const HOLD_MS = 0.3;

/** @param {number} a @param {number} version @param {number} i */
const byteAt = (a, version, i)=>(a + version * 7 + i * 13) & 255;

/** @param {string} name @param {Uint8Array} body */
const check = (name, body)=>{
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const [a, b] = hashName(name);
    if (view.getInt32(0, true) !== a || view.getInt32(4, true) !== b)
    {
        return `${name}: the body names another name`;
    }
    if (view.getUint32(12, true) !== body.length)
    {
        return `${name}: length ${view.getUint32(12, true)} in a body of ${body.length}`;
    }
    const version = view.getUint32(8, true);
    let sum = 0;
    for (let pass = 0; pass < 2; pass++)
    {
        let now = 0;
        for (let i = 16; i < body.length; i++)
        {
            if (body[i] !== byteAt(a, version, i))
            {
                return `${name}: byte ${i} of version ${version} changed under the reader`;
            }
            now += body[i];
        }
        if (pass === 1 && (now !== sum || view.getInt32(0, true) !== a
            || view.getUint32(8, true) !== version))
        {
            return `${name}: the body changed between two passes`;
        }
        sum = now;
        // Held a while between the passes, as a reader decoding a block holds it:
        // long enough for a keeper that took bodies being read to give the room
        // to another and for that one to be written.
        const until = performance.now() + HOLD_MS;
        while (performance.now() < until)
        {
            // Holding.
        }
    }
    return null;
};

const counts = { reads: 0, hits: 0, writes: 0, written: 0, drops: 0, ownHits: 0, onceWritten: 0,
    onceRead: 0 };
/** Names put once and not dropped yet, the newest last. @type {string[]} */
const once = [];
/** Long, so that the names dropped soon outweigh the names held and are packed. */
const ONCE_TAIL = '-'.repeat(96);
let onceNext = 0;
/**
 * The `n`th name this thread puts once: all of one length, so that a record
 * and a place in the names left by one are another's of the same length.
 *
 * @param {number} n
 */
const onceName = n=>`u${thread}-${String(n).padStart(7, '0')}${ONCE_TAIL}`;
/** @type {string[]} */
const failures = [];
/** The highest version this thread read or wrote of each owned name. @type {Map<string, number>} */
const highest = new Map();
/** The version this thread wrote last of each name of its own. @type {Map<string, number>} */
const versions = new Map();

/**
 * Writes `name`'s body of `version` into room reserved for it: true where
 * there was room.
 *
 * @param {string} name @param {number} version @param {number} length
 */
const write = (name, version, length)=>{
    const into = reader.reserve(name, length);
    if (into === null)
    {
        return false;
    }
    // A view shorter than asked is a failure with its numbers, never a throw
    // that names none (a reader once cut one at the memory's old end).
    if (into.byteLength !== length)
    {
        failures.push(`${name}: ${length} bytes reserved, a view of ${into.byteLength} at`
            + ` ${into.byteOffset} of a buffer of ${into.buffer.byteLength}`);
        reader.abandon(name);
        return false;
    }
    const [a, b] = hashName(name);
    const view = new DataView(into.buffer, into.byteOffset, into.byteLength);
    view.setInt32(0, a, true);
    view.setInt32(4, b, true);
    view.setUint32(8, version, true);
    view.setUint32(12, length, true);
    for (let i = 16; i < length; i++)
    {
        into[i] = byteAt(a, version, i);
    }
    reader.commit(name);
    return true;
};
/**
 * Whether the thread did what the gate counts on, as many times as it asks:
 * how many reads find a body hot is the machine's timing, not the code's, so
 * a thread goes on past `operations` until they did.
 */
const enough = ()=>counts.hits >= least && counts.written >= least && counts.ownHits >= least
    && counts.onceWritten >= unique;
for (let op = 0; op < operations || !enough(); op++)
{
    if (op % 64 === 0)
    {
        // Between turns the keeper's messages arrive: segments made and let go.
        await new Promise(resolve=>setImmediate(resolve));
    }
    // `onceShare` in a hundred turns put a name once or read and drop one: a
    // gate of the names packed reaches its count in fewer turns.
    const forced = onceShare > 0 && next() % 100 < onceShare;
    const roll = forced ? 92 + next() % 8 : next() % 100;
    if (!forced && (next() & 1) === 0)
    {
        const writer = roll < 40 ? thread : next() % threads;
        const name = `o${writer}-${next() % owned}`;
        if (writer === thread && roll < 25)
        {
            const version = (versions.get(name) ?? 0) + 1;
            if (write(name, version, 16 + (next() % 4096)))
            {
                versions.set(name, version);
                highest.set(name, Math.max(highest.get(name) ?? 0, version));
            }
            continue;
        }
        let version = 0;
        const failure = reader.with(name, body=>{
            version = new DataView(body.buffer, body.byteOffset).getUint32(8, true);
            return check(name, body);
        }, { wait: (next() & 1) === 0 });
        if (failure === undefined)
        {
            continue;
        }
        counts.ownHits++;
        if (failure !== null)
        {
            failures.push(failure);
        }
        else if (version < (highest.get(name) ?? 0))
        {
            failures.push(`${name}: version ${version} read after ${highest.get(name)}`);
        }
        highest.set(name, Math.max(highest.get(name) ?? 0, version));
        continue;
    }
    const name = `n${next() % pool}`;
    if (roll < 60)
    {
        counts.reads++;
        const failure = reader.with(name, body=>check(name, body), { wait: (next() & 1) === 0 });
        if (failure !== undefined)
        {
            counts.hits++;
            if (failure !== null)
            {
                failures.push(failure);
            }
        }
    }
    else if (roll < 88)
    {
        counts.writes++;
        // One write in eight a body of 20 to 48 KiB: in the gate's segments
        // of 64 KiB, one in a segment of its own.
        if (write(name, next(), (next() & 7) === 0 ? 20 * 1024 + (next() % (28 * 1024))
            : 16 + (next() % (12 * 1024))))
        {
            counts.written++;
        }
    }
    else if (roll < 92)
    {
        counts.drops++;
        reader.drop(name);
    }
    else if (roll < 96 || once.length === 0)
    {
        const named = onceName(onceNext++);
        if (write(named, 1, 16 + (next() % 512)))
        {
            counts.onceWritten++;
            once.push(named);
        }
    }
    else
    {
        // Read once more, the record and the place of its name remembered
        // since it was put, then dropped; one dropped before is read too.
        const at = next() % once.length;
        const named = once[at];
        for (const read of [named, onceName(next() % onceNext)])
        {
            const failure = reader.with(read, body=>check(read, body));
            if (failure !== undefined)
            {
                counts.onceRead++;
                if (failure !== null)
                {
                    failures.push(failure);
                }
            }
        }
        reader.drop(named);
        once.splice(at, 1);
    }
}
parentPort?.postMessage({ done: true, counts, once, failures: failures.slice(0, 20),
    failed: failures.length, reader: reader.figures() });
