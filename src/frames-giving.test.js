/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pages a program gave back that wait for the readers inside: free soon, and nobody's own till
 * then, so the commit limit is no lower for them. A program that takes and frees in a loop, with
 * no page file, waits for them and is never told no.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { closeTable } from './frames-space.fixture.js';
import { framesBytes, openFrames } from './frames.js';
import { createMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';

const F = 65536;

const bottle = async()=>{
    const run = await createMemory({ memory: { hot: 64 << 20 }, threads: 4 });
    run.place(F);
    const count = 2048;
    const table = new Uint32Array(run.memory.buffer, run.place(count * 4), count);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
        identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame: F, pages: run.pages, quiet,
        pageFile: null, at: run.place(framesBytes({ count, pageCount: run.pages.count })) });
    const slot = quiet.join();
    return { run, space, count, enter: ()=>quiet.enter(slot), leave: ()=>quiet.leave(slot) };
};

test('sixteen frames mapped and unmapped five hundred times inside a section, left as a map answers'
    + ' later: none is refused for good', async()=>{
    const { run, space, enter, leave } = await bottle();
    /** @type {Record<string, number>} */
    const said = { ok: 0, later: 0, failed: 0 };
    enter();
    for (let n = 0; n < 500; n++)
    {
        let answer = space.map(0, 16 * F);
        said[answer]++;
        if (answer === 'later')
        {
            leave();
            space.settle();
            enter();
            answer = space.map(0, 16 * F);
        }
        assert.equal(answer, 'ok', `round ${n}: ${JSON.stringify(said)}`);
        space.unmap(0, 16 * F);
    }
    assert.ok(said.later > 0, 'pages waited for');
    leave();
    run.close();
});

test('pages on their way back make the limit no higher than the pages there are: every frame'
    + ' promised beside them has its page once they came', async()=>{
    const { run, space, count, enter, leave } = await bottle();
    const give = 300;
    enter();
    assert.equal(space.map(0, give * F), 'ok');
    space.unmap(0, give * F);
    assert.equal(space.figures().giving, give);
    let at = give;
    while (at < count && space.map(at * F, F, { deferred: true }) === 'ok')
    {
        at++;
    }
    leave();
    space.settle();
    const promised = at - give;
    assert.ok(promised >= run.pages.free() - 2 && promised <= run.pages.free(),
        `${promised} promised, ${run.pages.free()} pages`);
    for (let frame = give; frame < at; frame++)
    {
        assert.equal(space.fault(frame), 'ok', `frame ${frame} of ${at}`);
    }
    run.close();
});
