/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A link between two threads that did not attach each other: a third thread makes
 * it in the run's memory, and each of the two opens a side of it by its place alone
 * (`linkMemoryAt`) and calls the other over it. A side is open once at a time; one
 * whose thread was terminated and said gone is taken over by the next opening.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { createMemory } from './memory.js';

const WORKER = new URL('./link-at.worker.fixture.js', import.meta.url);

test('three workers: one makes a link in the run\'s memory, the two others open its sides by'
    + ' place and call each other; a side taken over after its thread is gone', async()=>{
    const run = await createMemory({ memory: { hot: 16 * 2 ** 20 }, threads: 8 });
    /** @type {import('./link.js').Link[]} */
    const links = [];
    /** @param {string} name */
    const attach = async name=>{
        const worker = new Worker(WORKER);
        const { link } = await run.attach(worker, { extra: { name } });
        link.serve().catch(()=>{});
        links.push(link);
        return { worker, link };
    };
    try
    {
        const [maker, pool, executor] = await Promise.all([attach('maker'), attach('pool'),
            attach('executor')]);
        const at = await maker.link.call('worker', 'make', []);
        assert.equal(typeof at, 'number', 'the place is all that crosses');
        assert.equal(await pool.link.call('worker', 'open', [at, 'a']), true);
        assert.equal(await executor.link.call('worker', 'open', [at, 'b']), true);
        assert.equal(await pool.link.call('worker', 'ask', [41]), 'executor:42');
        assert.equal(await executor.link.call('worker', 'ask', [1]), 'pool:2');
        // A side is open once at a time: a second opening of it, here or elsewhere, refused.
        assert.match(await pool.link.call('worker', 'openAgain', [at, 'a']),
            /side a is open already/);
        assert.match(await executor.link.call('worker', 'openAgain', [at, 'a']),
            /side a is open already/);
        // The pool's thread gone: its side is taken over by the next opening.
        await run.end(pool.worker);
        const next = await attach('pool again');
        assert.equal(await next.link.call('worker', 'open', [at, 'a']), true);
        assert.equal(await next.link.call('worker', 'ask', [9]), 'executor:10');
        assert.equal(await executor.link.call('worker', 'ask', [3]), 'pool again:4');
        await next.link.call('worker', 'close', []);
        await executor.link.call('worker', 'close', []);
        assert.equal(await maker.link.call('worker', 'give', [at]), true);
        await Promise.all([maker, executor, next].map(({ worker })=>run.end(worker)));
    }
    finally
    {
        run.close();
    }
});
