/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a put costs a cache at its budget in a run's memory with no stretch of pages left for
 * another segment: a body gone, and neither a walk over all the pages to be refused one again,
 * nor pages given back for a budget nothing can use.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { createMemory } from './memory.js';

const MIB = 1 << 20;

for (const cacheFloor of [0, 4 * MIB])
{
    test('a put into a full cache asks for no segment it was just refused, and gives no page back'
        + ` to take it again (floor ${cacheFloor})`, async()=>{
        const run = await createMemory({ memory: { hot: 90 * MIB, limit: 180 * MIB,
            cacheFloor, initial: cacheFloor * 8 }, threads: 4 });
        // A clock that stands: all of it within one tick.
        const keeper = await run.openKeeper({ segmentBytes: 16 * MIB, budget: 64 * MIB, disk: null,
            now: ()=>1000 });
        const reader = run.reader({ ...keeper.calls });
        const body = new Uint8Array(300_000);
        let n = 0;
        const put = (/** @type {number} */ times)=>{
            for (const end = n + times; n < end; n++)
            {
                assert.ok(reader.put(`body/${n}`, body), `body ${n}`);
            }
        };
        put(600);
        const { segmentFailures, recalled, hot } = keeper.figures();
        put(300);
        const after = keeper.figures();
        assert.ok(after.segmentFailures - segmentFailures <= 3,
            `${after.segmentFailures - segmentFailures} segments refused for 300 bodies`);
        assert.ok(after.recalled - recalled < 300,
            `${after.recalled - recalled} pages taken again for 300 bodies`);
        assert.ok(after.hot >= hot * 0.95, `${after.hot} bodies held, ${hot} before`);
        run.close();
    });
}
