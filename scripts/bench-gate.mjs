/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The speed gate: every workload of `bench-workloads.mjs` on this tree and on the last release,
 * the commit `bench/reference.json` names. A number of nanoseconds is the machine's; which tree
 * is slower on it is the code's. So one workload at a time, a fresh process a value, the trees by
 * turns within seconds, their order changing each round - and the reference twice, the second as
 * the control: where it differs from itself the machine moved, and nothing is judged.
 *
 * A first look of `LOOK` rounds; a workload whose median ratio is past `SLOWER` there is measured
 * afresh, `AGAIN` rounds, and where all of the interval is past it (`bench-judge.mjs`), as many
 * once more: slower only where that says so too. One slower fails the gate. One that fails or is
 * not there on the reference is said not judged, by name, and never passed; one that fails on
 * this tree fails the gate.
 *
 * Every value goes to a file with the commits and the machine. The gate runs on a quiet machine,
 * by itself: not on CI's shared runners, whose neighbours it would measure.
 *
 *   node scripts/bench-gate.mjs [--against COMMIT] [--out FILE] [WORKLOAD ...]
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SLOWER, judge, median, weigh } from './bench-judge.mjs';

const here = fileURLToPath(new URL('..', import.meta.url));
const LOOK = 7;
const AGAIN = 20;

const rows = process.argv.slice(2);
/** @param {string} name @param {string} otherwise */
const option = (name, otherwise)=>{
    const at = rows.indexOf(name);
    return at < 0 ? otherwise : rows.splice(at, 2)[1];
};
const named = JSON.parse(readFileSync(join(here, 'bench/reference.json'), 'utf8'));
const against = option('--against', named.commit);
const out = option('--out', join(tmpdir(), `cellar-speed-${process.pid}.jsonl`));

const workloads = join(here, 'scripts/bench-workloads.mjs');
/** @param {string} commit */
const treeOf = commit=>{
    const tree = mkdtempSync(join(tmpdir(), 'cellar-reference-'));
    execFileSync('tar', ['-x', '-C', tree], { input: execFileSync('git',
        ['-C', here, 'archive', commit, 'src'], { maxBuffer: 256 << 20 }) });
    return tree;
};
/** @param {string[]} args */
const git = args=>execFileSync('git', ['-C', here, ...args], { encoding: 'utf8' }).trim();

let reference = '';
let control = '';
try
{
    reference = treeOf(against);
    control = treeOf(against);
}
catch (e){
    // No reference to weigh against is no answer, not a pass.
    console.error(`speed gate: not measured - the reference ${against} could not be read: ${e}`);
    process.exit(1);
}
const arms = { now: here, reference, control };

/**
 * One value of `row` on `tree`: its time, null where the tree has no such primitive, or why it
 * failed.
 *
 * @param {string} tree @param {string} row @returns {number | null | string}
 */
const valueOf = (tree, row)=>{
    const { status, stdout, stderr } = spawnSync(process.execPath, [workloads, tree, row],
        { encoding: 'utf8' });
    if (status !== 0)
    {
        return stderr.split('\n').find(line=>/Error/.test(line))?.trim() ?? `exit ${status}`;
    }
    const ns = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}')[row];
    return ns === undefined ? null : ns > 0 && Number.isFinite(ns) ? ns : `${ns} is no time`;
};

/**
 * `count` rounds of `row`, or why it is not measured.
 *
 * @param {string} row @param {number} count @param {string} stage
 * @returns {import('./bench-judge.mjs').Rounds | { why: string, broken: boolean }}
 */
const roundsOf = (row, count, stage)=>{
    /** @type {import('./bench-judge.mjs').Rounds} */
    const got = { now: [], reference: [], control: [] };
    const names = /** @type {(keyof typeof arms)[]} */ (Object.keys(arms));
    for (let round = 0; round < count; round++)
    {
        const order = names.map((_, k)=>names[(k + round) % names.length]);
        for (const arm of round % 2 === 1 ? order.reverse() : order)
        {
            const ns = valueOf(arms[arm], row);
            if (typeof ns !== 'number')
            {
                return { broken: arm === 'now' && ns !== null, why: ns === null
                    ? `not ${arm === 'now' ? 'here' : 'in the reference'}`
                    : `fails ${arm === 'now' ? 'here' : 'on the reference'}: ${ns}` };
            }
            got[arm].push(ns);
            appendFileSync(out, `${JSON.stringify({ row, stage, round, arm, ns })}\n`);
        }
    }
    return got;
};

/** @param {{ ratio: number, low: number, high: number }} weighed */
const said = ({ ratio, low, high })=>`${ratio.toFixed(3)} (${low.toFixed(2)}-${high.toFixed(2)})`;

try
{
    appendFileSync(out, `${JSON.stringify({ commit: git(['rev-parse', 'HEAD']),
        changed: git(['status', '--porcelain', '-uno']) !== '',
        against: git(['rev-parse', against]),
        node: process.version, cpu: cpus()[0]?.model, cores: cpus().length,
        at: new Date().toISOString() })}\n`);
    const all = JSON.parse(execFileSync(process.execPath, [workloads, here, '--list'],
        { encoding: 'utf8' }));
    const unknown = rows.filter(row=>!all.includes(row));
    if (unknown.length > 0)
    {
        throw new Error(`speed gate: no workload ${unknown.join(', ')}`);
    }
    console.log(`speed gate: this tree against ${against}, every value in ${out}`);
    /** @type {string[]} */
    const slower = [];
    /** @type {string[]} */
    const unjudged = [];
    /** @type {string[]} */
    const broken = [];
    const asked = rows.length > 0 ? rows : all;
    for (const row of asked)
    {
        let rounds = roundsOf(row, LOOK, 'look');
        let verdict = 'ok';
        let figures = '';
        // Two stages past the look, each of fresh rounds and the second only for one slower.
        for (const stage of ['again', 'once more'])
        {
            if ('why' in rounds || (stage === 'again'
                ? weigh(rounds.now, rounds.reference).ratio <= SLOWER : verdict !== 'slower'))
            {
                break;
            }
            rounds = roundsOf(row, AGAIN, stage);
            if (!('why' in rounds))
            {
                const judged = judge(rounds);
                verdict = judged.verdict;
                figures = `${said(judged)}, the reference against itself ${said(judged.control)}`;
            }
        }
        if ('why' in rounds)
        {
            (rounds.broken ? broken : unjudged).push(row);
            console.log(`  ${row.padEnd(34)} ${rounds.broken ? 'BROKEN' : 'not judged'}:`
                + ` ${rounds.why}`);
            continue;
        }
        verdict === 'slower' && slower.push(row);
        verdict === 'unjudged' && unjudged.push(row);
        const word = { slower: 'SLOWER', unjudged: 'not judged: the machine moved', ok: 'ok' };
        console.log(`  ${row.padEnd(34)} ${median(rounds.now).toFixed(1).padStart(10)} ns  ${
            figures || weigh(rounds.now, rounds.reference).ratio.toFixed(3)}  ${
            word[/** @type {keyof typeof word} */ (verdict)]}`);
    }
    if (unjudged.length > 0)
    {
        console.log(`speed gate: not judged: ${unjudged.join(', ')}`);
    }
    if (broken.length + slower.length > 0)
    {
        broken.length > 0 && console.error(`speed gate: fail here: ${broken.join(', ')}`);
        slower.length > 0 && console.error(`speed gate: slower than ${against}: ${
            slower.join(', ')}`);
        process.exitCode = 1;
    }
    else
    {
        console.log(`speed gate: none slower than ${against}, ${asked.length - unjudged.length} of`
            + ` ${asked.length} judged`);
    }
}
finally
{
    rmSync(reference, { recursive: true, force: true });
    rmSync(control, { recursive: true, force: true });
}
