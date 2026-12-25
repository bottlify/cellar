/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A lending in a run whose RAM is full: a claim's copy has its room in the stash whoever holds the
 * RAM, and waits for nobody - the thread that claims may be the only one that could give a page.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { frameAt, mapFrame } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';
import { createMemory, openMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';

const KIB = 1024;
const MIB = 1 << 20;
const F = 65536;
const HOT = 64 * MIB;
const FRAMES = 2048;

/** A run with a lending in it, and 24 lends of 256 KiB claimed there. @param {boolean} filed */
const opened = async filed=>{
    const run = await createMemory({ memory: { hot: HOT, limit: filed ? 3 * HOT : HOT },
        threads: 4, diskRoom: filed ? 16 * HOT : 0 });
    const from = run.place(256 * KIB);
    const at = run.place(lendingBytes({ slots: 256 }));
    const lending = createLendingMemory({ memory: run.memory, at, slots: 256 });
    const lender = openLender(lending, {}, { identity: run.identity, waitLimitMs: 300 });
    const other = openMemory(run.memory);
    const borrower = openBorrower(lending, {}, { identity: other.identity });
    return { run, claims(){
        assert.ok(run.pages.free() < 16, 'the RAM is full');
        const bytes = new Uint8Array(run.memory.buffer, from, 256 * KIB);
        const lends = [];
        for (let n = 1; n <= 24; n++)
        {
            bytes.fill(n);
            lends.push(lender.lend(from, bytes.length));
            lender.claim(from, bytes.length);
        }
        assert.equal(lender.figures().waited, 0);
        const into = new Uint8Array(bytes.length);
        lends.forEach((lend, n)=>{
            assert.equal(borrower.copyInto(lend, into), true);
            assert.ok(into.every(byte=>byte === n + 1), `lend ${n}`);
        });
    } };
};

test('the RAM full of pages another holds: no claim waits', async()=>{
    const l = await opened(false);
    for (let one = l.run.pages.take(); one !== null; one = l.run.pages.take())
    {
        l.run.pages.placed(one.page);
    }
    l.claims();
    l.run.close();
});

for (const filed of [true, false])
{
    test(`the RAM full of the claiming thread's own frames, ${filed ? 'with a' : 'no'} page file:`
        + ' no claim waits', async()=>{
        const l = await opened(filed);
        const { run } = l;
        const keeper = await run.openKeeper({ segmentBytes: 4 * MIB,
            disk: filed ? memoryDisk() : null, diskBytes: 8 * HOT });
        await keeper.ready();
        const nullFrame = run.place(F);
        const tableAt = run.place(FRAMES * 4);
        const quietAt = run.place(quietBytes({ slots: 8 }));
        const at = run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count }));
        const table = new Uint32Array(run.memory.buffer, tableAt, FRAMES);
        for (let frame = 0; frame < FRAMES; frame++)
        {
            mapFrame(table, nullFrame, frame, -1);
        }
        const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, at,
            quiet: openQuiet({ memory: run.memory, at: quietAt, slots: 8,
                identity: run.identity }),
            pageFile: filed ? await keeper.openPageFile() : null });
        let mapped = 0;
        for (let answer = 'ok'; mapped < 1300 && answer === 'ok'; mapped++)
        {
            answer = '';
            for (let tries = 0; tries < 20 && answer !== 'ok'; tries++)
            {
                answer = space.map(mapped * F, F);
                answer === 'ok' || space.settle();
            }
            if (answer === 'ok')
            {
                new Uint8Array(run.memory.buffer, frameAt(table, mapped), F)[0] = 1;
            }
        }
        l.claims();
        run.close();
    });
}
