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
import { CLAIMED, COLD, F_HELD, F_ONLY_COPY, F_ON_DISK, HOT, H_COUNT, RETIRED, RETIRED_WRITING,
    R_FLAGS, R_LENGTH, R_SEGMENT, R_STATE,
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

/** Only copies in memory alone: their bytes, and the most they are rounded up by. @param {any} keeper */
const aloneWalked = keeper=>{
    const index = viewIndex(keeper.shared);
    const alone = { bytes: 0, over: 0 };
    for (let id = 0; id < Atomics.load(index.header, H_COUNT); id++)
    {
        const view = index.cover(id);
        const at = index.at(id);
        if (view[at + R_SEGMENT] >= 0
            && (view[at + R_FLAGS] & (F_ONLY_COPY | F_ON_DISK | F_HELD)) === F_ONLY_COPY)
        {
            const length = view[at + R_LENGTH];
            alone.bytes += length;
            alone.over += length > 4096 ? 65536 : 512;
        }
    }
    return alone;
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
    const alone = aloneWalked(keeper);
    const over = keeper.figures().aloneBytes - alone.bytes;
    assert.ok(over >= 0 && over <= alone.over, `${said}: ${over} over, ${alone.over} at most`);
    for (const [prefix, alike] of Object.entries(prefixes))
    {
        assert.deepEqual(keeper.under(prefix), keeper.under(alike), `${said}: ${prefix}`);
    }
    return all;
};
