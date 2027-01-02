/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { FRAME_BYTES as F } from './frame-table.js';
import { closeTable, memoryFor, openSpace, readByte, writeByte } from './frames.fixture.js';

test('a concurrent fill cannot publish past the space ceiling', ()=>{
    const memory = memoryFor(8, 8);
    const { space, pages, table } = openSpace(memory, 8, 8, null, { most: 1 });
    closeTable(table);
    const other = openSpace(memory, 8, 8, null).space;
    const source = { writable: ()=>false, fill: ()=>true };
    assert.equal(other.source(F, F, source), 'ok');
    let race = true;
    let won;
    assert.equal(space.source(0, F, { ...source, fill: ()=>{
        if (race)
        {
            won = other.fault(1) === 'ok';
        }
        return true;
    } }), 'ok');
    const free = pages.free();
    for (let i = 0; i < 128; i++)
    {
        race = true;
        won = false;
        const answer = space.fault(0);
        assert.ok(won);
        const f = space.figures();
        assert.deepEqual([f.resident, f.held, f.restoring, pages.free()], [1, 1, 0, free - 1]);
        assert.equal(answer, 'later');
        other.discard(F, F);
        race = false;
        assert.equal(space.fault(0), 'ok');
        space.discard(0, F);
        space.settle();
        assert.equal(pages.free(), free);
    }
    other.close();
    assert.equal(space.close({ end: true }), true);
    assert.equal(pages.free(), pages.count);
});

test('a map rechecks its ceiling after taking a private page', ()=>{
    const memory = memoryFor(8, 8);
    const { space, pages, table } = openSpace(memory, 8, 8, null, { most: 1 });
    closeTable(table);
    assert.equal(space.source(F, F, { writable: ()=>false, fill: ()=>true }), 'ok');
    const free = pages.free();
    const other = openSpace(memory, 8, 8, null, { after: { at: 'pages.take', run: ()=>{
        assert.equal(space.fault(1), 'ok');
    } } });
    assert.equal(other.space.map(0, F), 'later');
    assert.equal(space.figures().held, 1);
    assert.equal(pages.free(), free - 1);
    other.space.close();
    assert.equal(space.close({ end: true }), true);
    assert.equal(pages.free(), pages.count);
});

test('a disk read that loses the last slot keeps its copy for retry', ()=>{
    const memory = memoryFor(8, 8);
    const copy = new Uint8Array(F);
    let race = true;
    let drops = 0;
    const other = openSpace(memory, 8, 8, null, { most: 1 }).space;
    const { space, pages, table } = openSpace(memory, 8, 8, {
        evict: (_, view)=>{
            copy.set(view);
            return true;
        },
        restore: (_, view)=>{
            view.set(copy);
            if (race)
            {
                other.fault(1);
            }
            return true;
        },
        drop: ()=>{
            drops++;
        },
    }, { most: 1 });
    closeTable(table);
    assert.equal(other.source(F, F, { writable: ()=>false, fill: ()=>true }), 'ok');
    assert.equal(space.map(0, F), 'ok');
    writeByte(memory, table, space, 7, 42);
    assert.equal(space.evictNow(0, F), 1);
    space.settle();
    assert.equal(space.fault(0), 'later');
    assert.equal(space.figures().onDisk, 1);
    assert.equal(drops, 0);
    other.discard(F, F);
    race = false;
    assert.equal(space.fault(0), 'ok');
    assert.equal(readByte(memory, table, space, 7), 42);
    assert.equal(drops, 1);
    other.close();
    assert.equal(space.close({ end: true }), true);
    assert.equal(pages.free(), pages.count);
});

/** A page file in memory that says it is asked too often, where a call would never end. */
const countedFile = ()=>{
    /** @type {Map<string, Uint8Array>} */
    const kept = new Map();
    const file = { restores: 0,
        evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            kept.set(name, view.slice());
            return true;
        },
        restore: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            if (++file.restores > 5000)
            {
                throw new Error('a pin reads frames back without end');
            }
            view.set(/** @type {Uint8Array} */ (kept.get(name)));
            return true;
        },
        drop: (/** @type {string} */ name)=>void kept.delete(name) };
    return file;
};

/** How many pages are left for frames, by whom they are kept from more; and what a pin answers. */
const SHORT = /** @type {const} */ (['its ceiling', 'another taker of pages'].flatMap(by=>
    [[6, ['ok']], [5, ['ok']], [4, ['later', 'failed']], [2, ['later', 'failed']]].map(
        ([room, answers])=>({ by, room, answers }))));
for (const { by, room, answers } of SHORT)
{
    test(`a range of four frames pinned with ${room} pages left by ${by}, one of them pinned: ${
        answers.join(' or ')}, and never without end`, ()=>{
        const memory = memoryFor(8, 16);
        const file = countedFile();
        const { space, pages, table } = openSpace(memory, 8, 16, file,
            by === 'its ceiling' ? { most: room } : {});
        closeTable(table);
        assert.equal(space.map(0, F), 'ok');
        const others = [];
        while (by !== 'its ceiling' && pages.free() > room - 1)
        {
            others.push(pages.take()?.page ?? -1);
        }
        for (let frame = 0; frame < 8; frame++)
        {
            let answer = frame === 0 ? 'ok' : space.map(frame * F, F);
            for (let tries = 0; answer === 'later' && tries < 20; tries++)
            {
                space.settle();
                answer = space.map(frame * F, F);
            }
            assert.equal(answer, 'ok');
            writeByte(memory, table, space, frame * F + 7, frame + 1);
        }
        assert.equal(space.pin(7 * F, F), 'ok');
        space.evictNow(0, 7 * F);
        space.settle();
        // Some of them there: each of the others brought back may have one of these go.
        for (const frame of [1, 2, 3])
        {
            room > 2 && assert.equal(space.fault(frame), 'ok');
        }
        const pins = space.figures().pinsNow;
        let answer = space.pin(0, 4 * F);
        for (let tries = 0; answer === 'later' && tries < 20; tries++)
        {
            space.settle();
            answer = space.pin(0, 4 * F);
        }
        assert.ok(/** @type {readonly string[]} */ (answers).includes(answer), answer);
        assert.ok(file.restores < 500, `${file.restores} frames read back`);
        assert.equal(space.figures().pinsNow, pins + (answer === 'ok' ? 4 : 0), 'all or none');
        if (answer === 'ok')
        {
            for (let frame = 0; frame < 4; frame++)
            {
                assert.equal(readByte(memory, table, space, frame * F + 7), frame + 1);
            }
            assert.ok(space.release(0, 4 * F));
        }
        assert.ok(space.release(7 * F, F));
        others.forEach(page=>pages.give(page));
        assert.equal(space.close({ end: true }), true);
        assert.equal(pages.free(), pages.count);
    });
}
