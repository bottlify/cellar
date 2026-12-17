/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The names under a prefix walked on another thread while the keeper packs
 * the names together under it: a walk that crossed a packing is walked again,
 * never answered with a name missing or another's units.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { Worker } from 'node:worker_threads';
import { bodyOf, cacheOf } from './cache.fixture.js';
import { H_NAMES_EPOCH, viewIndex } from './shared.js';

const ROUNDS = 200;
const KEPT = Array.from({ length: 64 }, (_, n)=>`kept/${String(n).padStart(2, '0')}`);

test('the names under a prefix walked on another thread while the keeper packs the names',
    { timeout: 40_000 }, async()=>{
        const { keeper, reader, step } = await cacheOf({ budget: 16 << 20,
            segmentBytes: 1 << 20, coldAfterMs: 1e9, goneAfterMs: 1e9 });
        for (const name of KEPT)
        {
            assert.equal(reader.put(name, bodyOf(10, 1)), true);
        }
        const words = new SharedArrayBuffer(8);
        const control = new Int32Array(words);
        const worker = new Worker(new URL('./names.worker.fixture.js', import.meta.url),
            { workerData: { shared: keeper.shared, words, kept: KEPT } });
        const done = new Promise((resolve, reject)=>{
            worker.on('message', resolve);
            worker.on('error', reject);
        });
        const long = 'x'.repeat(1700);
        try
        {
            for (let round = 0; round < ROUNDS; round++)
            {
                for (let n = 0; n < 40; n++)
                {
                    assert.equal(reader.put(`gone/${round}/${n}/${long}`, bodyOf(10, n)), true);
                }
                reader.dropPrefix('gone/');
                step(1);
                step(1);
                const walks = Atomics.load(control, 1);
                while (Atomics.load(control, 1) === walks)
                {
                    await new Promise(resolve=>setImmediate(resolve));
                }
            }
        }
        finally
        {
            Atomics.store(control, 0, 1);
        }
        const said = /** @type {{ walks: number, failures: string[] }} */ (await done);
        await worker.terminate();
        assert.deepEqual(said.failures, []);
        assert.ok(keeper.figures().namesPacked >= ROUNDS / 2,
            `packed ${keeper.figures().namesPacked} times`);
        assert.ok(said.walks >= ROUNDS, `${said.walks} walks`);
    });

test('a walk of the names begun while the keeper packs them waits for the packing to end',
    { timeout: 40_000 }, async()=>{
        const { keeper, reader } = await cacheOf({});
        assert.equal(reader.put('kept/a', bodyOf(10, 1)), true);
        const header = viewIndex(keeper.shared).header;
        // As the keeper marks a packing under way: the epoch odd until it is done.
        Atomics.add(header, H_NAMES_EPOCH, 1);
        const worker = new Worker(new URL('./names.worker.fixture.js', import.meta.url),
            { workerData: { shared: keeper.shared, words: new SharedArrayBuffer(8), once: true } });
        let said = null;
        const done = new Promise((resolve, reject)=>{
            worker.on('message', message=>resolve(said = message));
            worker.on('error', reject);
        });
        await new Promise(resolve=>setTimeout(resolve, 300));
        assert.equal(said, null, 'not answered while the names are being packed');
        Atomics.add(header, H_NAMES_EPOCH, 1);
        assert.deepEqual(await done, { names: ['kept/a'] });
        await worker.terminate();
    });
