/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every unit and integration suite again, each keeper a test opens without
 * a memory of its own given a host's (`src/memory.fixture.js`): its ranges
 * placed by a kernel not the arena's, from the top down, the memory's first
 * range the host's. A keeper that read a place from anything but the memory
 * and the root it was handed fails here.
 *
 *   node scripts/memory-gate.mjs
 */

import { named, runTests, sayFailed } from './run-tests.mjs';

const env = { ...process.env, CELLAR_MEMORY: 'host' };
// Each test has its own limit (`src/test.fixture.js`); a runner's would cap a file's too.
for (const files of ['src/**/*.test.js', 'src/**/*.itest.js'])
{
    const { ok, failed } = await runTests(files, env);
    if (!ok)
    {
        // What failed, by name, last: a summary alone says nothing to find.
        sayFailed(`memory gate: ${files} failed over a host's memory`, named(failed));
        process.exit(1);
    }
}
console.log('memory gate: every suite passed over a host\'s memory');
