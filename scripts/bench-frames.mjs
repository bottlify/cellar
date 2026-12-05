/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the frames cost as a space grows past its RAM: a 2 GiB space (32 768
 * frames) over 256 pages (16 MiB), every page resident. Times a trim pass, a
 * map that must evict one frame and a fault that must read one back (the page
 * file a Map in memory: no disk), `figures()` (and over a RAM of 8192 pages), and
 * a soft fault (a touch).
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
const { framesBytes, openFrames } = await load('src/frames.js');
const { openPages, pagesAccountBytes } = await load('src/pages.js');
const { openQuiet, quietBytes } = await load('src/quiet.js');

const F = 65536;
const FRAMES = 32768;
const RAM = 256;

/** One space laid out: account, quiet, table, state; the null frame; then the RAM. */
const spaceOf = (ram = RAM)=>{
    const quietAt = Math.ceil(pagesAccountBytes(ram) / 64) * 64;
    const tableAt = quietAt + Math.ceil(quietBytes(4) / 64) * 64;
    const stateAt = tableAt + FRAMES * 4;
    const nullPage = Math.ceil((stateAt + framesBytes(FRAMES, ram)) / F);
    const first = nullPage + 1;
    const memory = new WebAssembly.Memory({ initial: first, maximum: first + ram, shared: true });
    const pages = openPages({ memory, at: 0, first, count: ram });
    const quiet = openQuiet({ memory, at: quietAt, slots: 4 });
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
    return { median: Number(sorted[sorted.length >> 1].toFixed(2)),
        min: Number(sorted[0].toFixed(2)), max: Number(sorted.at(-1)?.toFixed(2)) };
};

/** @type {Record<string, number[]>} */
const results = { trim64: [], mapEvicting: [], faultRestoring: [], figures: [], touch: [],
    figures8192: [] };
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
    us: Object.fromEntries(Object.entries(results).map(([name, values])=>[name,
        summary(values)])) }, null, 1));
