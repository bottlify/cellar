/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An urgent reserve, one thread: room made by the keeper's own eviction, and
 * where it cannot be had a refusal that says why - at once where waiting cannot
 * help, after its bound where the bodies that would make room stay busy, at
 * once on a thread that may not wait. The wait across threads is in
 * `remote.itest.js`.
 */

import { asOnAPage, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { bodyOf, cacheOf, openTestKeeper } from './cache.fixture.js';
import { createReader } from './reader.js';
import { crashDisk } from './disk.fixture.js';
import { NoRoom } from './reader.js';
import { F_NO_DISK, F_ONLY_COPY, PLACE_WORDS, P_ID, REFUSED_BUSY, REFUSED_LARGE,
    REFUSED_NOTHING, REFUSED_NOT_READY } from './shared.js';

const KIB = 1024;
/** A body of a segment of its own: four of them fill the budget of 256 KiB. */
const LARGE = 60 * KIB;
const URGENT = { urgent: true };

/** A keeper whose ticks are the clock's: a refusal's look is remembered for one tick only. */
const realClock = { now: ()=>performance.now() };

/**
 * Whether `work` throws a `NoRoom` of `reason`, and how long it took, in ms.
 *
 * @param {() => unknown} work @param {string} reason
 */
const refusedFor = (work, reason)=>{
    const started = performance.now();
    assert.throws(work, (/** @type {any} */ e)=>e instanceof NoRoom && e instanceof RangeError
        && e.reason === reason);
    return performance.now() - started;
};

test('a full cache: an urgent reserve evicts the oldest idle bodies and is granted', async()=>{
    // The keeper's clock the test's: which body was read least recently is set by
    // its steps, and no idle rule of the real clock takes a body meanwhile.
    const { reader, step } = await cacheOf();
    for (const name of ['a', 'b', 'c', 'd'])
    {
        assert.equal(reader.put(name, bodyOf(LARGE, name.charCodeAt(0))), true);
        step(5);
    }
    reader.with('a', body=>body.length);
    const view = reader.reserve('e', LARGE, 0, URGENT);
    assert.ok(view !== null && view.length === LARGE);
    assert.equal(reader.commit('e'), true);
    assert.deepEqual(['a', 'b', 'c', 'd', 'e'].map(name=>reader.look(name)),
        ['hot', null, 'hot', 'hot', 'hot'], 'b, the least recently read, went');
    assert.equal(reader.put('f', bodyOf(LARGE, 6), 0, URGENT), true, 'a put the same');
    assert.equal(reader.look('c'), null);
});

test('an urgent reserve refused where waiting cannot help: at once, saying why', async()=>{
    const { reader, keeper } = await cacheOf(realClock);
    assert.ok(refusedFor(()=>reader.reserve('huge', 1 << 20, 0, URGENT), 'large') < 500);
    // Only copies with no disk, and memory held: nothing that can leave by itself.
    assert.equal(reader.put('a', bodyOf(LARGE, 1), F_ONLY_COPY | F_NO_DISK), true);
    assert.equal(reader.put('b', bodyOf(LARGE, 2), F_ONLY_COPY | F_NO_DISK), true);
    assert.ok(reader.hold('c', LARGE) !== null);
    assert.ok(reader.hold('d', LARGE) !== null);
    const before = reader.figures().refused;
    assert.ok(refusedFor(()=>reader.reserve('e', LARGE, 0, URGENT), 'nothing') < 500,
        'not waited for');
    assert.ok(refusedFor(()=>reader.hold('e', LARGE, URGENT), 'nothing') < 500);
    assert.equal(reader.figures().refused, before + 2, 'each counted refused');
    assert.deepEqual(['a', 'b'].map(name=>reader.look(name)), ['hot', 'hot'], 'nothing moved');
    // The keeper's own answer, as a remote keeper carries it.
    const place = new Int32Array(PLACE_WORDS);
    assert.equal(keeper.reserve('e', LARGE, 0, place), false);
    assert.equal(place[P_ID], -REFUSED_NOTHING);
    assert.equal(keeper.reserve('huge', 1 << 20, 0, place), false);
    assert.equal(place[P_ID], -REFUSED_LARGE);
    // A plain reserve answers null as before.
    assert.equal(reader.reserve('e', LARGE), null);
});

test('an urgent reserve whose room only a body read now makes waits its bound, then refuses'
    + ' as busy; the body read stays where it is', async()=>{
    const { reader, keeper } = await cacheOf(realClock);
    for (const name of ['a', 'b', 'c', 'd'])
    {
        assert.equal(reader.put(name, bodyOf(LARGE, 1), F_ONLY_COPY | F_NO_DISK), true);
    }
    // Read until a promise settles by another reader: held past the call, as a reader on
    // another thread holds it - holds of the asking reader's own no wait would end.
    const other = createReader({ shared: keeper.shared, keeper: keeper.calls });
    /** @type {(value?: unknown) => void} */
    let done = ()=>{};
    const reading = other.with('a', ()=>new Promise(resolve=>{
        done = resolve;
    }));
    reader.drop('b');
    assert.equal(reader.put('b', bodyOf(LARGE, 2)), true, 'one body that may go, read too');
    let doneB = /** @type {(value?: unknown) => void} */ (()=>{});
    const readingB = other.with('b', ()=>new Promise(resolve=>{
        doneB = resolve;
    }));
    const place = new Int32Array(PLACE_WORDS);
    assert.equal(keeper.reserve('e', LARGE, 0, place), false);
    assert.equal(place[P_ID], -REFUSED_BUSY, 'a body read: busy');
    const ms = refusedFor(()=>reader.reserve('e', LARGE, 0, URGENT), 'busy');
    assert.ok(ms >= 990 && ms < 5000, `waited its bound: ${ms.toFixed(0)} ms`);
    assert.equal(reader.look('b'), 'hot', 'the body read kept');
    doneB();
    await readingB;
    done();
    await reading;
    assert.ok(reader.reserve('e', LARGE, 0, URGENT) !== null, 'its reader gone, b goes for it');
    assert.equal(reader.look('b'), null);
});

test('on a thread that may not wait an urgent reserve still makes room by eviction, and where'
    + ' the bodies that would make it are busy refuses at once, saying so', async()=>{
    const { reader, keeper } = await cacheOf(realClock);
    for (const name of ['a', 'b', 'c', 'd'])
    {
        assert.equal(reader.put(name, bodyOf(LARGE, 1)), true);
    }
    // Read by another reader, as by another thread: a wait could see them end.
    const other = createReader({ shared: keeper.shared, keeper: keeper.calls });
    assert.ok(asOnAPage(()=>reader.reserve('e', LARGE, 0, URGENT)) !== null, 'one evicted');
    reader.commit('e');
    /** @type {Array<(value?: unknown) => void>} */
    const done = [];
    const reads = ['b', 'c', 'd', 'e'].map(name=>other.with(name, ()=>new Promise(resolve=>{
        done.push(resolve);
    })));
    const ms = asOnAPage(()=>refusedFor(()=>reader.reserve('f', LARGE, 0, URGENT),
        'cannot-wait'));
    assert.ok(ms < 500, 'not waited');
    for (const resolve of done)
    {
        resolve();
    }
    await Promise.all(reads);
});

test('an urgent reserve whose room the disk refused: refused at once as the disk\'s', async()=>{
    const { reader } = await cacheOf({ ...realClock, disk: crashDisk(), diskBytes: KIB });
    for (const name of ['a', 'b', 'c', 'd'])
    {
        assert.equal(reader.put(name, bodyOf(LARGE, 1), F_ONLY_COPY), true);
    }
    assert.ok(refusedFor(()=>reader.reserve('e', LARGE, 0, URGENT), 'disk') < 500);
    assert.deepEqual(['a', 'b', 'c', 'd'].map(name=>reader.look(name)),
        ['hot', 'hot', 'hot', 'hot'], 'every only copy kept');
});

test('a keeper on this thread whose first pack has not opened: an only copy that must go to the'
    + ' disk for room is refused at once as not ready - the open ends on a turn of this thread\'s'
    + ' loop, which a wait never gives - and granted once the pack is open', async()=>{
    const keeper = await openTestKeeper({ budget: 256 * KIB, segmentBytes: 64 * KIB,
        disk: crashDisk(), ...realClock });
    const reader = createReader({ shared: keeper.shared, keeper: keeper.calls });
    for (const name of ['a', 'b', 'c', 'd'])
    {
        assert.equal(reader.put(name, bodyOf(LARGE, 1), F_ONLY_COPY), true);
    }
    const before = keeper.figures().packNotOpen;
    const place = new Int32Array(PLACE_WORDS);
    assert.equal(keeper.reserve('e', LARGE, 0, place), false);
    assert.equal(place[P_ID], -REFUSED_NOT_READY);
    let message = '';
    const ms = refusedFor(()=>{
        try
        {
            reader.reserve('e', LARGE, 0, URGENT);
        }
        catch (e){
            message = /** @type {Error} */ (e).message;
            throw e;
        }
    }, 'not-ready');
    assert.ok(ms < 500, `not waited: ${ms.toFixed(0)} ms`);
    assert.match(message, /await `keeper\.ready\(\)`, or reserve from another thread/);
    assert.ok(keeper.figures().packNotOpen > before, 'refused for no pack open');
    await keeper.ready();
    assert.ok(reader.reserve('e', LARGE, 0, URGENT) !== null, 'the pack open: a went to it');
    assert.equal(reader.look('a'), 'cold');
});

test('no pack open yet is said for every refusal of the tick, the ones its remembered walk'
    + ' answers without a look included', async()=>{
    const keeper = await openTestKeeper({ budget: 256 * KIB, segmentBytes: 64 * KIB,
        disk: crashDisk(), now: ()=>0 });
    const reader = createReader({ shared: keeper.shared, keeper: keeper.calls });
    for (const name of ['a', 'b', 'c', 'd'])
    {
        assert.equal(reader.put(name, bodyOf(LARGE, 1), F_ONLY_COPY), true);
    }
    const place = new Int32Array(PLACE_WORDS);
    assert.equal(keeper.reserve('e', LARGE, 0, place), false);
    assert.equal(place[P_ID], -REFUSED_NOT_READY, 'the look');
    const notOpen = keeper.figures().packNotOpen;
    for (let n = 0; n < 3; n++)
    {
        assert.equal(keeper.reserve('e', LARGE, 0, place), false);
        assert.equal(place[P_ID], -REFUSED_NOT_READY, `remembered refusal ${n}`);
    }
    assert.equal(keeper.figures().packNotOpen, notOpen, 'no write tried again in the tick');
});

test('once the pack is open, a refusal in the same tick is not said not ready: the walk it'
    + ' remembers is of before the open', async()=>{
    const keeper = await openTestKeeper({ budget: 256 * KIB, segmentBytes: 64 * KIB,
        disk: crashDisk(), now: ()=>0 });
    const reader = createReader({ shared: keeper.shared, keeper: keeper.calls });
    for (const name of ['a', 'b', 'c', 'd'])
    {
        assert.equal(reader.put(name, bodyOf(LARGE, 1), F_ONLY_COPY), true);
    }
    const place = new Int32Array(PLACE_WORDS);
    assert.equal(keeper.reserve('e', LARGE, 0, place), false);
    assert.equal(place[P_ID], -REFUSED_NOT_READY);
    await keeper.ready();
    const granted = keeper.reserve('e', LARGE, 0, place);
    assert.ok(granted || place[P_ID] !== -REFUSED_NOT_READY, 'a pack open: not ready no more');
});
