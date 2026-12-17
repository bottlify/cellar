/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A zombie on a link's side and a channel's asking end: a worker calls
 * without a pause over both, is said gone while it runs, and a second worker
 * takes both ends over while the first goes on. Every record and request the
 * host reads is whole, each worker's in its order, and none of the first's
 * after the second's first; every call the zombie made once fenced was
 * refused as Fenced; each answer the second read was its own.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { createLinkMemory, openLink } from './link.js';
import { ChannelClosed, createChannel, openServer } from './channel.js';

const count = 8;

test('a zombie on a link and a channel after its ends were taken over writes nothing into'
    + ' them: refused as Fenced, the new opening\'s records whole and its own',
{ timeout: 40_000 }, async()=>{
    const table = new SharedArrayBuffer(identitiesBytes({ count }));
    const identities = openIdentities({ memory: table, at: 0, count });
    const { a, b } = createLinkMemory({ capacity: 4096 });
    const channel = createChannel({ slots: 4, slotBytes: 8 });
    const counts = new SharedArrayBuffer(4 * 32);
    const words = new Int32Array(counts);
    /** What the host read, in order: link records and channel requests, as [tag, n]. */
    /** @type {[number, number][]} */
    const records = [];
    /** @type {[number, number][]} */
    const requests = [];
    /** @param {number} tag @param {number} n */
    const record = (tag, n)=>{
        records.push([tag, n]);
        return n;
    };
    const host = openLink(a, { host: { record } });
    const serving = host.serve();
    const server = openServer(channel);
    const state = { open: true };
    const answering = (async()=>{
        while (state.open)
        {
            try
            {
                await server.serveAsync(request=>{
                    requests.push([request[0], request[1] | request[2] << 8]);
                    return [request[1], request[2]];
                }, { timeoutMs: 50 });
            }
            catch (e){
                if (e instanceof ChannelClosed)
                {
                    return;
                }
                throw e;
            }
        }
    })();
    /** @param {number} tag */
    const worker = tag=>new Worker(new URL('./zombie-ends.worker.fixture.js', import.meta.url),
        { workerData: { end: b, channel, table, count, tag, counts } });
    /** @param {number} tag @param {number} least */
    const read = async(tag, least)=>{
        for (let turn = 0; turn < 2000; turn++)
        {
            if (records.filter(([who])=>who === tag).length >= least
                && requests.filter(([who])=>who === tag).length >= least)
            {
                return;
            }
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        throw new Error(`worker ${tag} was not read ${least} times`);
    };
    const zombie = worker(1);
    let next;
    try
    {
        await read(1, 200);
        identities.gone(Atomics.load(words, 17));
        next = worker(2);
        await read(2, 200);
        // The zombie goes on a while longer beside the new opening.
        await new Promise(resolve=>setTimeout(resolve, 50));
    }
    finally
    {
        await zombie.terminate();
        await next?.terminate();
        state.open = false;
        host.close();
        server.close();
        await serving;
        await answering;
    }
    const [refused, through, otherwise] = [0, 1, 2].map(k=>Atomics.load(words, 4 + k));
    const [, , failedNext, notItsOwn] = [0, 1, 2, 3].map(k=>Atomics.load(words, 8 + k));
    assert.ok(refused > 0, 'the zombie was never refused');
    assert.equal(through, 0, `${through} of the zombie's calls went once it was fenced`);
    assert.equal(otherwise, 0, `the zombie failed ${otherwise} times other than Fenced`);
    assert.equal(notItsOwn, 0, `${notItsOwn} answers the new opening read were not its own`);
    assert.equal(failedNext, 0, `the new opening failed ${failedNext} times`);
    for (const [what, seen] of /** @type {const} */ ([['records', records],
        ['requests', requests]]))
    {
        const second = seen.findIndex(([who])=>who === 2);
        assert.ok(second >= 0, `no ${what} of the new opening`);
        assert.deepEqual(seen.slice(second).filter(([who])=>who !== 2), [],
            `${what} of the zombie read after the new opening's first`);
        for (const tag of [1, 2])
        {
            const ns = seen.filter(([who])=>who === tag).map(([, n])=>n);
            // A request carries its call's number in 16 bits: in order, each is past
            // the one before by less than half the circle. The numbers count calls,
            // not the worker's turns, which a starved host let run tens of thousands
            // apart and so wrap past any judgement of order.
            const broken = ns.findIndex((n, i)=>i > 0 && !(what === 'requests'
                ? ((n - ns[i - 1]) & 0xffff) - 1 < 0x7fff : n > ns[i - 1]));
            // A zombie starved past the bound may finish its one call after the
            // takeover (identity.js): the failure says whether a wait ran out.
            assert.equal(broken, -1, `${what} of worker ${tag} out of order or torn at`
                + ` ${broken} of ${ns.length}: ${ns.slice(Math.max(0, broken - 4), broken + 4)};`
                + ` waits for a fenced thread that ran out: ${identities.figures().boundsReached}`);
        }
    }
});
