/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The ordering gate's configuration, on any machine: what its runners check
 * before a race (`scripts/ordering-mutants.mjs`, `scripts/browser-gate.mjs`),
 * held here by `npm test` too, so a mutant that cuts nothing or names no case
 * is found where no machine races it.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cutSources, fileOf, mutantCases, mutants } from './ordering.cases.fixture.js';

/** A source file of this tree. @param {string} file */
const read = file=>readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');

test('every mutant cuts lines standing once in its file and names a case with a matched'
    + ' control', ()=>{
    const { cuts, errors } = cutSources(read);
    assert.deepEqual(errors, []);
    assert.equal(new Set(cuts).size, mutants.length, 'each mutant a source of its own');
    assert.ok(cuts.every((cut, n)=>cut !== read(fileOf(mutants[n]))));
    for (const name of Object.keys(mutantCases))
    {
        assert.ok(mutants.some(mutant=>mutant.case === name && mutant.required),
            `${name}: a required mutant`);
    }
});

test('a mutant naming no case is a configuration error said before any race', ()=>{
    mutants.push({ name: 'misnamed', case: 'no such case', cut: ['reader'], required: true });
    try
    {
        assert.deepEqual(cutSources(read).errors, ['ordering mutants: misnamed: its case'
            + ' "no such case" is not a case with a matched control']);
    }
    finally
    {
        mutants.pop();
    }
});
