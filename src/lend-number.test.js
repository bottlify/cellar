/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from './test.fixture.js';

test('a lend\'s number read makes no number of its own where nothing is inlined, as in a caller'
    + ' too large for it: a graphics worker\'s', ()=>{
    // Its bound was made at each read, past what V8 keeps in a word: 16 bytes a call.
    const bytes = execFileSync(process.execPath, ['--no-turbo-inlining', '--no-maglev-inlining',
        fileURLToPath(new URL('./lend-number.fixture.js', import.meta.url))],
    { encoding: 'utf8' });
    assert.ok(Number(bytes) < 16, `${bytes.trim()} bytes a lend read`);
});
