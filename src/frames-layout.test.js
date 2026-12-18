/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { FRAME_BYTES as F, deltaOf } from './frame-table.js';
import { lentRun } from './frames-lent.fixture.js';

test('a process keeps one delta across other takes and backward faults', async()=>{
    const r = await lentRun({ frames: 512, ram: 512, spaces: 2 });
    const [{ space, table, read, write }, peer] = r.spaces;
    assert.equal(space.map(0, 64 * F), 'ok');
    const delta = deltaOf(table[0]);
    r.putFile('image', 16 * F);
    assert.equal(peer.space.map(0, 8 * F), 'ok');
    assert.equal(space.map(64 * F, 32 * F), 'ok');
    assert.equal(deltaOf(table[64]), delta);
    write(24 * F, 42);
    space.evictNow(20 * F, 8 * F);
    space.settle();
    assert.equal(read(24 * F), 42);
    assert.equal(deltaOf(table[24]), delta);
    space.unmap(16 * F, 12 * F);
    space.settle();
    assert.equal(space.map(22 * F, 6 * F), 'ok');
    assert.equal(deltaOf(table[22]), delta);
});

test('layout changes invalidate readers on every opening', async()=>{
    const r = await lentRun();
    const [{ space }] = r.spaces;
    const peer = r.reopen(0, r.reader).space;
    let seen = peer.layoutEpoch();
    const changed = ()=>{
        assert.notEqual(peer.layoutEpoch(), seen);
        seen = space.layoutEpoch();
        assert.equal(peer.layoutEpoch(), seen);
        assert.equal(seen & 1, 0);
    };
    assert.equal(space.map(0, F), 'ok');
    changed();
    space.trim(r.pages.count);
    changed();
    space.fault(0);
    changed();
    space.evictNow(0, F);
    changed();
    space.settle();
    space.pageIn(0, F);
    changed();
    space.unmap(0, F);
    changed();
    r.putFile('file', F);
    space.source(0, F, r.fileOf('file', 0).source);
    changed();
    space.fault(0);
    changed();
    assert.equal(space.figures().lent, 1);
    space.locked(()=>assert.equal(peer.layoutEpoch() & 1, 1));
    changed();
});

test('a second distant range also grows past a cache allocation', async()=>{
    const r = await lentRun({ frames: 1024, ram: 1024 });
    const [{ space, table }] = r.spaces;
    assert.equal(space.map(0, 8 * F), 'ok');
    assert.equal(space.map(700 * F, 8 * F), 'ok');
    r.putFile('image', 16 * F);
    assert.equal(space.map(708 * F, 8 * F), 'ok');
    assert.equal(deltaOf(table[700]), deltaOf(table[708]));
});

test('detach and a shared destination change the word a guest loads', async()=>{
    const r = await lentRun({ spaces: 2 });
    const [a, b] = r.spaces;
    const word = new Int32Array(r.memory.buffer, b.space.layoutEpochAt, 1);
    assert.equal(a.space.map(0, F), 'ok');
    assert.equal(b.space.map(0, 2 * F), 'ok');
    const before = Atomics.load(word, 0);
    assert.equal(b.space.pin(F, F), 'ok');
    const pins = b.space.epoch();
    assert.equal(b.space.detach(F, F, 4 * F), 'ok');
    const moved = Atomics.load(word, 0);
    assert.notEqual(moved, before);
    b.space.release(F, F, pins);
    const parent = a.space.share(0, F);
    assert.ok(parent);
    const released = b.space.layoutEpoch();
    assert.ok(b.space.share(0, F, parent));
    assert.notEqual(Atomics.load(word, 0), released);
    assert.equal(Atomics.load(word, 0), b.space.layoutEpoch());
});
