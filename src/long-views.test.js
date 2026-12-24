/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Views of 2 GiB and more in code V8's middle tier (Maglev) compiled while they were short:
 * V8 13.6 keeps a view's `length` there as a signed word, below zero from 2 GiB on, where
 * `byteLength` is right. A process of its own forces that tier, the short views first.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from './test.fixture.js';

/** The names after `--allow-natives-syntax` are V8's own, so this is no code of the module. */
const PROGRAM = `
import { zero } from '${new URL('./bytes.js', import.meta.url).href}';
import { whole } from '${new URL('./bell.js', import.meta.url).href}';
import * as same from '${new URL('./same-memory.js', import.meta.url).href}';
const { RUN_MAGIC, copyWithinRun, markRun } = same;
const memory = new WebAssembly.Memory({ initial: 49152, maximum: 65536, shared: true });
// Marked as a run's: a copy within any other memory is its caller's.
const head = new Int32Array(memory.buffer, 0, 16);
markRun(head);
head[0] = RUN_MAGIC;
const short = new Uint8Array(memory.buffer, 0, 2 ** 29);
const wrongOf = (f, warm, right)=>{
    %PrepareFunctionForOptimization(whole);
    %PrepareFunctionForOptimization(f);
    for (let i = 0; i < 2000; i++)
    {
        warm(i);
    }
    %OptimizeMaglevOnNextCall(whole);
    %OptimizeMaglevOnNextCall(f);
    warm(1);
    if (!%ActiveTierIsMaglev(f))
    {
        return 'not compiled';
    }
    let wrong = 0;
    for (const view of [new Uint8Array(memory.buffer, 0, 2 ** 31), new Uint8Array(memory.buffer)])
    {
        for (let i = 0; i < 1000; i++)
        {
            try
            {
                wrong += right(view, i * 8) ? 0 : 1;
            }
            catch
            {
                wrong++;
            }
        }
    }
    return wrong;
};
const byLength = (view, at)=>at < view.length;
console.log(JSON.stringify({
    engine: wrongOf(byLength, i=>byLength(short, i), byLength),
    zero: wrongOf(zero, i=>zero(short, 4097 + i * 8, 100), (view, at)=>{
        view[4100 + at] = 7;
        zero(view, 4097 + at, 100);
        return view[4100 + at] === 0;
    }),
    copyWithinRun: wrongOf(copyWithinRun,
        i=>copyWithinRun(short, 4096 + i * 8, short, 100_000, 64),
        (view, at)=>copyWithinRun(view, 4096 + at, view, 100_000, 64)),
}));
`;

test('a view past 2 GiB is zeroed and copied within by code compiled over a short one', t=>{
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--allow-natives-syntax',
        '--maglev', '--no-lazy-feedback-allocation', '--input-type=module', '-e', PROGRAM],
    { encoding: 'utf8' });
    assert.equal(status, 0, stderr);
    const { engine, ...ours } = JSON.parse(stdout);
    t.diagnostic(`the engine's own \`length\`: ${engine} wrong of 2,000`);
    assert.deepEqual(ours, { zero: 0, copyWithinRun: 0 });
});
