/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The commit charge: every frame backed - mapped or given a source, resident or
 * on the disk - is charged on its account, against a limit of the hot pages and
 * the page file's room. A map or a source that would pass it backs nothing and
 * says so; an unmap gives the charge back; a discard and an offer keep it.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { FRAME_BYTES, isUnmapped } from './frame-table.js';
import { NULL_FRAME, fileSource, spaceOf } from './frames.fixture.js';

const F = FRAME_BYTES;

test('frames map up to the commit limit, on the disk as well as hot; one more backs nothing,'
    + ' failed and counted', async()=>{
    // Four pages of RAM, a limit of six frames: two of them must live in the page file.
    const s = await spaceOf(16, 4, { limit: 6 });
    assert.equal(s.space.map(0, 6 * F), 'ok');
    for (let frame = 0; frame < 6; frame++)
    {
        s.write(frame * F + 1, 10 + frame);
    }
    assert.ok(s.space.figures().onDisk + s.space.figures().evicting
        + s.space.figures().writing >= 2, 'two at least out of the RAM');
    assert.equal(s.space.figures().pages.committed, 6, 'on the disk or hot, each charged');
    assert.equal(s.space.map(6 * F, F), 'failed');
    assert.equal(s.space.figures().overCommit, 1);
    assert.ok(isUnmapped(s.table, 6, NULL_FRAME), 'the frame not backed');
    // A map that would pass it by one backs none of its frames.
    assert.equal(s.space.unmap(5 * F, F), true);
    assert.equal(s.space.map(5 * F, 2 * F), 'failed', 'two asked, one in the limit');
    assert.equal(s.space.figures().overCommit, 2);
    assert.ok(isUnmapped(s.table, 5, NULL_FRAME) && isUnmapped(s.table, 6, NULL_FRAME));
    assert.equal(s.space.figures().pages.committed, 5);
    for (let frame = 0; frame < 5; frame++)
    {
        assert.equal(s.read(frame * F + 1), 10 + frame, `frame ${frame} kept`);
    }
});

test('an unmap gives the charge back; a discard and an offer keep it', async()=>{
    const s = await spaceOf(16, 4, { limit: 3 });
    assert.equal(s.space.map(0, 3 * F), 'ok');
    assert.equal(s.space.discard(0, F), 1);
    assert.equal(s.space.figures().pages.committed, 3, 'discarded: still backed');
    assert.equal(s.space.map(3 * F, F), 'failed', 'so no room for one more');
    assert.equal(s.space.offer(F, F), 1);
    assert.equal(s.space.map(4 * F, F), 'failed', 'offered: still backed, the RAM free or not');
    assert.equal(s.space.figures().pages.committed, 3);
    assert.equal(s.space.unmap(0, F), true);
    assert.equal(s.space.figures().pages.committed, 2, 'unmapped: given back');
    assert.equal(s.space.map(3 * F, F), 'ok');
    assert.equal(s.space.figures().pages.committed, 3);
});

test('a source backs its frames against the limit too, with no page yet', async()=>{
    const s = await spaceOf(16, 4, { limit: 4 });
    const { source } = fileSource();
    assert.equal(s.space.source(0, 3 * F, source), 'ok');
    assert.equal(s.space.figures().pages.committed, 3, 'charged before any fill');
    assert.equal(s.taken(), 0);
    assert.equal(s.space.source(3 * F, 2 * F, source), 'failed');
    assert.equal(s.space.figures().overCommit, 1);
    assert.equal(s.space.source(3 * F, F, source), 'ok');
    assert.equal(s.space.map(8 * F, F), 'failed');
    assert.equal(s.space.unmap(0, 4 * F), true);
    assert.equal(s.space.figures().pages.committed, 0);
});
