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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cutJournals, mutantCases, mutants } from './ordering.cases.fixture.js';

const journal = readFileSync(new URL('./journal.js', import.meta.url), 'utf8');

test('every mutant cuts lines standing once in journal.js and names a journal case with a'
    + ' matched control', ()=>{
    const { cuts, errors } = cutJournals(journal);
    assert.deepEqual(errors, []);
    assert.equal(new Set(cuts).size, mutants.length, 'each mutant a journal of its own');
    assert.ok(cuts.every(cut=>cut !== journal));
    for (const name of Object.keys(mutantCases))
    {
        assert.ok(mutants.some(mutant=>mutant.case === name && mutant.required),
            `${name}: a required mutant`);
    }
});

test('a mutant naming no journal case is a configuration error said before any race', ()=>{
    mutants.push({ name: 'misnamed', case: 'no such case', cut: ['reader'], required: true });
    try
    {
        assert.deepEqual(cutJournals(journal).errors, ['ordering mutants: misnamed: its case'
            + ' "no such case" is not a journal case with a matched control']);
    }
    finally
    {
        mutants.pop();
    }
});
