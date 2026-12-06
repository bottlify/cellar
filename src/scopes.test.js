/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Loading Cellar asks nothing of its host: both entries import in a scope
 * without the parts an AudioWorkletGlobalScope lacks (a text encoder and
 * decoder, timers, a clock, structuredClone), and a ring is written and
 * drained there. A part is taken where it is used, never at a module's top
 * level, so a worklet that reads a ring loads the library at all.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from './test.fixture.js';

/** What an AudioWorkletGlobalScope does not have, of what node does. */
const ABSENT = ['TextDecoder', 'TextEncoder', 'setTimeout', 'clearTimeout', 'setInterval',
    'clearInterval', 'performance', 'structuredClone'];

test('both entries load where the host has no text codec, timers or clock, and a ring works there',
    ()=>{
        const entry = new URL('./index.js', import.meta.url).href;
        const advanced = new URL('./advanced.js', import.meta.url).href;
        const script = `${ABSENT.map(name=>`delete globalThis.${name};`).join(' ')}
const missing = ${JSON.stringify(ABSENT)}.filter(name=>name in globalThis);
if (missing.length) throw new Error('still here: ' + missing.join(', '));
const { createDoorbell, createRingMemory, openRing } = await import(${JSON.stringify(entry)});
await import(${JSON.stringify(advanced)});
const ring = openRing(createRingMemory({ capacity: 1024, bell: createDoorbell() }));
for (const n of [1, 2, 3]) ring.write(Uint8Array.of(n));
let sum = 0;
ring.drain(record=>{ sum += record[0]; });
console.log(sum);`;
        const out = execFileSync(process.execPath, ['--input-type=module', '-e', script],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        assert.equal(out.trim(), '6');
    });
