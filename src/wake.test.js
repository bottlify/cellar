/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { waitForWake } from './wake.js';
import { bytesPerCall } from './allocation.fixture.js';

/** A promise and what settles it. */
const open = ()=>{
    /** @type {{ promise: Promise<any>, resolve: (value: any) => void, reject: (e: Error) => void }} */
    const one = { promise: Promise.resolve(), resolve: ()=>{}, reject: ()=>{} };
    one.promise = new Promise((resolve, reject)=>Object.assign(one, { resolve, reject }));
    return one;
};
const turn = ()=>new Promise(resolve=>setImmediate(resolve));

test('a short wait that settles after an answer won ends no later wait', async()=>{
    const [short, answer] = [open(), open()];
    const first = waitForWake(short.promise, [answer.promise]);
    answer.resolve(undefined);
    assert.equal(await first, 'woke');
    // Its record is not yet spare: the short wait is still to come.
    const [second, other] = [open(), open()];
    const later = waitForWake(second.promise, [other.promise]);
    short.resolve('late');
    await turn();
    // Spare now, and used again by a third.
    const third = open();
    const last = waitForWake(third.promise, [other.promise]);
    second.resolve('its own');
    assert.equal(await later, 'its own');
    third.reject(new Error('the short wait failed'));
    await assert.rejects(last, /the short wait failed/);
    other.resolve(undefined);
    await turn();
    assert.equal(await waitForWake(open().promise, [other.promise]), 'woke');
});

test('a wait beside a host\'s answers makes its promise and what the engine makes for it',
    async()=>{
        const answers = [new Promise(()=>{}), new Promise(()=>{})];
        const done = Promise.resolve();
        const bytes = await bytesPerCall(()=>waitForWake(done, answers));
        // Its listener, that one's functions and the promise's own came to some 650.
        assert.ok(bytes < 450, `${bytes} bytes a wait`);
    });
