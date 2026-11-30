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

import { spawnSync } from 'node:child_process';

const env = { ...process.env, CELLAR_MEMORY: 'host' };
for (const [timeout, files] of [['60000', 'src/**/*.test.js'], ['600000', 'src/**/*.itest.js']])
{
    const run = spawnSync(process.execPath, ['--test', `--test-timeout=${timeout}`, files],
        { env, stdio: 'inherit' });
    if (run.status !== 0)
    {
        console.error(`memory gate: ${files} failed over a host's memory`);
        process.exit(1);
    }
}
console.log('memory gate: every suite passed over a host\'s memory');
