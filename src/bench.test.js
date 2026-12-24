/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The speed gate's parts that are no matter of speed: every workload runs, on this tree and on
 * the release it is weighed against, and rounds are judged as `bench-gate.mjs` says.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { judge, median, weigh } from '../scripts/bench-judge.mjs';

const here = fileURLToPath(new URL('..', import.meta.url));
const workloads = join(here, 'scripts/bench-workloads.mjs');
/** @param {string} tree @returns {Record<string, number>} */
const shortOn = tree=>JSON.parse(execFileSync(process.execPath, [workloads, tree, '--short'],
    { encoding: 'utf8' }).trim().split('\n').at(-1) ?? '{}');

test('every workload of the speed gate runs on this tree', { timeout: 120_000 }, ()=>{
    const names = JSON.parse(execFileSync(process.execPath, [workloads, here, '--list'],
        { encoding: 'utf8' }));
    assert.ok(names.length > 50);
    const got = shortOn(here);
    assert.deepEqual(names.filter((/** @type {string} */ name)=>!(got[name] >= 0)), []);
});

test('and on the release it is weighed against', { timeout: 120_000 }, t=>{
    const { commit } = JSON.parse(readFileSync(join(here, 'bench/reference.json'), 'utf8'));
    const archive = spawnSync('git', ['-C', here, 'archive', commit, 'src'],
        { maxBuffer: 256 << 20 });
    if (archive.status !== 0)
    {
        t.skip(`${commit} is not in this clone`);
        return;
    }
    const tree = mkdtempSync(join(tmpdir(), 'cellar-reference-'));
    try
    {
        execFileSync('tar', ['-x', '-C', tree], { input: archive.stdout });
        assert.ok(Object.keys(shortOn(tree)).length > 40);
    }
    finally
    {
        rmSync(tree, { recursive: true, force: true });
    }
});

test('rounds are judged by the interval of their ratios, and not where the reference moved', ()=>{
    /** Times about `of`, each round its own. @param {number} of @param {number} seed */
    const about = (of, seed)=>Array.from({ length: 20 },
        (_, k)=>of * (1 + ((k * 7 + seed) % 11 - 5) / 500));
    const reference = about(100, 1);
    /** @param {number} by */
    const beside = by=>reference.map((ns, k)=>ns * by * (k % 2 === 0 ? 0.99 : 1.01));
    const control = beside(1);
    assert.equal(judge({ now: about(120, 2), reference, control }).verdict, 'slower');
    assert.equal(judge({ now: about(120, 2), reference, control: beside(1.002) }).verdict,
        'slower', 'a hair is not a machine that moved');
    assert.equal(judge({ now: about(101, 2), reference, control }).verdict, 'ok');
    assert.equal(judge({ now: about(80, 2), reference, control }).verdict, 'ok');
    assert.equal(judge({ now: about(120, 2), reference, control: beside(1.08) }).verdict,
        'unjudged');
    // Slower at the median and the interval not all past it: no verdict of slower.
    const spread = reference.map((ns, k)=>ns * (k % 2 === 0 ? 0.95 : 1.15));
    assert.equal(judge({ now: spread, reference, control }).verdict, 'ok');
    assert.deepEqual(weigh(spread, reference), weigh(spread, reference), 'the same each time');
    assert.equal(median([3, 1, 2, 10]), 2.5);
});
