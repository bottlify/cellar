/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Frames on bodies of the cache across threads: a body a worker's frames were mapped
 * onto stays held by the space after the worker ends - its mapping is the space's,
 * not the thread's - and the space's end on another opening lets it go.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { Worker } from 'node:worker_threads';
import { createChannel } from './channel.js';
import { FRAME_BYTES as F, placeOf } from './frame-table.js';
import { closeTable, keeperFile, memoryFor, openSpace, readByte } from './frames.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { openKeeper } from './keeper.js';
import { createReader } from './reader.js';
import { pageArena } from './pages.js';
import { answerKeeper, serveKeeperChannel } from './remote.js';

const fixture = new URL('./frames-lent.worker.fixture.js', import.meta.url);

test('a worker that mapped frames onto a body ends: the space still maps and holds it, gone'
    + ' repairs nothing of it, and the space\'s end on another opening lets it go', async()=>{
    const frames = 8;
    const ram = 48;
    const memory = memoryFor(frames, ram);
    const { pages, table } = openSpace(memory, frames, ram, null);
    const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 20,
        disk: memoryDisk(), memory: pageArena(memory, pages) });
    await keeper.ready();
    const reader = createReader({ shared: keeper.shared, keeper: keeper.calls });
    const here = openSpace(memory, frames, ram, keeperFile(keeper), { cache: reader });
    closeTable(table);
    const file = Uint8Array.from({ length: 2 * F }, (_, at)=>(at * 5 + 1) & 255);
    assert.equal(reader.put('file', file), true);
    assert.ok(reader.put('other', file));
    const channel = createChannel({ slots: 4, slotBytes: 256 });
    const server = serveKeeperChannel(channel, answerKeeper({ keeper, pages: memory }));
    try
    {
        const worker = new Worker(fixture, { workerData: { memory, frames, ram, channel,
            shared: keeper.shared } });
        const said = await new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        });
        assert.deepEqual(said.bytes, [file[3], file[F + 3]]);
        assert.equal(said.lentNow, 2);
        await worker.terminate();
        assert.equal(typeof said.hold, 'number');
        assert.equal(keeper.figures().entered, 2);
        reader.unlend(said.hold);
        assert.equal(reader.figures().unlent, 1);
        assert.equal(keeper.coolNow('other'), true);
        assert.equal(here.space.gone(said.opening), 0, 'nothing of the thread\'s to repair');
        assert.equal(here.space.figures().lentNow, 2, 'still mapped: the space\'s');
        assert.equal(keeper.figures().entered, 1, 'and held');
        assert.equal(readByte(memory, here.table, here.space, F + 4), file[F + 4]);
        assert.equal(placeOf(here.table, 0) % F, 0);
        assert.equal(here.space.close({ end: true }), true);
        assert.equal(keeper.figures().entered, 0, 'the end let it go');
        assert.equal(keeper.coolNow('file'), true);
    }
    finally
    {
        server.close();
        await server.ended;
        keeper.close();
    }
});
