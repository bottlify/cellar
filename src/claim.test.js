/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A lookup that claims a name on a miss (`Reader.claim`), one thread: the
 * claim is a state of the name's record in the index, held by its claimer's
 * identity, lifted by its put, its give-up or its thread said gone, and seen
 * by every other reader as the name being made.
 */

import assert from 'node:assert/strict';
import { test } from './test.fixture.js';
import { bodyOf, openTestKeeper } from './cache.fixture.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { NoRoom, createReader } from './reader.js';
import { allocatedWhere, bytesPerCall } from './allocation.fixture.js';
import { memoryDisk } from './disk.fixture.js';
import { CLAIMED, R_OWNER, R_STATE, stateOf, viewIndex } from './shared.js';

const KIB = 1024;

/**
 * A keeper with entries for readers, a table of identities and `count`
 * readers on this thread, each of an identity of its own.
 *
 * @param {number} [count] @param {Partial<import('./keeper.js').KeeperOptions>} [options]
 */
const claimersOf = async(count = 2, options = {})=>{
    const keeper = await openTestKeeper({ budget: 512 * KIB, segmentBytes: 64 * KIB,
        coldAfterMs: 1e9, disk: null, readers: { places: 8, slots: 8 }, ...options });
    const identities = openIdentities({
        memory: new SharedArrayBuffer(identitiesBytes({ count: 8 })), at: 0,
        count: 8 });
    const readers = Array.from({ length: count }, ()=>{
        const identity = identities.join();
        return { identity, reader: createReader({ shared: keeper.shared, keeper: keeper.calls,
            identity }) };
    });
    return { keeper, identities, readers };
};

/** The state of the record `name` leads to, and its owner. @param {any} keeper @param {string} name */
const recordOf = (keeper, name)=>{
    const index = viewIndex(keeper.shared);
    const id = index.find(name);
    return id < 0 ? null : { id, state: stateOf(index.cover(id)[index.at(id) + R_STATE]),
        owner: index.cover(id)[index.at(id) + R_OWNER] };
};

test('a miss claims the name for its caller: another reader is told it is being made, with no'
    + ' call to the keeper, until the claimer\'s put, whose body it then finds', async()=>{
    const { keeper, readers: [a, b] } = await claimersOf();
    assert.equal(a.reader.claim('region/1'), 'claimed');
    assert.deepEqual(recordOf(keeper, 'region/1')?.state, CLAIMED);
    assert.equal(recordOf(keeper, 'region/1')?.owner, a.identity.id);
    const claimsBefore = keeper.figures().claims;
    assert.equal(b.reader.claim('region/1'), 'making');
    assert.equal(keeper.figures().claims, claimsBefore, 'answered from the index, the keeper'
        + ' not asked');
    assert.equal(a.reader.claim('region/1'), 'claimed', 'its own claim is its own still');
    assert.equal(b.reader.look('region/1'), null, 'a claim is no body');
    assert.equal(b.reader.with('region/1', body=>body.length), undefined);
    assert.deepEqual(b.reader.names('region/'), []);
    assert.equal(keeper.figures().claiming, 1);
    const replaced = keeper.figures().replaced;
    assert.equal(a.reader.put('region/1', bodyOf(300, 1)), true);
    assert.equal(keeper.figures().replaced, replaced, 'the claim\'s record is the body\'s: no'
        + ' record retired for it');
    assert.equal(keeper.figures().claiming, 0);
    assert.equal(b.reader.claim('region/1'), 'hot');
    assert.equal(b.reader.with('region/1', body=>body[7]), bodyOf(300, 1)[7]);
    assert.equal(a.reader.figures().claimed, 1);
    assert.equal(b.reader.figures().making, 1);
});

test('a claimer that gives up, or closes its reader, lifts its claim: the next reader claims'
    + ' the name', async()=>{
    const { keeper, readers: [a, b] } = await claimersOf();
    assert.equal(a.reader.claim('region/2'), 'claimed');
    assert.equal(b.reader.claim('region/2'), 'making');
    a.reader.abandon('region/2');
    assert.equal(keeper.figures().claiming, 0);
    assert.equal(a.reader.claim('region/9'), 'claimed');
    a.reader.close();
    assert.equal(keeper.figures().claiming, 0, 'a reader closed lifts its claims');
    assert.equal(b.reader.claim('region/2'), 'claimed');
    assert.throws(()=>b.reader.commit('region/2'), /claimed here, not reserved/);
    assert.equal(b.reader.put('region/2', bodyOf(100, 2)), true);
    assert.equal(b.reader.claim('region/2'), 'hot');
    // A reader closed claims nothing more, refused as its other calls are.
    assert.throws(()=>a.reader.claim('region/2'), /cache: this reader is closed/);
    await assert.rejects(a.reader.claimAsync('region/10', 100), /cache: this reader is closed/);
    assert.throws(()=>a.reader.with('region/2', ()=>Promise.resolve()),
        /cache: this reader is closed/, 'the same error a long hold of it meets');
});

test('a claim whose claimer is said gone is lifted by the repair, whoever says it', async()=>{
    const { keeper, identities, readers: [a, b] } = await claimersOf(3);
    assert.equal(a.reader.claim('region/3'), 'claimed');
    // A reservation of its, room taken and not committed, goes back too.
    assert.ok(a.reader.reserve('region/4', 1000));
    assert.equal(b.reader.claim('region/4'), 'making', 'a name reserved is being made');
    identities.gone(a.identity.id);
    assert.equal(keeper.figures().takenBackGone, 2);
    assert.equal(keeper.figures().claiming, 0);
    assert.equal(b.reader.claim('region/3'), 'claimed');
    assert.equal(b.reader.claim('region/4'), 'claimed');
    identities.gone(a.identity.id);
    assert.equal(keeper.figures().takenBackGone, 2, 'said gone again: nothing twice');
    assert.equal(b.reader.put('region/4', bodyOf(1000, 4)), true);
});

test('a claim found held by a thread said gone, which no repair here took back, is lifted by'
    + ' the claim that finds it', async()=>{
    const { keeper, identities, readers: [a] } = await claimersOf(1);
    const identity = identities.join();
    const index = viewIndex(keeper.shared);
    // The claim made straight through the keeper, as one whose answer came after its
    // thread was said gone.
    const place = new Int32Array(4);
    assert.equal(keeper.claim('region/5', identity.id, place), true);
    identities.fence(identity.id);
    assert.equal(stateOf(index.cover(place[0])[index.at(place[0]) + R_STATE]), CLAIMED);
    assert.equal(a.reader.claim('region/5'), 'claimed');
    assert.equal(keeper.figures().takenBackGone, 1);
});

test('a put refused for room keeps the claim; a plain put of another overtakes it', async()=>{
    const { keeper, readers: [a, b] } = await claimersOf(2, { budget: 64 * KIB });
    assert.equal(a.reader.claim('region/6'), 'claimed');
    assert.equal(a.reader.put('region/6', bodyOf(128 * KIB, 6)), false, 'larger than the budget');
    assert.equal(b.reader.claim('region/6'), 'making', 'still claimed');
    assert.equal(b.reader.put('region/6', bodyOf(100, 7)), true, 'a put that claimed nothing'
        + ' writes the name, as a write overtakes a reservation');
    assert.equal(a.reader.claim('region/6'), 'hot', 'its claim overtaken: let go of here, the'
        + ' body found');
    assert.equal(a.reader.put('region/6', bodyOf(100, 8)), true, 'a put writes anew');
    assert.equal(b.reader.with('region/6', body=>body[3]), bodyOf(100, 8)[3]);
    assert.equal(keeper.figures().claiming, 0);
    const index = viewIndex(keeper.shared);
    for (let id = 0; id < index.header[0]; id++)
    {
        assert.notEqual(stateOf(index.cover(id)[index.at(id) + R_STATE]), CLAIMED, `record ${id}`);
    }
});

test('a claim needs its reader\'s identity, and a name the index has no record for is NoRoom',
    async()=>{
        const { keeper } = await claimersOf(0);
        const plain = createReader({ shared: keeper.shared, keeper: keeper.calls });
        assert.throws(()=>plain.claim('region/7'), /identity/);
        assert.ok(new NoRoom('x', 0, 'record') instanceof RangeError);
    });

test('a claim\'s age shows: the oldest claim held, in the keeper\'s figures', async()=>{
    let clock = 0;
    const { keeper, readers: [a] } = await claimersOf(1, { now: ()=>clock });
    assert.equal(keeper.figures().oldestClaimMs, null);
    assert.equal(a.reader.claim('region/8'), 'claimed');
    clock += 5000;
    keeper.sweep();
    assert.equal(keeper.figures().claiming, 1);
    assert.ok((keeper.figures().oldestClaimMs ?? 0) >= 5000);
});

test('a claim taken back by the keeper - abandonAfterMs, a release of its prefix - lifts it',
    async()=>{
        let clock = 0;
        const { keeper, readers: [a, b] } = await claimersOf(2, { now: ()=>clock,
            abandonAfterMs: 1000 });
        assert.equal(a.reader.claim('owner/1/x'), 'claimed');
        assert.equal(a.reader.claim('other/y'), 'claimed');
        assert.deepEqual(keeper.release('owner/1/'), { bodies: 0, bytes: 0, waiting: 0 },
            'a claim is no body');
        assert.equal(b.reader.claim('owner/1/x'), 'claimed');
        clock += 2000;
        keeper.sweep();
        assert.equal(b.reader.claim('other/y'), 'claimed', 'taken back past abandonAfterMs');
        const late = a.reader.figures().late;
        assert.equal(a.reader.put('other/y', bodyOf(10, 1)), false, 'its claim taken back: too'
            + ' late, nothing written over the claim another holds now');
        assert.equal(a.reader.figures().late, late + 1);
        assert.equal(a.reader.claim('other/y'), 'making', 'b\'s claim stands');
    });

test('a hit costs what it did: a read of a body put after a claim, by a reader of claims, makes'
    + ' nothing on the heap', async()=>{
    const { readers: [a, b] } = await claimersOf();
    assert.equal(a.reader.claim('glyphs'), 'claimed');
    assert.equal(a.reader.put('glyphs', bodyOf(64, 3)), true);
    let sum = 0;
    let around = 0;
    const first8 = (/** @type {Uint8Array} */ body)=>body[0] + body[7];
    const bytes = await bytesPerCall(()=>{
        sum += b.reader.with('glyphs', first8) ?? 0;
        return undefined;
    }, { calls: 4000, empty: ()=>{
        around++;
        return undefined;
    } });
    assert.ok(sum > 0 && around > 0);
    assert.ok(bytes < 16, `${bytes.toFixed(1)} bytes a read: ${allocatedWhere()}`);
});

test('a page put out over a claimed name overtakes the claim, as a newer write: the claimer\'s'
    + ' put after it writes nothing, answers true and counts it superseded; its reserve is null',
async()=>{
    const { keeper, readers: [a, b] } = await claimersOf(2, { disk: memoryDisk() });
    assert.equal(await keeper.ready(), true);
    assert.equal(a.reader.claim('page/1'), 'claimed');
    assert.equal(a.reader.claim('page/2'), 'claimed');
    const page = bodyOf(512, 9);
    assert.equal(keeper.evict('page/1', page), true);
    assert.equal(keeper.evict('page/2', page), true);
    assert.equal(keeper.figures().claiming, 0);
    const superseded = a.reader.figures().superseded;
    assert.equal(a.reader.put('page/1', bodyOf(512, 1)), true);
    assert.equal(a.reader.reserve('page/2', 512), null);
    assert.equal(a.reader.figures().superseded, superseded + 2);
    const back = new Uint8Array(512);
    assert.equal(keeper.restore('page/1', back), true);
    assert.deepEqual(back, page, 'the page, not the claimer\'s body');
    assert.equal(b.reader.claim('page/1'), 'cold');
    assert.equal(a.reader.put('page/1', bodyOf(512, 1)), true, 'a put after it, its claim'
        + ' gone, writes as any put');
    assert.equal(b.reader.with('page/1', body=>body[5]), bodyOf(512, 1)[5]);
});

test('a closed reader refuses every call, a look included, with one error; what it reserved,'
    + ' held or claimed is given up, and figures still answer', async()=>{
    const { keeper, readers: [a, b] } = await claimersOf();
    assert.equal(a.reader.put('closed/body', bodyOf(100, 1)), true);
    assert.ok(a.reader.reserve('closed/reserved', 100));
    assert.ok(a.reader.hold('closed/held', 100));
    assert.equal(a.reader.claim('closed/claimed'), 'claimed');
    a.reader.close();
    a.reader.close();
    assert.equal(keeper.figures().claiming, 0);
    for (const name of ['closed/reserved', 'closed/held', 'closed/claimed'])
    {
        assert.equal(b.reader.claim(name), 'claimed', `${name} given up`);
    }
    const closed = /cache: this reader is closed/;
    const body = bodyOf(10, 2);
    /** @type {[string, () => unknown][]} */
    const calls = [
        ['look', ()=>a.reader.look('closed/body')],
        ['with', ()=>a.reader.with('closed/body', read=>read.length)],
        ['names', ()=>a.reader.names('closed/')],
        ['countNames', ()=>a.reader.countNames('closed/')],
        ['waitFor', ()=>a.reader.waitFor('closed/body', 10)],
        ['claim', ()=>a.reader.claim('closed/other')],
        ['reserve', ()=>a.reader.reserve('closed/other', 10)],
        ['hold', ()=>a.reader.hold('closed/other', 10)],
        ['put', ()=>a.reader.put('closed/other', body)],
        ['commit', ()=>a.reader.commit('closed/reserved')],
        ['abandon', ()=>a.reader.abandon('closed/reserved')],
        ['drop', ()=>a.reader.drop('closed/body')],
        ['dropPrefix', ()=>a.reader.dropPrefix('closed/')],
        ['coolNow', ()=>a.reader.coolNow('closed/body')],
        ['keep', ()=>a.reader.keep('closed/body')],
        ['unkeep', ()=>a.reader.unkeep('closed/body')],
    ];
    for (const [what, call] of calls)
    {
        assert.throws(call, closed, what);
    }
    for (const [what, call] of /** @type {[string, () => Promise<unknown>][]} */ ([
        ['waitForAsync', ()=>a.reader.waitForAsync('closed/body', 10)],
        ['claimAsync', ()=>a.reader.claimAsync('closed/other', 10)],
        ['keepLater', ()=>a.reader.keepLater('closed/body')],
    ]))
    {
        await assert.rejects(call(), closed, what);
    }
    assert.equal(typeof a.reader.figures().claimed, 'number');
    assert.equal(b.reader.look('closed/body'), 'hot', 'the body stays: a close drops nothing');
});

test('a timeout no wait takes is refused before the claim, by claim and claimAsync alike',
    async()=>{
        const { keeper, readers: [a, b] } = await claimersOf();
        for (const bad of [NaN, 'soon'])
        {
            assert.throws(()=>a.reader.claim('timeout/1', /** @type {any} */ (bad)), RangeError);
            await assert.rejects(a.reader.claimAsync('timeout/1', /** @type {any} */ (bad)),
                RangeError);
        }
        assert.equal(recordOf(keeper, 'timeout/1'), null, 'the index holds no claim of it');
        assert.equal(b.reader.claim('timeout/1'), 'claimed', 'another reader claims it');
        // A negative timeout is a deadline past, as `deadlineOf` says: no wait, for both.
        assert.equal(a.reader.claim('timeout/1', -1), 'making');
        assert.equal(await a.reader.claimAsync('timeout/1', -1), 'making');
    });

/**
 * `reader.madeAsync(name, …)` started, and how long it took to settle.
 *
 * @param {ReturnType<typeof createReader>} reader @param {string} name @param {number} timeoutMs
 */
const timedMade = (reader, name, timeoutMs)=>{
    const from = performance.now();
    return reader.madeAsync(name, timeoutMs).then(got=>({ got, ms: performance.now() - from }));
};

test('a wait for a name\'s making ends as the making does: a reserve given up answers null at'
    + ' once, one committed answers hot', async()=>{
    const { readers: [a, b] } = await claimersOf();
    assert.ok(a.reader.reserve('made/1', 100));
    const given = timedMade(b.reader, 'made/1', 10_000);
    setTimeout(()=>a.reader.abandon('made/1'), 20);
    const one = await given;
    assert.equal(one.got, null, 'given up: no body came');
    assert.ok(one.ms < 2000, `ended at the give-up, not the timeout: ${one.ms.toFixed(0)} ms`);
    const place = a.reader.reserve('made/2', 100);
    assert.ok(place);
    const committed = timedMade(b.reader, 'made/2', 10_000);
    setTimeout(()=>a.reader.commit('made/2'), 20);
    const two = await committed;
    assert.equal(two.got, 'hot');
    assert.ok(two.ms < 2000, `${two.ms.toFixed(0)} ms`);
    // A claim's making the same: given up, null.
    assert.equal(a.reader.claim('made/3'), 'claimed');
    const claimed = timedMade(b.reader, 'made/3', 10_000);
    setTimeout(()=>a.reader.abandon('made/3'), 20);
    assert.equal((await claimed).got, null);
});

test('a wait for a name\'s making ends with null where the keeper takes the reserve back',
    async()=>{
        let clock = 0;
        const { keeper, readers: [a, b] } = await claimersOf(2, { now: ()=>clock,
            abandonAfterMs: 1000 });
        assert.ok(a.reader.reserve('made/back', 100));
        const waited = timedMade(b.reader, 'made/back', 10_000);
        setTimeout(()=>{
            clock += 2000;
            keeper.sweep();
        }, 20);
        const back = await waited;
        assert.equal(back.got, null, 'taken back: no body came');
        assert.ok(back.ms < 2000, `${back.ms.toFixed(0)} ms`);
        assert.equal(a.reader.commit('made/back'), false, 'its writer too late');
    });

test('a wait for a name\'s making answers at once where nobody makes it, and says making where'
    + ' its time ran out; blocking or not', async()=>{
    const { readers: [a, b] } = await claimersOf();
    assert.equal(b.reader.made('made/none', 1000), null, 'no making, no body: at once');
    assert.equal(await b.reader.madeAsync('made/none', 1000), null);
    assert.equal(a.reader.put('made/there', bodyOf(50, 1)), true);
    assert.equal(b.reader.made('made/there', 1000), 'hot');
    assert.ok(a.reader.reserve('made/slow', 100));
    assert.equal(b.reader.made('made/slow', 10), 'making');
    assert.equal(await b.reader.madeAsync('made/slow', 10), 'making');
    assert.equal(await a.reader.madeAsync('made/slow', 10), 'making', 'its own making too');
    assert.throws(()=>b.reader.made('made/slow', NaN), RangeError);
    await assert.rejects(b.reader.madeAsync('made/slow', /** @type {any} */ ('soon')), RangeError);
    a.reader.commit('made/slow');
    assert.equal(b.reader.made('made/slow', 10), 'hot');
});
