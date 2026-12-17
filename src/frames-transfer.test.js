/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { FRAME_BYTES as F } from './frame-table.js';
import { STOPPED, keeperFile, openSpace, spaceOf, whole } from './frames.fixture.js';

test('a range transfers its own bytes even when no page is free', async()=>{
    const s = await spaceOf(4, 2);
    const { space, pages } = s;
    assert.equal(space.map(0, 2 * F), 'ok');
    s.write(0, 13);
    s.write(2 * F - 1, 21);
    assert.equal(pages.free(), 0);
    assert.equal(space.pin(0, 2 * F), 'ok');
    const first = space.where(0);
    const last = space.where(2 * F - 1);
    space.release(0, 2 * F);
    const taken = space.takeResident(0, 2 * F, pages);
    assert.ok(taken);
    assert.deepEqual(taken, [first / F, Math.floor(last / F)]);
    assert.equal(space.unmap(0, 2 * F), true);
    assert.equal(space.figures().held, 0);
    space.close({ end: true });
    const data = new Uint8Array(s.memory.buffer);
    assert.deepEqual([data[first], data[last]], [13, 21]);
    for (const page of taken)
    {
        assert.equal(pages.takerOf(page), pages.id);
        pages.give(page);
    }
    assert.equal(pages.free(), pages.count);
});

test('one busy frame leaves the whole requested range in place', async()=>{
    const s = await spaceOf(4, 6);
    const { space, pages, quiet } = s;
    assert.equal(space.map(0, 2 * F), 'ok');
    s.write(0, 17);
    s.write(F, 9);
    const before = [...s.table];
    /** @type {string[]} */
    const reasons = [];
    /** @param {string} why */
    const refused = why=>reasons.push(why);
    assert.equal(space.takeResident(1, F, pages, refused), null);
    assert.equal(space.takeResident(0, F - 1, pages, refused), null);
    assert.equal(space.takeResident(0, 3 * F, pages, refused), null);
    assert.equal(space.takeResident(0, F, { ...pages }, refused), null);
    assert.equal(space.pin(F, F), 'ok');
    assert.equal(space.takeResident(0, 2 * F, pages, refused), null);
    space.release(F, F);
    const executor = quiet.join();
    quiet.enter(executor);
    assert.equal(space.takeResident(0, 2 * F, pages, refused), null);
    assert.deepEqual([...s.table], before);
    quiet.leave(executor);
    assert.deepEqual([s.read(0), s.read(F)], [17, 9]);
    const binding = space.share(F, F);
    assert.ok(binding);
    assert.equal(space.takeResident(0, 2 * F, pages, refused), null);
    assert.ok(binding.takeBack());
    const taken = space.takeResident(0, 2 * F, pages, refused);
    assert.deepEqual(reasons, ['alignment', 'alignment', 'state', 'account', 'pinned',
        'quiet', 'shared']);
    assert.ok(taken);
    assert.deepEqual([s.read(0), s.read(F)], [0, 0]);
    for (const page of taken)
    {
        pages.give(page);
    }
    whole(s, 'after transfer and remap');
});

for (const at of ['pages.unframe', 'pages.hold'])
{
    test(`an opening stopped at ${at} leaves no unowned frame`, async()=>{
        const s = await spaceOf(4, 6);
        assert.equal(s.space.map(0, 2 * F), 'ok');
        const dead = openSpace(s.memory, 4, 6, keeperFile(s.keeper), { stop: { at, nth: 2 } });
        assert.throws(()=>dead.space.takeResident(0, 2 * F), STOPPED);
        s.space.gone(dead.space.id);
        s.space.settle();
        assert.equal(s.space.unmap(0, 2 * F), true);
        assert.equal(s.taken(), 0);
        whole(s, 'after interrupted transfer');
    });
}
