/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The lint rule `style/no-loop-closure` (eslint-rules.mjs) refuses a function made
 * inside a loop of the library's source - each turn makes it, and V8 keeps the
 * loop's bindings it captures in a context made each turn, its branch taken or
 * not - and passes one made once, a loop's iterable and a loop said cold: the
 * reach of a page reached that paid 20 ns a call for a closure it never made was
 * the first.
 */

import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { test } from './test.fixture.js';

/** The repository's own lint, its configuration as `npm run lint` reads it. */
const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });

/** The rule's reports on `code`, linted as `file`. @param {string} code @param {string} file */
const reports = async(code, file = 'src/loop-closure.js')=>(await eslint.lintText(code,
    { filePath: file })).flatMap(result=>result.messages)
    .filter(message=>message.ruleId === 'style/no-loop-closure').length;

test('a closure in a loop\'s body or test is refused, as the reach of a page reached made one',
    async()=>{
        for (const code of [
            // The reach before its charge went apart (src/memory.js).
            `export const reach = (first, end, pages)=>{
                for (let page = first; page < end; page++)
                {
                    if (!pages.charged(page))
                    {
                        pages.withRoom(1, ()=>pages.charge(page), ()=>\`no room for \${page}\`);
                    }
                }
            };`,
            'export const f = list=>{\n    for (const x of list)\n    {\n        g(()=>x);\n'
                + '    }\n};',
            'export const f = ()=>{\n    while (h(function(){\n        return 1;\n    }))\n'
                + '    {\n    }\n};',
            'export const f = ()=>{\n    do\n    {\n        g(x=>x);\n    }\n'
                + '    while (h());\n};',
            // A function declared in the body is made each turn as an expression is.
            'export const f = list=>{\n    for (const x of list)\n    {\n'
                + '        function take(){\n            return x;\n        }\n        g(take);\n'
                + '    }\n};',
        ])
        {
            assert.ok(await reports(code) > 0, code);
        }
    });

test('a closure made once, in a loop\'s iterable or init, or in a loop said cold passes; tests'
    + ' are not refused', async()=>{
    for (const code of [
        'const take = x=>x;\nexport const f = list=>{\n    for (const x of list)\n    {\n'
            + '        take(x);\n    }\n};',
        'export const f = list=>{\n    for (const x of list.map(y=>y + 1))\n    {\n        g(x);\n'
            + '    }\n};',
        'export const f = n=>{\n    for (let k = n.find(y=>y); k < 9; k++)\n    {\n        g(k);\n'
            + '    }\n};',
        'export const f = list=>{\n    for (const x of list)\n    {\n'
            + '        // cold loop: a repair, once a thread\n        g(()=>x);\n    }\n};',
    ])
    {
        assert.equal(await reports(code), 0, code);
    }
    assert.equal(await reports('for (const x of []) {\n    g(()=>x);\n}\n',
        'src/loop-closure.test.js'), 0);
});
