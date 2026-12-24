/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a keeper's count of its bodies is held against: every record of its index looked at, as
 * `figures()` and `under()` did before they counted.
 */

import assert from 'node:assert/strict';
import { CLAIMED, COLD, HOT, H_COUNT, RETIRED, RETIRED_WRITING, R_LENGTH, R_SEGMENT, R_STATE,
    WRITING, stateOf, viewIndex } from './shared.js';

/** @param {any} keeper */
export const walked = keeper=>{
    const index = viewIndex(keeper.shared);
    const all = { hot: 0, hotBytes: 0, cold: 0, coldBytes: 0, claiming: 0 };
    for (let id = 0; id < Atomics.load(index.header, H_COUNT); id++)
    {
        const view = index.cover(id);
        const at = index.at(id);
        const state = stateOf(Atomics.load(view, at + R_STATE));
        if (state === CLAIMED)
        {
            all.claiming++;
        }
        else if (state === COLD)
        {
            all.cold++;
            all.coldBytes += view[at + R_LENGTH];
        }
        else if ((state === HOT || state === WRITING || state === RETIRED
            || state === RETIRED_WRITING) && view[at + R_SEGMENT] >= 0)
        {
            all.hot++;
            all.hotBytes += view[at + R_LENGTH];
        }
    }
    return all;
};

/**
 * Every count of `keeper` against a walk: of all, and of each of `prefixes`, counted
 * (`countUnder`), against the walk `under` makes of the same names by `alike`, a longer or a
 * shorter prefix nobody counts.
 *
 * @param {any} keeper @param {Record<string, string>} prefixes  each with the one alike
 * @param {string} said
 */
export const agrees = (keeper, prefixes, said)=>{
    const all = walked(keeper);
    const { hot, hotBytes, cold, coldBytes, claiming, oldestClaimMs } = keeper.figures();
    assert.deepEqual({ hot, hotBytes, cold, coldBytes, claiming }, all, said);
    assert.equal(oldestClaimMs === null, claiming === 0, said);
    for (const [prefix, alike] of Object.entries(prefixes))
    {
        assert.deepEqual(keeper.under(prefix), keeper.under(alike), `${said}: ${prefix}`);
    }
    return all;
};
