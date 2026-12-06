/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Runs `node --test` over the files a pattern names, its TAP passed on as it
 * comes, and ends on what failed: every `not ok` line, the test it names and
 * where, so a failure always says what failed, however long the run before it.
 *
 *   node scripts/run-tests.mjs <pattern> [more node --test arguments]
 *
 * Exits as the run did. The memory gate runs the suites through it.
 */

import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/**
 * Runs the tests of `pattern` with `env`: whether they passed, and the `not ok` lines.
 *
 * @param {string} pattern @param {NodeJS.ProcessEnv} [env] @param {string[]} [more]
 * @returns {Promise<{ ok: boolean, failed: string[] }>}
 */
export function runTests(pattern, env = process.env, more = []){
    return new Promise((resolve, reject)=>{
        const child = spawn(process.execPath, ['--test', '--test-reporter=tap', ...more, pattern],
            { env, stdio: ['ignore', 'pipe', 'inherit'] });
        /** @type {string[]} */
        const failed = [];
        let rest = '';
        child.stdout.on('data', chunk=>{
            process.stdout.write(chunk);
            const lines = (rest + chunk).split('\n');
            rest = /** @type {string} */ (lines.pop());
            for (const line of lines)
            {
                if (/^\s*not ok \d+ - /.test(line))
                {
                    failed.push(line.trim());
                }
            }
        });
        child.on('error', reject);
        child.on('close', code=>resolve({ ok: code === 0, failed }));
    });
}

/** What failed, said last. @param {string} what @param {string[]} failed */
export const sayFailed = (what, failed)=>{
    console.error(`${what}: ${failed.length} failed`);
    for (const line of failed)
    {
        console.error(`  ${line}`);
    }
};

/** What failed, or why nothing is named. @param {string[]} failed */
export const named = failed=>(failed.length > 0 ? failed
    : ['(no test said not ok: the run itself failed)']);

if (import.meta.url === pathToFileURL(process.argv[1]).href)
{
    const [pattern, ...more] = process.argv.slice(2);
    const { ok, failed } = await runTests(pattern, process.env, more);
    if (!ok)
    {
        sayFailed(pattern, named(failed));
        process.exit(1);
    }
}
