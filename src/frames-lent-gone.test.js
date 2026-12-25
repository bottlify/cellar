/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread that ends inside a call on a lent frame - an unmap, a discard, an `own`, a
 * fault lending it - stopped at each call it makes on the way: `gone` leaves the frame,
 * its entry and the body's hold agreeing, the frame read again as it should be, and
 * every hold let go of once the space unmaps all.
 */

import assert from 'node:assert/strict';
import { isBufferOf } from './bytes.js';
import { test } from './test.fixture.js';
import { FRAME_BYTES as F } from './frame-table.js';
import { STOPPED, closeTable, keeperFile, layoutOf, memoryFor, openSpace,
    readByte } from './frames.fixture.js';
import { framesBytes } from './frames.js';
import { memoryDisk } from './disk.fixture.js';
import { openKeeper } from './keeper.js';
import { createReader } from './reader.js';
import { pageArena } from './pages.js';
import { eachStop, endingAfter } from './frames-stop.fixture.js';
import { H_LET_GO, RETIRED, R_STATE } from './shared.js';

const FRAMES = 8;
const RAM = 48;
/** @param {number} at */
const fileByte = at=>(at * 5 + 1) & 255;

const file = Uint8Array.from({ length: 2 * F }, (_, at)=>fileByte(at));

/** A space whose frames 0 and 1 are lent from body `file`, opened on this thread. */
const lentSpace = async()=>{
    const memory = memoryFor(FRAMES, RAM);
    const base = openSpace(memory, FRAMES, RAM, null, { boundMs: 1 });
    const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 20,
        disk: memoryDisk(), memory: pageArena(memory, base.pages) });
    await keeper.ready();
    const reader = createReader({ shared: keeper.shared, keeper: keeper.calls });
    closeTable(base.table);
    assert.equal(reader.put('file', file),
        true);
    /** @type {import('./frames.js').FrameSource} */
    const source = {
        fill: (frame, bytes)=>reader.with('file', body=>{
            bytes.set(body.subarray(frame * F, (frame + 1) * F));
            return true;
        }) === true,
        writable: ()=>false,
        body: frame=>({ name: 'file', offset: frame * F }),
    };
    const live = openSpace(memory, FRAMES, RAM, keeperFile(keeper), { cache: reader, boundMs: 1 });
    assert.equal(live.space.source(0, 2 * F, source), 'ok');
    /** @param {number} address */
    const read = address=>readByte(memory, live.table, live.space, address);
    return { memory, keeper, reader, source, live, read };
};

/** @type {Record<string, (space: import('./frames.js').Frames) => unknown>} */
const calls = {
    unmap: space=>space.unmap(0, F),
    discard: space=>space.discard(0, F),
    own: space=>space.own(0, F),
    fault: space=>space.fault(0),
};

for (const [call, act] of Object.entries(calls))
{
    for (const at of ['quiet.ticket', 'cache.prepareLend', 'pages.commit'])
    {
        test(`a thread ended inside ${call} at ${at}: gone leaves the lent frame whole`, async()=>{
            const s = await lentSpace();
            if (call !== 'fault')
            {
                assert.equal(s.read(3), fileByte(3));
            }
            assert.equal(s.read(F + 3), fileByte(F + 3));
            const dead = openSpace(s.memory, FRAMES, RAM, keeperFile(s.keeper),
                { cache: s.reader, stop: { at } });
            assert.equal(dead.space.source(0, 2 * F, s.source), 'ok');
            try
            {
                act(dead.space);
            }
            catch (e){
                assert.equal(e, STOPPED);
            }
            s.live.space.gone(dead.identity.id);
            s.live.identities.gone(dead.identity.id);
            const after = s.live.space.figures();
            assert.deepEqual([after.lockedBy, after.restoring], [0, 0], 'at rest');
            if (call === 'unmap')
            {
                // Unmapped, or not: mapped again from the source either way.
                assert.equal(s.live.space.source(0, F, s.source), 'ok');
            }
            assert.equal(s.read(5), fileByte(5), 'frame 0 read again');
            assert.equal(s.read(F + 5), fileByte(F + 5), 'frame 1 as it was');
            assert.equal(after.pages.committed, after.backed - after.uncharged);
            assert.equal(s.live.space.unmap(0, 2 * F), true);
            s.live.space.settle();
            assert.equal(s.keeper.figures().entered, 0);
            assert.deepEqual([s.live.space.figures().lentNow, s.live.space.figures().leaving],
                [0, 0]);
        });
    }
}

test('a thread ended while it repairs the space, the leaves of lent pages half counted: the next'
    + ' repair still lets every body go', async()=>{
    const s = await lentSpace();
    // Two more bodies, each a frame of its own, lent and let go of while a thread is inside
    // a section: three leaves wait.
    for (const name of ['b2', 'b3'])
    {
        assert.equal(s.reader.put(name, new Uint8Array(F).fill(7)), true);
    }
    /** @type {import('./frames.js').FrameSource} */
    const blocks = { fill: ()=>false, writable: ()=>false,
        body: frame=>({ name: `b${frame}`, offset: 0 }) };
    assert.equal(s.live.space.source(2 * F, 2 * F, blocks), 'ok');
    for (const at of [3, F + 3, 2 * F, 3 * F])
    {
        s.read(at);
    }
    const inside = openSpace(s.memory, FRAMES, RAM, null).quiet;
    const slot = inside.join();
    inside.enter(slot);
    const before = inside.ticket();
    assert.equal(s.live.space.unmap(0, 4 * F), true);
    const after = inside.ticket();
    assert.equal(s.live.space.figures().leaving, 4);
    // The words of the pages whose leave waits, found by their value.
    const { stateAt } = layoutOf(FRAMES, RAM);
    const state = new Int32Array(s.memory.buffer, stateAt, framesBytes({ count: FRAMES,
        pageCount: RAM + 1 }) / 4);
    const watched = new Set();
    state.forEach((word, k)=>{
        if (-word > before && -word < after)
        {
            watched.add(stateAt / 4 + k);
        }
    });
    assert.equal(watched.size, 4);
    // Stop halfway through reading the pending pages, before counts are published.
    const dead = openSpace(s.memory, FRAMES, RAM, null);
    const repairer = openSpace(s.memory, FRAMES, RAM, keeperFile(s.keeper), { cache: s.reader });
    let seen = 0;
    assert.ok(endingAfter((name, [words, index])=>name === 'load'
        && isBufferOf(s.memory, words.buffer) && watched.has(words.byteOffset / 4 + index)
        && ++seen === 2, ()=>repairer.space.gone(dead.identity.id)));
    s.live.identities.gone(repairer.identity.id);
    s.live.identities.gone(dead.identity.id);
    inside.leave(slot);
    s.live.space.settle();
    assert.equal(s.keeper.figures().entered, 0, 'every body let go of');
    assert.equal(s.live.space.figures().leaving, 0);
});

test('a cache without prepared holds fills and leaves releases to a matching reader', async()=>{
    const s = await lentSpace();
    assert.equal(s.read(3), fileByte(3));
    const other = openSpace(s.memory, FRAMES, RAM, keeperFile(s.keeper),
        { cache: { lend: s.reader.lend, unlend: s.reader.unlend, shared: s.reader.shared } });
    assert.equal(other.space.source(0, 2 * F, s.source), 'ok');
    assert.equal(other.space.fault(1), 'ok');
    assert.equal(other.space.figures().lentNow, 1);
    assert.equal(s.keeper.figures().entered, 1);
    assert.equal(other.space.unmap(0, 2 * F), true);
    assert.equal(other.space.figures().leaving, 1);
    s.live.space.settle();
    assert.equal(s.keeper.figures().entered, 0);
    s.keeper.close();
});

test('a thread ended while it holds the bodies of a range one by one: each held is the space\'s'
    + ' as it is taken, so the next to unmap the range lets every one go', async()=>{
    const s = await lentSpace();
    for (let block = 0; block < 5; block++)
    {
        assert.equal(s.reader.put(`blocks/${block}`, new Uint8Array(F).fill(block + 1)), true);
    }
    /** @type {import('./frames.js').FrameSource} */
    const blocks = { fill: ()=>false, writable: ()=>false,
        body: frame=>({ name: `blocks/${frame - 2}`, offset: 0 }) };
    assert.equal(s.live.space.source(2 * F, 5 * F, blocks), 'ok');
    const dead = openSpace(s.memory, FRAMES, RAM, keeperFile(s.keeper),
        { cache: s.reader, stop: { at: 'cache.prepareLend', nth: 3 } });
    assert.equal(dead.space.source(2 * F, 5 * F, blocks), 'ok');
    assert.throws(()=>dead.space.pin(2 * F, 5 * F), (/** @type {unknown} */ e)=>e === STOPPED);
    s.live.space.gone(dead.identity.id);
    s.live.identities.gone(dead.identity.id);
    for (let block = 0; block < 5; block++)
    {
        assert.equal(s.read((2 + block) * F), block + 1);
    }
    assert.equal(s.live.space.unmap(2 * F, 5 * F), true);
    s.live.space.settle();
    assert.equal(s.keeper.figures().entered, 0, 'every body let go of');
});

for (const operation of ['fault', 'pin', 'pageIn', 'unmap', 'discard', 'own', 'leaveQuiet',
    'settle', 'sweepLent', 'repair'])
{
    test(`stopped after each atomic step of ${operation} with a competing opening`, async()=>{
        for (const race of ['discard', 'unmap', 'replace', 'gone'])
        {
            for (let step = 1; step <= (operation === 'repair' ? 40 : 100); step++)
            {
                const said = `${operation} / ${race} / ${step}`;
                const s = await lentSpace();
                const { live, memory, reader, keeper } = s;
                const { space, identities, pages, quiet } = live;
                const free = pages.free();
                const stopped = openSpace(memory, FRAMES, RAM, keeperFile(keeper),
                    { cache: reader, boundMs: 1 });
                const actor = stopped.space;
                actor.source(0, 2 * F, s.source);
                const dead = identities.join().id;
                if (!['fault', 'pin', 'pageIn'].includes(operation))
                {
                    assert.equal(s.read(3), fileByte(3));
                }
                if (['leaveQuiet', 'settle', 'repair'].includes(operation))
                {
                    const slot = quiet.join();
                    quiet.enter(slot);
                    space.discard(0, F);
                    quiet.leave(slot);
                }
                if (operation === 'sweepLent')
                {
                    space.trim(FRAMES);
                }
                const ended = endingAfter(step, ()=>{
                    switch (operation)
                    {
                        case 'pin': return actor.pin(0, F);
                        case 'pageIn': return actor.pageIn(0, F);
                        case 'repair': return actor.gone(dead);
                        case 'sweepLent': return actor.trim(1);
                        case 'leaveQuiet':
                        case 'settle': return actor.settle();
                        default: return calls[operation](actor);
                    }
                });
                // A fenced lock holder is repaired by the competing operation itself.
                const id = stopped.identity.id;
                identities.fence(id);
                const replacement = { ...s.source, body: undefined,
                    fill: (/** @type {number} */ _, /** @type {Uint8Array} */ bytes)=>{
                        bytes.fill(71);
                        return true;
                    } };
                if (race === 'gone')
                {
                    space.gone(id);
                }
                else if (race === 'discard')
                {
                    space.discard(0, F);
                }
                else if (space.unmap(0, F) && race === 'replace')
                {
                    assert.equal(space.source(0, F, replacement), 'ok', said);
                    assert.equal(s.read(3), 71, said);
                }
                identities.gone(id);
                identities.gone(dead);
                space.releaseAll();
                space.settle();
                if (race === 'replace')
                {
                    assert.equal(space.unmap(0, F), true, said);
                    assert.equal(space.source(0, F, replacement), 'ok', said);
                    assert.equal(s.read(3), 71, said);
                }
                else
                {
                    assert.equal(space.source(0, F, s.source), 'ok', said);
                    assert.equal(s.read(3), fileByte(3), said);
                }
                assert.equal(space.unmap(0, 2 * F), true, said);
                space.settle();
                const f = space.figures();
                assert.deepEqual([pages.free(), f.restoring, f.lockedBy,
                    f.pages.lockedBy, f.leaving, f.lentNow, keeper.figures().entered],
                [free, 0, 0, 0, 0, 0, 0], said);
                keeper.close();
                if (!ended)
                {
                    break;
                }
            }
        }
    });
}

for (const offset of [1, 2 * F])
{
    test(`stopped at each step of the first rejected lend and fill at offset ${offset}`, async()=>{
        for (let step = 1; step <= 200; step++)
        {
            const s = await lentSpace();
            const { space, identities, pages } = s.live;
            const free = pages.free();
            const actor = openSpace(s.memory, FRAMES, RAM, null, { cache: s.reader });
            assert.equal(actor.space.source(0, F, { writable: ()=>false, fill: ()=>true,
                body: ()=>({ name: 'file', offset }) }), 'ok');
            const ended = endingAfter(step, ()=>actor.space.fault(0));
            identities.gone(actor.identity.id);
            assert.equal(s.keeper.figures().entered, 0, `step ${step}`);
            assert.equal(space.unmap(0, F), true);
            space.settle();
            assert.equal(pages.free(), free, `step ${step}`);
            assert.equal(s.read(F + 3), fileByte(F + 3));
            assert.equal(space.figures().lentNow, 1);
            assert.equal(space.unmap(F, F), true);
            space.settle();
            assert.equal(s.keeper.figures().entered, 0);
            s.keeper.close();
            if (!ended)
            {
                return;
            }
        }
        assert.fail('the matrix must reach the ordinary fill');
    });
}

for (const after of ['sub', 'or'])
{
    test(`repair notifies the keeper after the last retired reader stops after ${after}`, async()=>{
        const s = await lentSpace();
        const { reader, live, memory, keeper } = s;
        const { index } = reader.frameHolds;
        const found = reader.prepareLend('file');
        assert.ok(found);
        assert.equal(s.read(3), fileByte(3));
        assert.ok(reader.put('file', file));
        const dead = openSpace(memory, FRAMES, RAM, null, { cache: reader });
        const before = index.header[H_LET_GO];
        const at = after === 'sub' ? index.at(found.id) + R_STATE : index.letGoWordOf(found.id);
        assert.ok(endingAfter((name, args)=>name === after && args[0] === index.words
            && args[1] === at, ()=>dead.space.unmap(0, F)));
        live.identities.gone(dead.identity.id);
        live.space.settle();
        assert.equal(keeper.figures().entered, 0);
        assert.ok(index.header[H_LET_GO] > before, 'keeper missed the release');
        assert.ok(index.words[index.letGoWordOf(found.id)] & (1 << (found.id & 31)));
        assert.ok(reader.put('next', new Uint8Array(F)));
        assert.notEqual(index.state(found.id), RETIRED);
    });
}

test('repeated repairs keep both leave tickets across overlapping readers', async()=>{
    const s = await lentSpace();
    const { space, quiet, identities } = s.live;
    s.read(3);
    s.read(F + 3);
    const slot = quiet.join();
    quiet.enter(slot);
    space.discard(0, 2 * F);
    assert.equal(space.figures().leaving, 2);
    quiet.leave(slot);
    quiet.enter(slot);
    for (let i = 0; i < 3; i++)
    {
        space.gone(identities.join().id);
        space.settle();
    }
    assert.equal(space.figures().leaving, 0);
    assert.equal(s.keeper.figures().entered, 0);
    quiet.leave(slot);
});

test('repair gives only the newly orphaned page a fresh ticket', async()=>{
    const s = await lentSpace();
    const { space, quiet, identities } = s.live;
    const dead = openSpace(s.memory, FRAMES, RAM, null, { cache: s.reader,
        stop: { at: 'quiet.ticket' } });
    s.read(3);
    s.read(F + 3);
    const slot = quiet.join();
    quiet.enter(slot);
    space.discard(0, F);
    quiet.leave(slot);
    quiet.enter(slot);
    assert.throws(()=>dead.space.unmap(F, F), STOPPED);
    identities.gone(dead.identity.id);
    space.settle();
    assert.equal(space.figures().leaving, 1);
    assert.equal(s.keeper.figures().entered, 1);
    quiet.leave(slot);
    space.settle();
    assert.equal(s.keeper.figures().entered, 0);
});

test('ending without a cache repairs a stopped first lend before checking for leaves', async()=>{
    let orphaned = false;
    await eachStop(async step=>{
        const s = await lentSpace();
        const { identities, space } = s.live;
        const actor = openSpace(s.memory, FRAMES, RAM, null, { cache: s.reader });
        const bare = openSpace(s.memory, FRAMES, RAM, null);
        assert.equal(actor.space.source(0, F, s.source), 'ok');
        const stopped = endingAfter(step, ()=>actor.space.fault(0));
        identities.fence(actor.identity.id);
        // Let close itself discover the stopped holder.
        if (space.figures().lockedBy !== actor.identity.id)
        {
            identities.gone(actor.identity.id);
        }
        let refused = false;
        const spun = endingAfter(4000, ()=>{
            try
            {
                assert.equal(bare.space.close({ end: true }), true);
            }
            catch (e){
                if (!(e instanceof Error && /given the cache/.test(e.message)))
                {
                    throw e;
                }
                refused = true;
            }
        });
        assert.equal(spun, false, `close spun at step ${step}`);
        if (refused)
        {
            const f = space.figures();
            assert.equal(f.ending, false);
            assert.equal(f.lentNow + f.leaving, 1);
            orphaned ||= f.leaving === 1;
            assert.equal(space.close({ end: true }), true);
        }
        assert.equal(s.keeper.figures().entered, 0, `step ${step}`);
        s.keeper.close();
        return stopped;
    });
    assert.ok(orphaned, 'repair queued a leave before the frame was counted');
});

test('close can retry if the reader becomes unavailable while discarding', async()=>{
    const s = await lentSpace();
    const { space } = s.live;
    assert.equal(s.read(3), fileByte(3));
    const other = openSpace(s.memory, FRAMES, RAM, null, { cache: { ...s.reader,
        canUnlend: ()=>space.figures().leaving === 0 } });
    assert.equal(endingAfter(2000, ()=>assert.equal(other.space.close({ end: true }), false)),
        false, 'close waited for a leave it could not settle');
    assert.equal(space.figures().ending, true);
    assert.equal(space.figures().leaving, 1);
    assert.equal(space.close({ end: true }), true);
    assert.equal(s.keeper.figures().entered, 0);
    s.keeper.close();
});
