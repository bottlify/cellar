/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread that runs a program in a space's window as generated code does: slices, each a section
 * of quiet, the window's state word read once after entering; plain accesses while it says 0, the
 * page's flag tested before each while it says 1. It has a word of each frame below `frames` for
 * itself and writes it at every access: one that does not hold what it wrote last there was written
 * to a page that was not there, or read of one.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openMemory } from './memory.js';
import { openQuiet } from './quiet.js';

const { memory, quietAt, at, stateAt, flagsAt, frames, stopAt, mine,
    readingAt } = workerData;
/** What it wrote last to its word of each frame. */
const wrote = new Int32Array(frames);
const run = openMemory(memory);
const quiet = openQuiet({ memory, at: quietAt, slots: 8, identity: run.identity });
const slot = quiet.join();
const words = new Int32Array(memory.buffer);
const flags = new Uint8Array(memory.buffer);
const said = { plain: 0, tested: 0, away: 0, wrong: 0, first: '' };
let seed = 77;
let slices = 0;
while (Atomics.load(words, stopAt / 4) === 0)
{
    quiet.enter(slot);
    const state = Atomics.load(words, stateAt / 4);
    for (let n = 0; n < 400; n++)
    {
        seed = Math.imul(seed, 1103515245) + 12345 | 0;
        const frame = (seed >>> 8) % frames;
        const address = frame * 65536 + mine;
        if (state !== 0 && (Atomics.load(flags, flagsAt + (address >>> 12)) & 128) !== 0)
        {
            said.away++;
            continue;
        }
        const read = Atomics.load(words, (at + address) / 4);
        said[state === 0 ? 'plain' : 'tested']++;
        if (read !== wrote[frame])
        {
            said.first ||= `frame ${frame} read ${read}, ${wrote[frame]} written, state ${state}`;
            said.wrong++;
        }
        wrote[frame] = read + 1;
        Atomics.store(words, (at + address) / 4, read + 1);
    }
    quiet.leave(slot);
    slices++ === 100 && Atomics.add(words, readingAt / 4, 1);
}
quiet.part(slot);
run.close();
/** @type {import('node:worker_threads').MessagePort} */ (parentPort).postMessage(said);
