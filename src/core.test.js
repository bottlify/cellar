/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sourceDigest, wordsText } from '../scripts/build-rust.mjs';
import { SOURCE_SHA256 } from './core-wasm.js';
import { coreOver, useCore } from './core.js';
import { CHUNK_FRAMES, DIRTY, FRAME_WORDS, F_STATE, OWN, PIN, SOURCE } from './frame-words.js';
import { PAGE_BYTES } from './pages.js';

const memoryOf = (/** @type {number} */ pages)=>new WebAssembly.Memory({ initial: pages,
    maximum: pages, shared: true });

test('the module is built of the sources in the tree', ()=>{
    assert.equal(readFileSync(new URL('../rust/words.rs', import.meta.url), 'utf8'), wordsText(),
        'node scripts/build-rust.mjs');
    assert.equal(SOURCE_SHA256, sourceDigest(), 'node scripts/build-rust.mjs');
});

test('the walks are over a shared memory of 32-bit addresses, once turned on', ()=>{
    const memory = memoryOf(1);
    useCore(false);
    assert.equal(coreOver(memory), null);
    useCore(true);
    try
    {
        assert.notEqual(coreOver(memory), null);
        assert.equal(coreOver(memory), coreOver(memory), 'one a memory');
        assert.equal(coreOver(memory.buffer), null, 'a buffer alone');
        assert.equal(coreOver(new WebAssembly.Memory({ initial: 1 })), null, 'one thread\'s');
    }
    finally
    {
        useCore(process.env.CELLAR_CORE === '1');
    }
});

test('the first frame to own is the one the words say, whatever states and chunks lie there', ()=>{
    const CHUNKS = 3;
    const memory = memoryOf(CHUNKS + 1);
    const words = new Int32Array(memory.buffer);
    useCore(true);
    const core = coreOver(memory);
    useCore(process.env.CELLAR_CORE === '1');
    assert.ok(core);
    let seed = 7;
    const random = (/** @type {number} */ below)=>{
        seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
        return (seed >>> 0) % below;
    };
    const DIRECTORY = 16;
    let [found, none] = [0, 0];
    for (let round = 0; round < 3000; round++)
    {
        for (let chunk = 0; chunk < CHUNKS; chunk++)
        {
            words[DIRECTORY + chunk] = random(3) === 0 ? 0 : chunk + 1;
        }
        const states = Array.from({ length: 6 }, ()=>[random(CHUNKS * CHUNK_FRAMES),
            random(16) | random(2) * SOURCE | random(2) * DIRTY | random(2) * OWN
                | random(4) * PIN]);
        const placeOf = (/** @type {number} */ frame)=>
            ((frame / CHUNK_FRAMES | 0) + 1) * PAGE_BYTES / 4
                + frame % CHUNK_FRAMES * FRAME_WORDS + F_STATE;
        states.forEach(([frame, state])=>{
            words[placeOf(frame)] = state;
        });
        const from = random(2) === 0 ? states[0][0] : random(CHUNKS * CHUNK_FRAMES);
        const end = Math.min(CHUNKS * CHUNK_FRAMES, from + [0, 1, 16, 5000, 1e6][random(5)]);
        let first = from;
        while (first < end && (words[DIRECTORY + (first / CHUNK_FRAMES | 0)] === 0
            || (words[placeOf(first)] & (SOURCE | DIRTY | OWN)) !== SOURCE))
        {
            first++;
        }
        assert.equal(core.to_own(DIRECTORY * 4, from, end), first, `round ${round}`);
        first < end ? found++ : none++;
        states.forEach(([frame])=>{
            words[placeOf(frame)] = 0;
        });
    }
    assert.ok(found > 200 && none > 200, `${found} found, ${none} none`);
});
