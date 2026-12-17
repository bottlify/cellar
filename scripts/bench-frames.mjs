/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the frames cost as a space grows past its RAM: a 2 GiB space (32 768
 * frames) over 256 pages (16 MiB), every page resident. Times a trim pass, a
 * map that must evict one frame and a fault that must read one back (the page
 * file a Map in memory: no disk), `figures()` (and over a RAM of 8192 pages), a
 * soft fault (a touch), `evictCold(8)` (the RAM's pages walked by their trim
 * stamps) and a view of a resident frame. Then one frame faulted in
 * each of the three ways a page is made, the fault alone timed: zeroed
 * (`faultZero`, after a discard), read back from the page file (`faultRestore`,
 * after an eviction) and filled from a source (`faultFill`, after a clean drop;
 * the source copies 64 KiB from a buffer, as the page file does from its Map).
 *
 *   node scripts/bench-frames.mjs [root] [--runs N]
 *
 * `root` is a checkout's root (this tree by default), so a reference commit is
 * measured by the same script. Prints the median and range of each, in us, over
 * the runs, as JSON.
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const runsAt = args.indexOf('--runs');
const runs = runsAt >= 0 ? Number(args[runsAt + 1]) : 5;
const root = resolve(args.find((one, k)=>!one.startsWith('--') && args[k - 1] !== '--runs')
    ?? '.');
/** @param {string} path */
const load = path=>import(pathToFileURL(resolve(root, path)).href);
const { mapFrame } = await load('src/frame-table.js');
const frames = await load('src/frames.js');
const { openFrames } = frames;
const pagesModule = await load('src/pages.js');
const { openPages } = pagesModule;
const quietModule = await load('src/quiet.js');
const { openQuiet } = quietModule;
// Sizes by an options object from 2.0.0; a tree before it takes numbers.
const objectSizes = typeof (await load('src/index.js')).createSpansMemory === 'function';
/** @param {{ count: number, pageCount: number }} options */
const framesBytes = options=>(objectSizes ? frames.framesBytes(options)
    : frames.framesBytes(options.count, options.pageCount));
/** @param {{ count: number }} options */
const pagesAccountBytes = options=>(objectSizes ? pagesModule.pagesAccountBytes(options)
    : pagesModule.pagesAccountBytes(options.count));
/** @param {{ slots: number }} options */
const quietBytes = options=>(objectSizes ? quietModule.quietBytes(options)
    : quietModule.quietBytes(options.slots));
// A tree before the identities has none; its openings take no identity.
const identityOf = await load('src/identity.js').then(({ identitiesBytes, openIdentities })=>
    ()=>openIdentities({ memory: new SharedArrayBuffer(objectSizes
        ? identitiesBytes({ count: 4 }) : identitiesBytes(4)), at: 0, count: 4 })
        .join(), ()=>()=>undefined);

const F = 65536;
const FRAMES = 32768;
const RAM = 256;

/**
 * The pages the frames' state takes from the account at most: a page a chunk of
 * 4096 frames where the frames keep their words in state pages (1.4), none where
 * the host's range holds them all (16 bytes a frame or more, before).
 */
const STATE_PAGES = framesBytes({ count: FRAMES,
    pageCount: RAM }) < FRAMES * 16 ? Math.ceil(FRAMES / 4096) : 0;

/**
 * One space laid out: account, quiet, table, state; the null frame; then the RAM,
 * and the state pages beside it, so the frames hold `ram` pages either way.
 */
const spaceOf = (ram = RAM)=>{
    const account = ram + STATE_PAGES;
    const quietAt = Math.ceil(pagesAccountBytes({ count: account }) / 64) * 64;
    const tableAt = quietAt + Math.ceil(quietBytes({ slots: 4 }) / 64) * 64;
    const stateAt = tableAt + FRAMES * 4;
    const nullPage = Math.ceil((stateAt + framesBytes({ count: FRAMES, pageCount: account })) / F);
    const first = nullPage + 1;
    const memory = new WebAssembly.Memory({ initial: first, maximum: first + account,
        shared: true });
    const identity = identityOf();
    const pages = openPages({ memory, at: 0, first, count: account, identity });
    const quiet = openQuiet({ memory, at: quietAt, slots: 4, identity });
    const table = new Uint32Array(memory.buffer, tableAt, FRAMES);
    for (let frame = 0; frame < FRAMES; frame++)
    {
        mapFrame(table, nullPage * F, frame, -1);
    }
    /** @type {Map<string, Uint8Array>} */
    const file = new Map();
    const space = openFrames({ memory, table, at: stateAt, nullFrame: nullPage * F, pages, quiet,
        pageFile: {
            evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
                file.set(name, view.slice());
                return true;
            },
            restore: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
                const bytes = file.get(name);
                if (bytes === undefined)
                {
                    return false;
                }
                view.set(bytes);
                return true;
            },
            drop: (/** @type {string} */ name)=>file.delete(name),
        } });
    return { space, table };
};

/** @param {number[]} values */
const summary = values=>{
    const sorted = [...values].sort((a, b)=>a - b);
    return { median: Number(sorted[sorted.length >>> 1].toFixed(2)),
        min: Number(sorted[0].toFixed(2)), max: Number(sorted.at(-1)?.toFixed(2)) };
};

/** @type {Record<string, number[]>} */
const results = { trim64: [], mapEvicting: [], faultRestoring: [], figures: [], touch: [],
    evictCold8: [],
    view: [], figures8192: [], faultZero: [], faultRestore: [], faultFill: [] };
/** Each way a page is made, timed over this many faults. */
const FILLS = 400;
/** The source's file: one frame's bytes, copied in as the page file copies a copy. */
const filePage = new Uint8Array(F).map((_, at)=>at * 7);
for (let run = 0; run < runs; run++)
{
    const { space, table } = spaceOf();
    // Frames spread over the space, every page of the RAM one of them.
    const stride = FRAMES / RAM;
    for (let k = 0; k < RAM; k++)
    {
        space.map(k * stride * F, F);
    }
    let started = performance.now();
    for (let k = 0; k < 20; k++)
    {
        space.trim(64);
    }
    results.trim64.push((performance.now() - started) * 1000 / 20);
    // Mapping past the RAM: each map evicts one frame.
    started = performance.now();
    for (let k = 0; k < 64; k++)
    {
        space.map((k * stride + 1) * F, F);
    }
    results.mapEvicting.push((performance.now() - started) * 1000 / 64);
    // The first frames, now out, read back: each restore evicts one more.
    started = performance.now();
    let restored = 0;
    for (let k = 0; k < RAM && restored < 64; k++)
    {
        if (space.fault(k * stride) === 'ok')
        {
            restored++;
        }
    }
    results.faultRestoring.push((performance.now() - started) * 1000 / Math.max(1, restored));
    started = performance.now();
    for (let k = 0; k < 20; k++)
    {
        space.figures();
    }
    results.figures.push((performance.now() - started) * 1000 / 20);
    // Touches: every resident frame trimmed, then faulted on once.
    space.trim(RAM);
    space.trim(RAM);
    // The trimmed frames, found before the clock starts: 16 is FRAME_TRIMMED.
    const trimmed = [];
    for (let frame = 0; frame < FRAMES && trimmed.length < 128; frame++)
    {
        if ((table[frame] & 16) !== 0)
        {
            trimmed.push(frame);
        }
    }
    started = performance.now();
    for (const frame of trimmed)
    {
        space.fault(frame);
    }
    results.touch.push((performance.now() - started) * 1000 / Math.max(1, trimmed.length));
    // Eight cold frames chosen by their stamps and put out: the RAM's pages walked once.
    space.trim(RAM);
    space.trim(RAM);
    started = performance.now();
    space.evictCold(8);
    results.evictCold8.push((performance.now() - started) * 1000);
    space.settle();
    // A view of a resident frame and its release.
    space.fault(0);
    started = performance.now();
    for (let k = 0; k < 2000; k++)
    {
        space.view(0, F);
        space.release(0, F);
    }
    results.view.push((performance.now() - started) * 1000 / 2000);
    // The three fills, over a RAM with room: frames 1, 2 and 3 of a space of its own.
    const small = spaceOf(16).space;
    small.map(F, 2 * F);
    const sourced = typeof small.source === 'function' && small.source(3 * F, F, {
        fill: (/** @type {number} */ frame, /** @type {Uint8Array} */ bytes)=>{
            bytes.set(filePage);
            return frame === 3;
        },
        writable: ()=>false,
    });
    /** @param {() => void} out @param {number} frame */
    const faults = (out, frame)=>{
        let spent = 0;
        for (let k = 0; k < FILLS; k++)
        {
            out();
            const at = performance.now();
            if (small.fault(frame) !== 'ok')
            {
                throw new Error(`bench: frame ${frame} not faulted in`);
            }
            spent += performance.now() - at;
        }
        return spent * 1000 / FILLS;
    };
    results.faultZero.push(faults(()=>small.discard(F, F), 1));
    results.faultRestore.push(faults(()=>{
        small.evictNow(2 * F, F);
        small.settle();
    }, 2));
    if (sourced)
    {
        results.faultFill.push(faults(()=>small.evictNow(3 * F, F), 3));
    }
    // The same figures over a RAM of 8192 pages (512 MiB): they read counters, so
    // the RAM's size must not show.
    const large = spaceOf(8192).space;
    started = performance.now();
    for (let k = 0; k < 20; k++)
    {
        large.figures();
    }
    results.figures8192.push((performance.now() - started) * 1000 / 20);
}
console.log(JSON.stringify({ root, runs, frames: FRAMES, ram: RAM,
    us: Object.fromEntries(Object.entries(results).filter(([, values])=>values.length > 0)
        .map(([name, values])=>[name, summary(values)])) }, null, 1));
