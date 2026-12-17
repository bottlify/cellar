/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The bell against bare `Atomics.wait` and `Atomics.notify` doing the same
 * thing, at thread counts below, at and above the cores: what a wake and a
 * hand-off cost once threads outnumber the cores, where a spin burns a core
 * another thread needs.
 *
 *   node scripts/bench-bell.mjs [<root>[,<root>...]] [--modes pingpong,chain,fan]
 *       [--threads 2,4,8,16] [--arms bare,learnt,none,fixed,named] [--rounds N] [--ms N]
 *       [--quiet share] [--quiet-ms N]
 *
 * `pingpong`: pairs of threads (threads / 2 of them) passing a token back and
 * forth, ns a hand-off. `chain`: all the threads passing one token round,
 * ns a hand-off. `fan`: one waker rings a word all the others sleep on, and
 * the last of them to wake rings the waker back, ns a round. `lock`: every
 * thread takes and gives one lock as fast as it can, a word counted inside,
 * ns a take of each thread: `words.lock` (`lock`) against the same three-state
 * futex lock written by hand (`bare`). Arms: `bare`, the
 * word waited on by `Atomics.wait` and moved by an add and `Atomics.notify`;
 * the bell's `waitFor` and `ring` over the same words, its waits counted
 * beside them, with a spin that learns (`learnt`, a side's own `createSpin`,
 * as a doorbell's), with none (`none`, `spinMs` 0), with a fixed one (`fixed`,
 * `SPIN_MS` given to `waitFor`), or a doorbell's waits naming a spin of
 * `SPIN_MS` (`named`, as a host that names how long its waits look). Each bell
 * arm runs on every tree named (by default this one), the bare arm once. A run
 * lasts `ms` (150 by default).
 *
 * Round by round the arms are alternated, the order reversed every other
 * round, and a round starts once the cores were idle `share` of 300 ms (0.9),
 * waiting up to `quiet-ms` (10 s) and saying so where they never were. Prints,
 * by mode and thread count, each arm's median ns and the process's CPU time a
 * hand-off, and the median and quartiles of its rounds' ratios to the bare
 * arm's in the same round. The machine's cores, load and Node are printed
 * first.
 */

import { Worker } from 'node:worker_threads';
import { availableParallelism, loadavg } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { quantile, quiet } from './quiet-cores.mjs';

/** @param {string} name @param {string} fallback */
const option = (name, fallback)=>{
    const at = process.argv.indexOf(name);
    return at < 0 ? fallback : process.argv[at + 1];
};
const cores = availableParallelism();
const named = (process.argv[2] === undefined || process.argv[2].startsWith('--') ? '.'
    : process.argv[2]).split(',');
const roots = named.map(root=>pathToFileURL(`${resolve(root)}/`).href);
const modes = option('--modes', 'pingpong,chain,fan').split(',');
const threads = option('--threads', `2,${cores},${2 * cores},${4 * cores}`).split(',').map(Number);
const kinds = option('--arms', 'bare,learnt,none').split(',');
const rounds = Number(option('--rounds', '10'));
const ms = Number(option('--ms', '150'));
const share = Number(option('--quiet', '0.9'));
const quietMs = Number(option('--quiet-ms', '10000'));

/** Every arm: its kind and the tree its bell is of (-1 for bare). */
const arms = kinds.flatMap(kind=>(kind === 'bare' ? [{ kind, tree: -1 }]
    : roots.map((_, tree)=>({ kind, tree }))));
/** The lock's arms: the hand-written lock (`bare`) and each tree's words' lock. */
const lockArms = [{ kind: 'bare', tree: -1 }, ...roots.map((_, tree)=>({ kind: 'lock', tree }))];
const armName = (/** @type {{ kind: string, tree: number }} */ arm)=>(arm.tree < 0 ? arm.kind
    : roots.length > 1 ? `${arm.kind}@${named[arm.tree]}` : arm.kind);

/**
 * A worker's body. The words: thread i's token at 16 i, the count of its waits
 * asleep at 16 i + 1, its group's stop at 16 i + 2 (of the group's first);
 * the fan's word and count at F, its waker's word and count at F + 16, the
 * count of sleepers that woke at F + 32, its stop at F + 48, and the count of
 * threads started at F + 64.
 */
const body = `
    const { workerData, parentPort } = require('node:worker_threads');
    // The bell is in the main entry now, in the advanced one before 1.5.
    Promise.all(workerData.roots.map(root=>Promise.all([import(root + 'src/advanced.js'),
        import(root + 'src/index.js')]).then(([advanced, main])=>({ ...advanced, ...main }))))
        .then(libs=>{
        parentPort.on('message', ({ buffer, mode, kind, tree, n, id, first, size, ms })=>{
            const w = new Int32Array(buffer);
            const F = 16 * n;
            const bell = libs[tree] ?? libs[0];
            const spin = kind === 'learnt' ? bell.createSpin()
                : kind === 'fixed' ? bell.SPIN_MS : 0;
            // A doorbell over each word and the count after it: its waits name a spin.
            const doorbells = new Map();
            const doorbell = at=>doorbells.get(at)
                ?? doorbells.set(at, bell.openDoorbell({ buffer, index: at })).get(at);
            const wait = kind === 'bare'
                ? (at, seen)=>{
                    while (Atomics.load(w, at) === seen)
                    {
                        Atomics.wait(w, at, seen);
                    }
                }
                : kind === 'named' ? (at, seen)=>{
                    doorbell(at).wait(seen, undefined, bell.SPIN_MS);
                }
                : (at, seen)=>{
                    bell.waitFor(w, at, seen, at + 1, Infinity, spin);
                };
            const move = kind === 'bare'
                ? at=>{
                    Atomics.add(w, at, 1);
                    Atomics.notify(w, at);
                }
                : at=>{
                    bell.ring(w, at, at + 1);
                };
            Atomics.add(w, F + 64, 1);
            const leader = mode === 'fan' ? id === 0 : mode === 'lock' || id === first;
            if (leader)
            {
                while (Atomics.load(w, F + 64) < n)
                {
                    Atomics.wait(w, F + 66, 0, 0.1);
                }
            }
            let handoffs = 0;
            const started = performance.now();
            if (mode === 'lock')
            {
                // Taken and given as fast as each thread can, a word counted inside: the
                // words' lock, or the same three-state futex lock written by hand.
                // Both called through an object's methods, as a host calls a lock.
                const at = F;
                const lock = kind === 'bare' ? {
                    take(){
                        if (Atomics.compareExchange(w, at, 0, 1) !== 0)
                        {
                            while (Atomics.exchange(w, at, 2) !== 0)
                            {
                                Atomics.wait(w, at, 2);
                            }
                        }
                    },
                    release(){
                        if (Atomics.exchange(w, at, 0) === 2)
                        {
                            Atomics.notify(w, at, 1);
                        }
                    },
                } : bell.openWords({ memory: buffer, at: 4 * F, count: 2 }).lock(0);
                for (;;)
                {
                    lock.take();
                    w[at + 1]++;
                    lock.release();
                    if ((++handoffs & 63) === 0 && performance.now() - started >= ms)
                    {
                        break;
                    }
                }
            }
            else if (mode === 'fan' && id === 0)
            {
                for (;;)
                {
                    Atomics.store(w, F + 32, 0);
                    const done = Atomics.load(w, F + 16);
                    move(F);
                    wait(F + 16, done);
                    handoffs++;
                    if ((handoffs & 7) === 0 && performance.now() - started >= ms)
                    {
                        break;
                    }
                }
                Atomics.store(w, F + 48, 1);
                move(F);
            }
            else if (mode === 'fan')
            {
                for (let seen = 0; ; )
                {
                    wait(F, seen);
                    seen = Atomics.load(w, F);
                    if (Atomics.load(w, F + 48) !== 0)
                    {
                        break;
                    }
                    if (Atomics.add(w, F + 32, 1) === n - 2)
                    {
                        move(F + 16);
                    }
                }
            }
            else
            {
                const me = 16 * id;
                const next = 16 * (first + (id - first + 1) % size);
                const stop = 16 * first + 2;
                if (leader)
                {
                    move(next);
                }
                for (let seen = 0; ; )
                {
                    wait(me, seen);
                    seen = Atomics.load(w, me);
                    if (Atomics.load(w, stop) !== 0)
                    {
                        move(next);
                        break;
                    }
                    if (leader)
                    {
                        handoffs += size;
                        if (performance.now() - started >= ms)
                        {
                            Atomics.store(w, stop, 1);
                            move(next);
                            break;
                        }
                    }
                    move(next);
                }
            }
            parentPort.postMessage(leader ? [performance.now() - started, handoffs] : null);
        });
        parentPort.postMessage('ready');
    });`;

const most = Math.max(...threads);
const workers = Array.from({ length: most }, ()=>new Worker(body, { eval: true,
    workerData: { roots } }));
await Promise.all(workers.map(worker=>new Promise(done=>worker.once('message', done))));

/**
 * One run: `n` threads of `mode` with `arm`, the ns a hand-off (the mean of
 * the groups'), and the process's CPU ns a hand-off.
 *
 * @param {string} mode @param {{ kind: string, tree: number }} arm @param {number} n
 */
const run = async(mode, arm, n)=>{
    const buffer = new SharedArrayBuffer(4 * 16 * (n + 6));
    const size = mode === 'pingpong' ? 2 : mode === 'lock' ? 1 : n;
    const cpu = process.cpuUsage();
    const answers = await Promise.all(workers.slice(0, n).map((worker, id)=>{
        const answered = new Promise(done=>worker.once('message', done));
        worker.postMessage({ buffer, mode, kind: arm.kind, tree: arm.tree, n, id,
            first: id - id % size, size, ms });
        return answered;
    }));
    const spent = process.cpuUsage(cpu);
    const groups = /** @type {([number, number] | null)[]} */ (answers)
        .filter(answer=>answer !== null);
    const each = groups.reduce((sum, [elapsed, made])=>sum + elapsed * 1e6 / made, 0)
        / groups.length;
    // Hand-offs the run made, every group's: the process's CPU spent on each.
    const made = groups.reduce((sum, [, count])=>sum + count, 0);
    return { ns: each, cpu: (spent.user + spent.system) * 1e3 / made };
};

/** @type {Map<string, { ns: number[], cpu: number[] }>} */
const results = new Map();
let waitedMs = 0;
let loaded = 0;
const loadBefore = loadavg()[0];
// The first round warms the code up and is not kept.
for (let round = 0; round <= rounds; round++)
{
    for (const n of threads)
    {
        for (const mode of modes)
        {
            if (n < 2 || (mode === 'pingpong' && n % 2 !== 0))
            {
                continue;
            }
            const calm = quiet(share, quietMs);
            waitedMs += calm.waitedMs;
            loaded += calm.quiet ? 0 : 1;
            const those = mode === 'lock' ? lockArms : arms;
            const order = round % 2 === 0 ? those : [...those].reverse();
            for (const arm of order)
            {
                const value = await run(mode, arm, n);
                if (round > 0)
                {
                    const key = `${mode}\t${n}\t${armName(arm)}`;
                    const kept = results.get(key) ?? { ns: [], cpu: [] };
                    kept.ns.push(value.ns);
                    kept.cpu.push(value.cpu);
                    results.set(key, kept);
                }
            }
        }
    }
}
console.log(`${cores} cores, load ${loadBefore.toFixed(2)} before and ${loadavg()[0].toFixed(2)
} after, Node ${process.version}, ${rounds} rounds of ${ms} ms; waited ${
    (waitedMs / 1000).toFixed(1)} s for idle cores, ${loaded} rounds started under load`);
console.log('mode\tthreads\tarm\tns median (q1-q3)\tcpu ns\tto bare median (q1-q3)');
for (const [key, kept] of results)
{
    const [mode, n] = key.split('\t');
    const bare = results.get(`${mode}\t${n}\tbare`);
    const ratios = bare ? kept.ns.map((value, k)=>value / bare.ns[k]) : null;
    const q = (/** @type {number[]} */ values)=>`${quantile(values, 0.5).toFixed(0)} (${
        quantile(values, 0.25).toFixed(0)}-${quantile(values, 0.75).toFixed(0)})`;
    console.log(`${key}\t${q(kept.ns)}\t${quantile(kept.cpu, 0.5).toFixed(0)}\t${ratios
        ? `${quantile(ratios, 0.5).toFixed(2)} (${quantile(ratios, 0.25).toFixed(2)}-${
            quantile(ratios, 0.75).toFixed(2)})` : '-'}`);
}
process.exit(0);
