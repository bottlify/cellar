/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The lint rule `style/word-wrap` (eslint-rules.mjs) refuses the shapes that read
 * a count of a shared word wrong past 2^31 - a remainder of it, its bare
 * difference compared with 0, a doorbell's count beside a sentinel - and
 * passes their wrapping forms and a word said bounded: the clock's hand that
 * pointed before the RAM was the first.
 */

import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { test } from './test.fixture.js';

/** The repository's own lint, its configuration as `npm run lint` reads it. */
const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });

/** The rule's reports on `code`, linted as a file of src/. @param {string} code */
const reports = async code=>(await eslint.lintText(code, { filePath: 'src/word-wrap.js' }))
    .flatMap(result=>result.messages).filter(message=>message.ruleId === 'style/word-wrap')
    .map(message=>message.message);

test('a remainder of a word and a bare difference of one compared with 0 are refused; their'
    + ' wrapping forms and a word said bounded pass', async()=>{
    for (const code of [
        'const page = first + Atomics.add(words, 4, 1) % ram;',
        'const at = (Atomics.load(words, 0) + 1) % rows;',
        'const old = Atomics.load(words, 2) - pass >= 0;',
        'const old = 0 < pass - Atomics.exchange(words, 2, 0);',
    ])
    {
        assert.equal((await reports(code)).length, 1, code);
    }
    for (const code of [
        'const page = first + (Atomics.add(words, 4, 1) >>> 0) % ram;',
        'const old = ((Atomics.load(words, 2) - pass) | 0) >= 0;',
        'const at = Atomics.load(words, 0) & mask;',
        'const more = Atomics.load(words, 0) - 1 > count;',
        '// A bounded word: below rows.\nconst at = (Atomics.load(words, 0) + 1) % rows;',
    ])
    {
        assert.deepEqual(await reports(code), [], code);
    }
});

test('a doorbell\'s count, or a constant of one, beside -1 or tested by its sign is refused; its'
    + ' equality, a flag apart and a word said bounded pass', async()=>{
    for (const code of [
        'const seen = bell.seen();\nconst at = handled ? -1 : seen;',
        'const at = handled ? bell.seen() : -1;',
        'const seen = bell.seen();\nif (seen < 0) {}',
        'if (0 > bell.seen()) {}',
        'const seen = bell.seen();\nif (seen === -1) {}',
    ])
    {
        assert.equal((await reports(code)).length, 1, code);
    }
    for (const code of [
        'const seen = bell.seen();\nif (bell.seen() !== seen) {}',
        'const seen = bell.seen();\nconst handled = pump() > 0;\nif (handled) {}',
        'const at = found ? index : -1;\nif (at < 0) {}',
        'const owner = Atomics.load(words, 3);\nif (owner < 0) {}',
        'const seen = bell.seen();\n// A bounded word: rung twice at most.\n'
            + 'const at = done ? -1 : seen;',
    ])
    {
        assert.deepEqual(await reports(code), [], code);
    }
});
