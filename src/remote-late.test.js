/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A page put out by a keeper on another thread that does not answer: the page stays, and the
 * thread that asked goes on (`openKeeperClient`'s page file).
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { LinkNotAnswered } from './link.js';
import { openKeeperClient } from './remote.js';

const F = 65536;

/** The answer that says yes, its words whole. */
const said = ()=>new Uint8Array(32);

test('a page put out that is not answered in its time stays, those after it are refused at once,'
    + ' and the first word of the keeper ends that', async()=>{
    let answers = true;
    /** @type {{ op: number, timeoutMs: number | undefined }[]} */
    const asked = [];
    /** @type {(() => void)[]} */
    const called = [];
    const client = openKeeperClient({
        ask: (request, { read, timeoutMs })=>{
            asked.push({ op: new Int32Array(request.slice(0, 4).buffer)[0], timeoutMs });
            if (!answers && timeoutMs !== undefined)
            {
                throw new LinkNotAnswered('a call in place', timeoutMs);
            }
            return read(said());
        },
        call: (_, { read })=>new Promise(resolve=>{
            called.push(()=>resolve(read(said())));
        }),
    });
    const { byFrame } = client.pageFile;
    const out = ()=>byFrame.evict('s/', 7, 1, F, F);
    assert.equal(out(), true);
    assert.equal(asked[0].timeoutMs, 10_000);
    answers = false;
    assert.equal(out(), false);
    assert.equal(called.length, 1, 'the copy a late one writes is dropped behind it');
    assert.deepEqual([out(), out(), asked.length], [false, false, 2]);
    // A read back waits for as long as it takes, and its answer is a word of the keeper's.
    assert.equal(byFrame.restore('s/', 8, 1, F, F), true);
    assert.equal(asked[2].timeoutMs, undefined);
    assert.equal(out(), false);
    assert.equal(asked.length, 4, 'asked again');
    answers = true;
    assert.equal(out(), false);
    called.forEach(answer=>answer());
    await new Promise(resolve=>setTimeout(resolve, 1));
    assert.equal(out(), true);
    assert.deepEqual(client.pageCalls(), { late: 2, long: 0, longMs: 0,
        longest: { ms: 0, of: '' } });
});
