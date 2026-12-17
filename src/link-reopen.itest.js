/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A side of a link opened anew on another thread after the first was
 * terminated and said gone: the names each side sent the first opening are
 * forgotten on both sides, so every call reaches the handler it names; and
 * a side is open once at a time - a second opening of a live side throws.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { LinkClosed, createLinkMemory, openLink } from './link.js';

const count = 8;

/**
 * A worker on side b of `end`, calling `calls` and then serving: its id and answers.
 *
 * @param {any} end @param {SharedArrayBuffer} table @param {string} tag
 * @param {[string, unknown][]} calls
 */
const sideB = (end, table, tag, calls)=>{
    const worker = new Worker(new URL('./link-reopen.worker.fixture.js', import.meta.url),
        { workerData: { end, table, count, tag, calls } });
    const posted = new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    });
    return { worker, posted: /** @type {Promise<{ id: number, answers: unknown[] }>} */ (posted) };
};

test('a side opened anew after its thread was said gone: every call reaches the handler it'
    + ' names, both ways; a second opening of a live side throws', async()=>{
    const table = new SharedArrayBuffer(identitiesBytes({ count }));
    const identities = openIdentities({ memory: table, at: 0, count });
    const { a, b } = createLinkMemory();
    /** @type {string[]} */
    const reached = [];
    /** @param {string} name */
    const handler = name=>(/** @type {unknown} */ value)=>{
        reached.push(`${name}:${value}`);
        return `${name}:${value}`;
    };
    const main = openLink(a, { main: { x: handler('x'), y: handler('y'), z: handler('z') } });
    const serving = main.serve();
    try
    {
        const first = sideB(b, table, 'w1', [['x', 1], ['y', 2]]);
        const one = await first.posted;
        assert.deepEqual(one.answers, ['x:1', 'y:2']);
        // Names sent to the first opening: who, then echo.
        assert.equal(await main.call('w', 'who'), 'w1');
        assert.equal(await main.call('w', 'echo', ['p']), 'w1:p');
        assert.throws(()=>openLink(b, {}), /side b is open already, by identity/,
            'a second opening of a live side');
        await first.worker.terminate();
        identities.gone(one.id);
        // Opened anew: its names in another order, and the other side's sent again.
        const second = sideB(b, table, 'w2', [['z', 3], ['x', 4], ['y', 5]]);
        const two = await second.posted;
        assert.deepEqual(two.answers, ['z:3', 'x:4', 'y:5']);
        assert.equal(await main.call('w', 'echo', ['q']), 'w2:q');
        assert.equal(await main.call('w', 'who'), 'w2');
        assert.deepEqual(reached, ['x:1', 'y:2', 'z:3', 'x:4', 'y:5']);
        await second.worker.terminate();
    }
    finally
    {
        main.close();
        await serving;
    }
    assert.throws(()=>openLink(b, {}), LinkClosed, 'a link closed is not opened again');
});
