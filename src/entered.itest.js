/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A worker holding bodies past its calls - two reads held until promises
 * that never settle, a keep - and inside a synchronous read, terminated, then
 * said gone: another thread's reader takes it out of the long holds, so those
 * bodies can be cooled; the synchronous read, which writes no entry, stays
 * counted, the bounded risk its speed is bought with.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { bodyOf, openTestKeeper } from './cache.fixture.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { createReader } from './reader.js';

const KIB = 1024;

test('a worker terminated holding bodies is taken out of its long holds when said gone',
    async()=>{
        const keeper = await openTestKeeper({ budget: 512 * KIB, segmentBytes: 64 * KIB,
            coldAfterMs: 1e9, readers: { places: 4, slots: 8 } });
        const count = 4;
        const table = new SharedArrayBuffer(identitiesBytes({ count }));
        const identities = openIdentities({ memory: table, at: 0, count });
        const reader = createReader({ shared: keeper.shared, identity: identities.join(),
            keeper: { ownThread: true, reserve: keeper.reserve, raise: name=>keeper.raise(name),
                raiseLater: ()=>{}, drop: name=>{
                    keeper.drop(name);
                } } });
        for (const name of ['held/1', 'held/2', 'kept', 'read'])
        {
            assert.equal(reader.put(name, bodyOf(2000, name.length)), true, name);
        }
        const control = new SharedArrayBuffer(8);
        const worker = new Worker(new URL('./entered.worker.fixture.js', import.meta.url),
            { workerData: { shared: keeper.shared, table, count, control } });
        const joined = new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        });
        const { id } = /** @type {{ id: number }} */ (await joined);
        const inside = new Int32Array(control);
        while (Atomics.load(inside, 0) === 0)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        assert.equal(keeper.figures().entered, 4, 'two held, one kept, one read');
        await worker.terminate();
        assert.equal(keeper.coolNow('kept'), false, 'kept by a thread not said gone yet');
        identities.gone(id);
        const figures = keeper.figures();
        assert.equal(figures.entriesTakenOut, 3);
        assert.equal(figures.entriesUndecided, 0);
        assert.equal(figures.entered, 1, 'the synchronous read alone stays counted');
        for (const name of ['held/1', 'held/2', 'kept'])
        {
            assert.equal(keeper.coolNow(name), true, `${name} can leave`);
        }
        assert.equal(keeper.coolNow('read'), false, 'the read it died inside stays');
        identities.gone(id);
        assert.equal(keeper.figures().entriesTakenOut, 3, 'said gone again: nothing twice');
    });
