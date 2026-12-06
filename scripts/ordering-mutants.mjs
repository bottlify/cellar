/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether the ordering gate can fail: the journal with its bracket taken
 * out, on each side and on both, each run under the journal's case it cuts
 * from. Every mutant is first proved to apply, on any machine. Only a machine
 * that moves plain accesses can kill one (ARM64; x86 lets every one
 * through), so off such a machine this says "not measured" and exits 0,
 * unless CELLAR_EXPECT_REORDERING=1 says the machine must answer. On one
 * that does, each case's matched control (its shape with no bracket) runs
 * first: a case whose control tears nothing has its mutants not measured; a
 * case whose control tears has them judged (`judgeMutant`).
 *
 *   node scripts/ordering-mutants.mjs
 *
 * The mutants, controls and bodies they run under are the ones
 * `scripts/browser-gate.mjs` runs in a browser (`ordering.cases.fixture.js`).
 */

import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cutJournals, judgeMutant, mutantCases, mutants } from '../src/ordering.cases.fixture.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mustMeasure = process.env.CELLAR_EXPECT_REORDERING === '1';

/**
 * Runs one export's case of `ordering.cases.fixture.js` in `src` in a child
 * process: its verdict, or a failing one saying why there is none (the child
 * threw, timed out or printed no verdict).
 *
 * @param {string} src @param {string} cases `orderingCases` or `mutantControls`
 * @param {string} name @param {number} ms
 * @returns {import('../src/verdict.fixture.js').Verdict}
 */
const gate = (src, cases, name, ms)=>{
    // Not --input-type=module: the case's workers would inherit it and refuse
    // their own files.
    const run = 'import(process.env.CASES).then(module=>'
        + ' module[process.env.EXPORT][process.env.NAME](Number(process.env.MS)))'
        + '.then(verdict=>{ console.log(JSON.stringify(verdict)); process.exit(0); });';
    const got = spawnSync(process.execPath, ['-e', run],
        { encoding: 'utf8', timeout: ms + 60_000, env: { ...process.env, EXPORT: cases, NAME: name,
            CASES: pathToFileURL(join(src, 'ordering.cases.fixture.js')).href,
            MS: String(ms) } });
    const last = got.stdout.trim().split('\n').at(-1) ?? '';
    if (got.status !== 0 || !last.startsWith('{'))
    {
        return { said: [], fail: `${got.error?.message ?? `exit ${got.status ?? got.signal}`}:`
            + ` ${(got.stderr || got.stdout).trim().slice(-2000)}` };
    }
    return JSON.parse(last);
};

const journal = readFileSync(join(root, 'src', 'journal.js'), 'utf8');
const { cuts, errors: cutWrong } = cutJournals(journal);
for (const wrong of cutWrong)
{
    console.log(`${wrong}: ERROR`);
}
if (cutWrong.length > 0)
{
    process.exit(1);
}

const general = spawnSync(process.execPath, ['--test', '--test-reporter=spec',
    '--test-name-pattern=this machine tears', join(root, 'src', 'ordering.itest.js')],
{ encoding: 'utf8',
    timeout: 120_000, env: { ...process.env, CELLAR_EXPECT_REORDERING: '' } });
if (/# not measured/.test(general.stdout))
{
    console.log('ordering mutants: not measured - this machine does not tear unbracketed copies');
    process.exit(mustMeasure ? 1 : 0);
}

// Each case's matched control first: its mutants are judged only where it
// tears here.
/** @type {Record<string, import('../src/verdict.fixture.js').Verdict>} */
const controls = {};
let failed = 0;
for (const [name, { ms }] of Object.entries(mutantCases))
{
    const control = gate(join(root, 'src'), 'mutantControls', name, ms);
    controls[name] = control;
    const wrong = control.fail
        ?? (control.torn === undefined ? 'it counted no torn copies' : undefined);
    console.log(`ordering mutants: matched control of "${name}": ${wrong === undefined
        ? control.said.join('; ') : `ERROR - ${wrong}`}`);
    failed += wrong === undefined ? 0 : 1;
}
let measured = 0;
for (const [n, mutant] of mutants.entries())
{
    const control = controls[mutant.case];
    if (control.fail !== undefined)
    {
        continue;
    }
    measured += (control.torn ?? 0) > 0 ? 1 : 0;
    const stage = mkdtempSync(join(os.tmpdir(), 'cellar-mutant-'));
    const src = join(stage, 'src');
    cpSync(join(root, 'src'), src, { recursive: true });
    writeFileSync(join(src, 'journal.js'), cuts[n]);
    const verdict = gate(src, 'orderingCases', mutant.case, mutantCases[mutant.case].ms);
    rmSync(stage, { recursive: true, force: true });
    const { fails, line } = judgeMutant(mutant, verdict, control);
    console.log(`ordering mutants: ${line}`);
    failed += fails ? 1 : 0;
}
// A machine said to move plain accesses that measures no case's mutants is a
// gate failing to see what it is for.
if (mustMeasure && measured === 0)
{
    console.log('ordering mutants: no case measured on a machine expected to reorder');
    failed++;
}
process.exit(failed === 0 ? 0 : 1);
