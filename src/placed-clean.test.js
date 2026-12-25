/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A place is zeros whatever lay there: also where the keeper of the very thread that places moves
 * its bodies out of the way for it, and takes pages itself in the middle of the take.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { createMemory } from './memory.js';

const MIB = 1 << 20;

test('a place the keeper of this thread moves its bodies for is zeros, and the bodies are whole',
    async()=>{
        const run = await createMemory({ memory: { hot: 96 * MIB, window: 64 * MIB }, threads: 4,
            diskRoom: 0 });
        const keeper = await run.openKeeper({ segmentBytes: 2 * MIB, disk: null,
            coldAfterMs: 1e6 });
        const reader = run.reader({ ...keeper.calls });
        const size = 60_000;
        let moved = 0;
        for (let round = 0; round < 6; round++)
        {
            /** @type {number[]} */
            const kept = [];
            for (let n = 0; n < 500; n++)
            {
                reader.put(`${round}/${n}`, new Uint8Array(size).fill(1 + n % 250)) && kept.push(n);
            }
            // Every other one goes: holes no run fits, so bodies must move for one.
            kept.filter(n=>n % 2 === 1).forEach(n=>keeper.drop(`${round}/${n}`));
            const was = keeper.figures().moved;
            for (const bytes of [2 * MIB, 3 * MIB, MIB])
            {
                const at = run.place(bytes, { wait: true });
                const placed = new Uint8Array(run.memory.buffer, at, bytes);
                assert.ok(placed.every(byte=>byte === 0),
                    `round ${round}, ${bytes} bytes at ${at}`);
                placed.fill(0xee);
            }
            moved += (keeper.figures().moved ?? 0) - (was ?? 0);
            for (const n of kept)
            {
                reader.with(`${round}/${n}`, (/** @type {Uint8Array} */ body)=>assert.ok(
                    body.every(byte=>byte === 1 + n % 250), `${round}/${n}`));
            }
            keeper.release(`${round}/`);
        }
        assert.ok(moved > 0, 'bodies moved for them');
        await keeper.close();
        run.close();
    });
