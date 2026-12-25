/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A range renamed under its pins (`detach`): the guest's frames given fresh pages
 * while each pinned page and its pins go to a frame of another range, read there
 * by the epoch they were pinned at and let go of there, the space whole and its
 * charge balanced at each step; a detach stopped after any change, its opening said
 * gone, leaves the space whole.
 */

import assert from 'node:assert/strict';
import { isBufferOf } from './bytes.js';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { FRAME_BYTES } from './frame-table.js';
import { DETACHED_MOST } from './frames.js';
import { keeperFile, openSpace, spaceOf, whole } from './frames.fixture.js';

const F = FRAME_BYTES;

/** The byte the space's memory holds at `where` (`Frames.where`). @param {any} s @param {number} where */
const byteAt = (s, where)=>new Uint8Array(s.memory.buffer)[where];

test('a pinned frame detached: the guest writes a fresh page, the pin\'s holder reads the old bytes'
    + ' by its epoch, and its release there gives the old page back', async()=>{
    const s = await spaceOf(8, 6);
    assert.equal(s.space.map(0, 2 * F), 'ok');
    s.write(10, 7);
    s.write(F + 10, 8);
    assert.equal(s.space.pin(0, F + 20), 'ok');
    const epoch = s.space.epoch();
    const old = s.space.where(10, epoch);
    const before = { taken: s.taken(), committed: s.space.figures().pages.committed };
    assert.equal(s.space.detach(0, 2 * F, 4 * F), 'ok');
    whole(s, 'detached');
    assert.equal(s.space.epoch(), epoch + 1);
    assert.deepEqual([s.taken(), s.space.figures().pages.committed],
        [before.taken, before.committed + 2], 'the pages held, the frames moved to charged');
    assert.equal(s.space.figures().pinsNow, 2, 'the pins moved, not lost');
    // The guest's frames are fresh: zero, and written on a page of their own.
    assert.equal(s.read(10), 0);
    s.write(10, 99);
    s.write(F + 10, 98);
    assert.equal(s.read(10), 99);
    assert.equal(s.space.where(10, epoch), old, 'the holder reads where it pinned');
    assert.equal(byteAt(s, s.space.where(10, epoch)), 7);
    assert.equal(byteAt(s, s.space.where(F + 10, epoch)), 8);
    assert.notEqual(s.space.where(10), old, 'the guest\'s frame is on another page');
    assert.equal(s.space.runEnd(10, F + 20, epoch), F, 'a frame at a time once moved');
    whole(s, 'the guest writing the fresh frames');
    // A release with no epoch is of pins taken since: the guest's frames hold none.
    assert.equal(s.space.release(0, F + 20), false);
    assert.equal(s.space.release(0, F + 20, epoch), true);
    whole(s, 'released where they went');
    assert.deepEqual([s.taken(), s.space.figures().pinsNow, s.space.figures().pages.committed],
        [before.taken, 0, before.committed], 'the old pages given back, the charge with them');
    assert.equal(s.space.figures().detached, 2);
    const looks = s.space.figures().movedLooks;
    s.space.where(10, epoch);
    assert.equal(s.space.figures().movedLooks, looks, 'the mark cleared with the last entry');
    assert.equal(s.space.map(4 * F, 2 * F), 'ok', 'the frames moved to are free again');
    s.keeper.close();
});

test('pins taken after a detach are the fresh frame\'s; a second detach moves them apart; each'
    + ' release by its epoch lets go of its own', async()=>{
    const s = await spaceOf(8, 6);
    assert.equal(s.space.map(0, F), 'ok');
    s.write(5, 1);
    s.space.pin(0, 10);
    const first = s.space.epoch();
    assert.equal(s.space.detach(0, F, 2 * F), 'ok');
    s.write(5, 2);
    s.space.pin(0, 10);
    const second = s.space.epoch();
    assert.equal(s.space.detach(0, F, 3 * F), 'ok');
    s.write(5, 3);
    s.space.pin(0, 10);
    const third = s.space.epoch();
    // A third detach: the frame's three entries one after another in the table.
    assert.equal(s.space.detach(0, F, 4 * F), 'ok');
    s.write(5, 4);
    assert.deepEqual([first, second, third].map(epoch=>byteAt(s, s.space.where(5, epoch))),
        [1, 2, 3], 'each pin reads the bytes it pinned');
    assert.equal(s.space.release(0, 10, second), true);
    assert.deepEqual([first, third].map(epoch=>byteAt(s, s.space.where(5, epoch))), [1, 3],
        'an entry found past one freed');
    assert.equal(s.read(5), 4);
    assert.equal(s.space.release(0, 10, first), true);
    assert.equal(s.space.release(0, 10, third), true);
    assert.equal(s.space.figures().pinsNow, 0);
    whole(s, 'every pin let go of');
    assert.equal(s.space.map(2 * F, 2 * F), 'ok', 'both frames moved to free again');
    s.keeper.close();
});

test('a detach is all or none: a frame to move to mapped, or ranges that overlap, refuse it; a'
    + ' range with no pin moves nothing', async()=>{
    const s = await spaceOf(8, 6);
    assert.equal(s.space.map(0, 3 * F), 'ok');
    assert.equal(s.space.detach(0, F, 5 * F), 'ok', 'nothing pinned: nothing moved');
    assert.equal(s.space.epoch(), 0);
    s.space.pin(0, 2 * F);
    assert.equal(s.space.detach(0, 2 * F, 2 * F), 'failed', 'frame 2 to move to mapped');
    assert.throws(()=>s.space.detach(0, 2 * F, F), /onto their own/);
    assert.throws(()=>s.space.detach(0, F, 7 * F + 1), RangeError);
    assert.equal(s.space.figures().detachRefused, 1);
    assert.deepEqual([s.space.epoch(), s.space.figures().pinsNow], [0, 2], 'nothing changed');
    whole(s, 'refused');
    assert.equal(s.space.release(0, 2 * F), true);
    assert.equal(DETACHED_MOST, 256);
    s.keeper.close();
});

/**
 * Runs `work` with every change by Atomics to `memory` counted and, from the `stop`-th
 * on, refused, as a thread terminated makes none: whether it stopped.
 *
 * @param {WebAssembly.Memory} memory @param {number} stop @param {() => void} work
 */
const stoppedAt = (memory, stop, work)=>{
    const names = /** @type {const} */ (['store', 'add', 'sub', 'and', 'or', 'exchange',
        'compareExchange']);
    const real = Object.fromEntries(names.map(name=>[name, /** @type {any} */ (Atomics)[name]]));
    const STOP = new Error('stopped');
    let changes = 0;
    for (const name of names)
    {
        /** @type {any} */ (Atomics)[name] = (/** @type {any[]} */ ...args)=>{
            if (isBufferOf(memory, args[0].buffer) && ++changes >= stop)
            {
                throw STOP;
            }
            return real[name](...args);
        };
    }
    try
    {
        work();
        return false;
    }
    catch (e){
        if (e !== STOP)
        {
            throw e;
        }
        return true;
    }
    finally
    {
        Object.assign(Atomics, real);
    }
};

for (const [step, hops] of /** @type {const} */ ([['detach', 1], ['release', 1], ['releaseAll', 1],
    ['detach', 2], ['release', 2], ['releaseAll', 2], ['release', 3]]))
{
    // More hops: the frames moved to are detached in turn, a chain of entries.
    const chain = hops > 1 ? `, its frames moved to moved on (${hops} hops)` : '';
    const frames = 4 + 2 * hops;
    test(`an opening stopped after every change of a ${step} of frames moved${chain}, then said`
        + ' gone: the space is whole, the old bytes read or given back', async()=>{
        for (let stop = 1; ; stop++)
        {
            const s = await spaceOf(frames, 6);
            const dead = openSpace(s.memory, frames, 6, keeperFile(s.keeper)).space;
            assert.equal(s.space.map(0, 2 * F), 'ok');
            s.write(10, 7);
            assert.equal(s.space.pin(0, 2 * F), 'ok');
            const epoch = s.space.epoch();
            // The detaches made before the one stopped, then the step: the last hop.
            const moves = [[0, 4 * F], [4 * F, 6 * F], [6 * F, 8 * F]].slice(0, hops);
            const live = step === 'detach' ? moves.slice(0, -1) : moves;
            for (const [from, to] of live)
            {
                assert.equal(s.space.detach(from, 2 * F, to), 'ok');
            }
            const [last, lastTo] = moves[hops - 1];
            const stopped = stoppedAt(s.memory, stop, ()=>(step === 'detach'
                ? dead.detach(last, 2 * F, lastTo)
                : step === 'release' ? dead.release(0, 2 * F, epoch) : dead.releaseAll()));
            const said = `${step} over ${hops} hops, stopped at change ${stop}`;
            if (stopped)
            {
                s.space.gone(dead.id);
            }
            whole(s, said);
            if (step === 'detach')
            {
                // Moved or not, the pin's holder reads its bytes and lets them go.
                assert.equal(byteAt(s, s.space.where(10, epoch)), 7, `${said}: read as pinned`);
                assert.equal(s.space.release(0, 2 * F, epoch), true, `${said}: let go of`);
            }
            else if (step === 'releaseAll')
            {
                // What it had not let go of yet, let go of by the host the same way.
                s.space.releaseAll();
            }
            else
            {
                // The pins its release had not let go of yet: a dead holder's, the
                // host's to let go of, frame by frame where they are.
                for (const at of [0, F])
                {
                    s.space.release(at, 1, epoch);
                }
            }
            whole(s, `${said}, every pin let go of`);
            assert.equal(s.space.figures().pinsNow, 0, said);
            // Nothing moved out: a read of the frame by any epoch looks at no table.
            const looks = s.space.figures().movedLooks;
            s.space.where(10, epoch - 1);
            assert.equal(s.space.figures().movedLooks, looks, `${said}: no frame left marked`);
            assert.equal(s.space.unmap(0, frames * F), true, `${said}: every frame unmapped`);
            whole(s, `${said}, all given back`);
            assert.equal(s.taken(), 0, `${said}: no page left taken`);
            s.keeper.close();
            if (!stopped)
            {
                assert.ok(stop > 3, `${step} made changes to stop after`);
                break;
            }
        }
    });
}

test('no more than DETACHED_MOST frames detached and not let go of: one more is refused, nothing'
    + ' changed, and taken once the first are let go of', async()=>{
    const frames = DETACHED_MOST + 1;
    const s = await spaceOf(3 * frames, frames + 8);
    assert.equal(s.space.map(0, frames * F), 'ok');
    assert.equal(s.space.pin(0, frames * F), 'ok');
    const epoch = s.space.epoch();
    assert.equal(s.space.detach(0, frames * F, frames * F), 'failed', 'one past the table');
    assert.deepEqual([s.space.epoch(), s.space.figures().detachRefused], [epoch, 1]);
    assert.equal(s.space.detach(0, DETACHED_MOST * F, frames * F), 'ok');
    assert.equal(s.space.detach(DETACHED_MOST * F, F, 2 * frames * F), 'failed', 'the table full');
    assert.equal(s.space.release(0, DETACHED_MOST * F, epoch), true);
    assert.equal(s.space.detach(DETACHED_MOST * F, F, 2 * frames * F), 'ok', 'room again');
    assert.equal(s.space.release(DETACHED_MOST * F, F, epoch), true);
    whole(s, 'every pin let go of');
    s.keeper.close();
});

/**
 * Runs `read` with `between` run once, as another thread would, just before the first
 * load `read` makes of the space's frame words (a frame's page): Atomics as they were
 * for it and after. What `read` answered.
 *
 * @template T @param {() => void} between @param {() => T} read @returns {T}
 */
const racing = (between, read)=>{
    const load = Atomics.load;
    /** @type {any} */ (Atomics).load = (/** @type {any} */ array, /** @type {number} */ index)=>{
        // The memory's whole view, where the frames' words lie: the head is a view past 0.
        if (array.byteOffset === 0 && array.length === array.buffer.byteLength / 4)
        {
            Atomics.load = load;
            between();
        }
        return load(array, index);
    };
    try
    {
        return read();
    }
    finally
    {
        Atomics.load = load;
    }
};

test('a detach and the guest\'s writes landing between a reader\'s look at the epoch and its read'
    + ' of a frame\'s page: the old epoch still reads the old bytes and runs, the new one the new',
async()=>{
    for (const asked of /** @type {const} */ (['where', 'runEnd']))
    {
        const s = await spaceOf(8, 8);
        // Frames 0 and 1 on pages apart, so a run over both is the fresh pages' alone.
        assert.equal(s.space.map(0, F), 'ok');
        assert.equal(s.space.map(6 * F, F), 'ok');
        assert.equal(s.space.map(F, F), 'ok');
        s.write(10, 7);
        s.write(F + 10, 8);
        assert.equal(s.space.pin(0, 2 * F), 'ok');
        const epoch = s.space.epoch();
        assert.equal(s.space.runEnd(0, 2 * F, epoch), F, 'the old pages apart');
        const renamed = ()=>{
            assert.equal(s.space.detach(0, 2 * F, 2 * F), 'ok');
            s.write(10, 99);
            s.write(F + 10, 98);
        };
        if (asked === 'where')
        {
            const where = racing(renamed, ()=>s.space.where(10, epoch));
            assert.equal(byteAt(s, where), 7, 'the old epoch reads the bytes it pinned');
        }
        else
        {
            const run = racing(renamed, ()=>s.space.runEnd(0, 2 * F, epoch));
            assert.equal(run, F, 'a run of the old epoch never over the fresh pages');
        }
        assert.equal(s.space.runEnd(0, 2 * F), 2 * F, 'the fresh pages follow one another');
        assert.equal(byteAt(s, s.space.where(10, epoch)), 7);
        assert.equal(byteAt(s, s.space.where(F + 10, epoch)), 8);
        assert.equal(byteAt(s, s.space.where(10, s.space.epoch())), 99, 'the new one the new');
        assert.equal(byteAt(s, s.space.where(10)), 99);
        assert.equal(s.space.release(0, 2 * F, epoch), true);
        whole(s, `raced in ${asked}`);
        s.keeper.close();
    }
});

test('releaseAll after detaches: the pins where they went let go of, each frame moved to freed and'
    + ' its old page given back, the table emptied, the charge balanced', async()=>{
    const s = await spaceOf(16, 12);
    assert.equal(s.space.map(0, 3 * F), 'ok');
    s.write(5, 1);
    const before = { taken: s.taken(), committed: s.space.figures().pages.committed };
    assert.equal(s.space.pin(0, 3 * F), 'ok');
    const first = s.space.epoch();
    assert.equal(s.space.detach(0, 2 * F, 4 * F), 'ok');
    // Pinned again after: the guest's fresh frame, detached again elsewhere.
    s.write(5, 2);
    assert.equal(s.space.pin(0, F), 'ok');
    assert.equal(s.space.pin(0, F), 'ok');
    assert.equal(s.space.detach(0, F, 8 * F), 'ok');
    // A frame moved to, itself moved on: its entry's frame holds no page of its own.
    assert.equal(s.space.pin(4 * F, F), 'ok');
    assert.equal(s.space.detach(4 * F, F, 10 * F), 'ok');
    assert.equal(byteAt(s, s.space.where(5, first)), 1);
    whole(s, 'three detaches under pins');
    assert.equal(s.space.figures().pinsNow, 6);
    assert.equal(s.space.releaseAll(), 6);
    // Frames 0 and 1 detached hold no page now; frame 4, moved on by its own detach, is
    // left mapped with its contents gone, as a detach leaves its range. Given back at
    // once, as nothing holds a delta.
    assert.deepEqual([s.taken(), s.space.figures().pages.committed],
        [before.taken - 2, before.committed + 1], 'the pages moved given back, their charge too');
    whole(s, 'every pin let go of');
    assert.deepEqual([s.space.figures().pinsNow, s.space.figures().pinned], [0, 0]);
    const looks = s.space.figures().movedLooks;
    s.space.where(5, first);
    assert.equal(s.space.figures().movedLooks, looks, 'no entry left: no frame marked');
    for (const to of [5, 8, 10])
    {
        assert.equal(s.space.map(to * F, F), 'ok', `frame ${to} moved to is free again`);
    }
    assert.deepEqual([s.read(5), s.read(4 * F + 5)], [0, 0], 'the frames detached read zeros');
    s.keeper.close();
});

test('a frame moved to, detached again and again: the pin taken before the first detach reads its'
    + ' page and lets it go by its epoch, however many hops later', async()=>{
    const s = await spaceOf(16, 12);
    assert.equal(s.space.map(0, F), 'ok');
    s.write(5, 1);
    const before = s.space.figures().pages.committed;
    assert.equal(s.space.pin(0, 10), 'ok');
    const e0 = s.space.epoch();
    const page = s.space.where(5);
    // The chain: frame 0 to 4, 4 to 8, 8 to 12 - each detach after the one before.
    for (const [from, to] of [[0, 4], [4, 8], [8, 12]])
    {
        assert.equal(s.space.detach(from * F, F, to * F), 'ok', `${from} to ${to}`);
    }
    assert.equal(s.space.epoch(), e0 + 3);
    whole(s, 'three hops');
    assert.equal(s.space.where(5, e0), page, 'the pin reads the page it pinned');
    assert.equal(byteAt(s, s.space.where(5, e0)), 1);
    assert.equal(s.space.runEnd(5, 10, e0), 10);
    assert.equal(s.space.where(5, e0), s.space.where(12 * F + 5), 'which lies in frame 12 now');
    assert.equal(s.space.release(0, 10, e0), true, 'let go of where it went');
    whole(s, 'released three hops on');
    assert.equal(s.space.figures().pinsNow, 0);
    // Frames 0, 4 and 8 each left mapped with no page by its detach; 12 unmapped.
    assert.deepEqual([s.taken(), s.space.figures().pages.committed], [0, before + 2]);
    const looks = s.space.figures().movedLooks;
    s.space.where(5, e0);
    assert.equal(s.space.figures().movedLooks, looks, 'every entry of the chain freed');
    assert.equal(s.space.map(12 * F, F), 'ok', 'the last frame moved to is free again');
    assert.equal(s.space.release(0, 10, e0), false, 'nothing left to let go of');
    s.keeper.close();
});

/** How long the look over a circle may take before it is called one that never ends. */
const CIRCLE_MS = 5000;

test('hops whose epochs a corrupt table makes a circle end within the entries in use', async()=>{
    // On a thread of its own: a look that never ended would block this one's loop,
    // and no timeout could end the test.
    const here = (/** @type {string} */ file)=>JSON.stringify(new URL(file, import.meta.url).href);
    const looking = new Worker(`
        import { parentPort } from 'node:worker_threads';
        import { FRAME_BYTES as F } from ${here('./frame-table.js')};
        import { spaceOf } from ${here('./frames.fixture.js')};
        const s = await spaceOf(16, 12);
        s.space.map(0, F);
        s.space.pin(0, 10);
        const detached = [[0, 4], [4, 8], [8, 12]].map(([from, to])=>s.space.detach(from * F, F,
            to * F));
        // The three entries found by their words (frame + 1, epoch, frame moved to),
        // then written as a circle 0 to 4 to 8 to 0 whose epochs each follow the one
        // before, as they do across the wrap at 2^32.
        const words = new Int32Array(s.memory.buffer, 0, F / 4);
        const entryOf = (frame, epoch, to)=>words.findIndex((word, i)=>word === frame + 1
            && words[i + 1] === epoch && words[i + 2] === to);
        const entries = [entryOf(0, 1, 4), entryOf(4, 2, 8), entryOf(8, 3, 12)];
        words[entries[0] + 1] = 0;
        words[entries[1] + 1] = 1400000000;
        words[entries[2] + 1] = 2800000000 | 0;
        words[entries[2] + 2] = 0;
        const looks = s.space.figures().movedLooks;
        const where = s.space.where(5, -1);
        const released = s.space.release(0, 10, -1);
        parentPort.postMessage({ detached, entries, where,
            looked: s.space.figures().movedLooks - looks, released });
        s.keeper.close();
    `, { eval: true });
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const answer = await Promise.race([
        new Promise((resolve, reject)=>{
            looking.once('message', resolve);
            looking.once('error', reject);
        }),
        new Promise(resolve=>{
            timer = setTimeout(resolve, CIRCLE_MS, null);
        }),
    ]);
    clearTimeout(timer);
    await looking.terminate();
    assert.notEqual(answer, null, `the look over the circle had not ended in ${CIRCLE_MS} ms`);
    const { detached, entries, where, looked, released } = /** @type {any} */ (answer);
    assert.deepEqual(detached, ['ok', 'ok', 'ok']);
    assert.ok(entries.every((/** @type {number} */ entry)=>entry > 0), 'each entry found');
    assert.ok(where >= 0, 'a look that ends');
    assert.equal(looked, 1);
    assert.equal(typeof released, 'boolean', 'and a release');
});
