/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run closed and dropped leaves nothing of its memory in this package's modules: a page that
 * starts a second program would hold the first one's memory beside it.
 */

import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { bodyOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import * as cellar from './index.js';
import * as advanced from './advanced.js';
import { bodySum } from './body-sum.js';
import { test } from './test.fixture.js';

setFlagsFromString('--expose-gc');
const gc = /** @type {() => void} */ (runInNewContext('gc'));
const F = cellar.FRAME_BYTES;
const MIB = 1 << 20;

/** @typedef {Awaited<ReturnType<typeof cellar.createMemory>>} Run */

/** What a run's memory is used through, each path alone, so that a leak names its own. */
const PATHS = {
    async copyWithinRun(/** @type {Run} */ run){
        const at = run.place(8192);
        const before = new Uint8Array(run.memory.buffer, at, 4096);
        run.memory.grow(1);
        const now = new Uint8Array(run.memory.buffer, at + 4096, 4096);
        assert.ok(cellar.copyWithinRun(now, 0, before, 0, 4096));
        assert.ok(cellar.copyWithinRun(now, 0, now, 64, 64));
    },
    async zeroSumAndText(/** @type {Run} */ run){
        const bytes = new Uint8Array(run.memory.buffer, run.place(8192), 8192);
        cellar.zero(bytes, 0, 8192);
        cellar.zero(run.memory.buffer, bytes.byteOffset, 64);
        bodySum(bytes);
        bytes.set([0xd0, 0x96, 65]);
        assert.equal(advanced.textOf(bytes.subarray(0, 3)), 'ЖA');
    },
    async codec(/** @type {Run} */ run){
        const bytes = new Uint8Array(run.memory.buffer, run.place(4096), 4096);
        const value = { a: [1, 2.5, 'text', new Uint8Array(100)] };
        const length = advanced.encodeInto(value, bytes, 0, 4096);
        assert.deepEqual(advanced.decodeValue(bytes.subarray(0, length)), value);
        assert.equal(advanced.encodeInto(value, bytes, 0, 8), -1);
        assert.throws(()=>advanced.encodeInto(()=>{}, bytes, 0, 4096));
        assert.throws(()=>advanced.decodeValue(bytes.subarray(0, 5)));
    },
    async waits(/** @type {Run} */ run){
        const at = run.place(cellar.doorbellBytes());
        const words = new Int32Array(run.memory.buffer, run.place(64), 16);
        const placed = cellar.createDoorbell({ memory: run.memory, at });
        const bell = cellar.openDoorbell(placed);
        assert.equal(advanced.waitFor(words, 0, 0, 1, 1), 'timed-out');
        assert.equal(await advanced.waitForAsync(words, 0, 0, 1, 1), 'timed-out');
        const woken = advanced.waitForAsync(words, 0, 0, 1);
        Atomics.store(words, 0, 1);
        advanced.wake(words, 0, 1);
        assert.equal(await woken, 'woke');
        const seen = bell.seen();
        const rung = bell.waitAsync(seen, 1000);
        bell.ring();
        await rung;
        const stop = cellar.serveWhileWaiting(()=>{
            words[2]++;
        }, { bell: placed });
        bell.wait(bell.seen(), 2);
        stop();
    },
    async link(/** @type {Run} */ run){
        const memory = cellar.createLinkMemory({ memory: run.memory,
            at: run.place(cellar.linkBytes()) });
        const a = cellar.openLink(memory.a, { t: { add: (/** @type {number} */ x)=>x + 1,
            bytes: (/** @type {Uint8Array} */ x)=>x.length } });
        const b = cellar.openLink(memory.b, {});
        assert.equal(b.ask('t', 'add', [1]), 2);
        assert.equal(b.ask('t', 'bytes', [new Uint8Array(new Uint8Array(run.memory.buffer,
            run.place(4096), 4096))]), 4096);
        const answer = b.call('t', 'add', [2]);
        a.pump();
        b.pump();
        await answer;
        a.close();
        b.close();
    },
    async cache(/** @type {Run} */ run){
        const keeper = await run.openKeeper({ disk: memoryDisk(), hotMost: { 'b/': 100_000 } });
        await keeper.ready();
        const reader = run.reader({ ...keeper.calls });
        for (let n = 0; n < 50; n++)
        {
            assert.ok(reader.put(`b/${n}`, bodyOf(4000, n)));
        }
        while (keeper.savePart() === null);
        while (keeper.sweepPart());
        assert.deepEqual(reader.with('b/3', body=>body.slice(), { wait: true }), bodyOf(4000, 3));
        keeper.close();
    },
    async frames(/** @type {Run} */ run){
        const nullFrame = run.place(F);
        const table = new Uint32Array(run.memory.buffer, run.place(32 * 4), 32);
        for (let frame = 0; frame < 32; frame++)
        {
            cellar.mapFrame(table, nullFrame, frame, -1);
        }
        const quiet = cellar.openQuiet({ memory: run.memory, slots: 8, identity: run.identity,
            at: run.place(cellar.quietBytes({ slots: 8 })) });
        const kept = new Map();
        const space = cellar.openFrames({ memory: run.memory, table, nullFrame, pages: run.pages,
            quiet, at: run.place(cellar.framesBytes({ count: 32, pageCount: run.pages.count })),
            pageFile: {
                evict: (name, view)=>{
                    kept.set(name, view.slice());
                    return true;
                },
                restore: (name, view)=>{
                    view.set(kept.get(name));
                    return true;
                },
                drop: name=>kept.delete(name),
            } });
        assert.equal(space.map(0, 4 * F), 'ok');
        space.evictNow(0, F);
        space.settle();
        assert.equal(space.fault(0), 'ok');
        space.close();
    },
    async spansAndStamps(/** @type {Run} */ run){
        const at = run.place(cellar.spansBytes({ bytes: 65536 }));
        const spans = cellar.openSpans(cellar.createSpansMemory({ bytes: 65536, at,
            memory: run.memory }), { identity: run.identity });
        spans.place(100);
        advanced.createStamps(run);
    },
};

/** @param {(run: Run) => Promise<void>} path */
const used = async path=>{
    const run = await cellar.createMemory({ memory: { hot: 16 * MIB, limit: 32 * MIB } });
    const { memory } = run;
    await path(run);
    run.close();
    return [new WeakRef(memory), new WeakRef(memory.buffer)];
};

for (const [name, path] of Object.entries(PATHS))
{
    test(`a run closed and dropped is collected, its memory used through: ${name}`, async()=>{
        const held = await used(path);
        for (let turn = 0; turn < 20 && held.some(one=>one.deref() !== undefined); turn++)
        {
            await new Promise(resolve=>setImmediate(resolve));
            gc();
        }
        assert.deepEqual(held.map(one=>one.deref() === undefined), [true, true],
            'its memory, its buffer');
    });
}
