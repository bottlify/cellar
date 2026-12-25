/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A space whose head lies past the buffer the memory's first views share: every view the frames
 * keep reaches the words it is read for, wherever the space was placed.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { bufferReaching } from './bytes.js';
import { closeTable } from './frames-space.fixture.js';
import { framesBytes, openFrames } from './frames.js';
import { createMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';

const F = 65536;

test('a space placed past the memory\'s first buffer maps, faults, waits and unmaps as any',
    async()=>{
        const run = await createMemory({ memory: { hot: 96 << 20 }, threads: 4 });
        run.place(F);
        const short = bufferReaching(run.memory, 0).byteLength;
        // The memory grows by what another process or the cache takes, and what is given back
        // of it lies below: the frames' state pages go there.
        const low = run.place(60 << 20);
        const count = 2048;
        const tableAt = run.place(count * 4 + (2 << 20));
        const table = new Uint32Array(bufferReaching(run.memory, tableAt + count * 4), tableAt,
            count);
        closeTable(table);
        const quiet = openQuiet({ memory: run.memory, slots: 8, identity: run.identity,
            at: run.place(quietBytes({ slots: 8 })) });
        const bytes = framesBytes({ count, pageCount: run.pages.count });
        const at = run.place(bytes + (1 << 20));
        assert.ok(at > short, `a head at ${at}, the first buffer of ${short}`);
        const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages,
            quiet, pageFile: null, at });
        run.give(low);
        assert.equal(space.map(0, 16 * F), 'ok');
        space.unmap(0, 16 * F);
        assert.equal(space.map(0, 16 * F), 'ok');
        assert.equal(space.close({ end: true }), true);
        run.close();
    });
