/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { ACCOUNT_UNIT, RUN_HOLDER, createAccountMemory, openAccount,
    openCharge } from './account.js';
import { bodyOf, cacheOf, controlOf } from './cache.fixture.js';
import { memoryDisk } from './disk.fixture.js';

const KIB = 1024;
const MIB = 1024 * KIB;

test('memory declared by kind is grown and shrunk through the account, refused past its limit',
    ()=>{
        const memory = createAccountMemory({ limit: 1 * MIB, kinds: { cache: Infinity,
            guest: Infinity } });
        /** @type {any[]} */
        const refusals = [];
        const account = openAccount(memory, { onRefused: refusal=>refusals.push(refusal) });
        assert.equal(account.take(624 * KIB, 'guest'), true);
        assert.equal(account.take(400 * KIB, 'cache'), true);
        assert.equal(account.take(ACCOUNT_UNIT, 'guest'), false, 'the limit reached');
        account.give(100 * KIB, 'guest');
        assert.equal(account.take(100 * KIB, 'guest'), true, 'what was given back is room again');
        const report = account.figures();
        assert.equal(report.limit, 1 * MIB);
        assert.equal(report.used, 1 * MIB);
        assert.equal(report.refused, 1);
        assert.deepEqual(report.kinds.guest,
            { bytes: 624 * KIB, ceiling: null, bytesPeak: 624 * KIB, refused: 1 });
        assert.equal(report.kinds.cache.bytes, 400 * KIB);
        assert.deepEqual(refusals, [{ kind: 'guest', bytes: ACCOUNT_UNIT, used: 1 * MIB,
            limit: 1 * MIB }]);
        assert.throws(()=>account.take(1, 'texels'), /no kind texels/);
    });

test('a kind\'s ceiling bounds it inside the limit; the other kinds keep the rest', ()=>{
    const memory = createAccountMemory({ limit: 1 * MIB, kinds: { cache: 256 * KIB,
        guest: Infinity } });
    const account = openAccount(memory);
    assert.equal(account.bound('cache'), 256 * KIB);
    assert.equal(account.bound('guest'), 1 * MIB);
    assert.equal(account.take(256 * KIB, 'cache'), true);
    assert.equal(account.fits(ACCOUNT_UNIT, 'cache'), false);
    assert.equal(account.take(ACCOUNT_UNIT, 'cache'), false, 'past its ceiling');
    assert.equal(account.take(768 * KIB, 'guest'), true, 'the rest is the others\'');
    assert.equal(openAccount(createAccountMemory({ limit: Infinity,
        kinds: { a: Infinity } })).bound('a'),
    Infinity);
});

test('each holder\'s part is counted apart, moved, and given back whole by release', ()=>{
    const memory = createAccountMemory({ limit: 64 * MIB, kinds: { guest: Infinity,
        engine: Infinity } });
    const run = openAccount(memory);
    const holder = run.claim();
    assert.notEqual(holder, RUN_HOLDER);
    const process = openAccount(memory, { holder });
    assert.equal(process.take(3 * MIB, 'guest'), true);
    assert.equal(process.take(1 * MIB, 'engine'), true);
    assert.deepEqual(run.figures().holders, { [holder]: { guest: 3 * MIB, engine: 1 * MIB } });
    process.move(1 * MIB, 'guest', RUN_HOLDER);
    assert.equal(process.heldBy('guest'), 2 * MIB);
    assert.equal(run.heldBy('guest'), 1 * MIB);
    assert.equal(run.used(), run.figures().used, 'of every kind, by all');
    assert.equal(process.used(), run.used());
    assert.ok(run.used() >= 3 * MIB);
    assert.throws(()=>process.give(10 * MIB, 'engine'), RangeError,
        'no more than its holder holds');
    assert.equal(run.figures().used, 4 * MIB, 'and nothing given');
    process.give(1 * MIB, 'engine');
    assert.equal(run.figures().used, 3 * MIB);
    assert.equal(run.release(holder), 2 * MIB);
    assert.equal(run.figures().used, 1 * MIB, 'what the run holds stays');
    assert.deepEqual(run.figures().holders, {});
    assert.equal(run.claim(), holder, 'a released holder is claimed again');
});

test('a take that does not fit asks for room once, and is taken where room was made', ()=>{
    const memory = createAccountMemory({ limit: 1 * MIB, kinds: { cache: Infinity,
        guest: Infinity } });
    const cache = openAccount(memory);
    cache.take(512 * KIB, 'cache');
    /** @type {number[]} */
    const asked = [];
    const guest = openAccount(memory, { room: bytes=>{
        asked.push(bytes);
        cache.give(Math.min(bytes, cache.heldBy('cache')), 'cache');
        return true;
    } });
    assert.equal(guest.take(768 * KIB, 'guest'), true);
    assert.deepEqual(asked, [768 * KIB], 'room for what it wants');
    assert.equal(guest.take(512 * KIB, 'guest'), false, 'no room left to make');
    const report = guest.figures();
    assert.deepEqual([report.roomAsked, report.roomMade, report.refused], [2, 1, 1]);
});

test('what cannot be done without is taken past the limit: counted, the account over it, told',
    ()=>{
        const memory = createAccountMemory({ limit: 64 * KIB, kinds: { translation: Infinity } });
        /** @type {any[]} */
        const told = [];
        const account = openAccount(memory, { onOverdrawn: one=>told.push(one) });
        const charge = openCharge(account, 'translation');
        assert.equal(charge.take(64 * KIB), true);
        assert.equal(charge.take(ACCOUNT_UNIT), false, 'the limit reached');
        charge.overdraw(ACCOUNT_UNIT);
        const report = account.figures();
        assert.equal(report.used, 68 * KIB, 'held past the limit, never uncounted');
        assert.equal(report.overdrawn, 1);
        assert.deepEqual(told, [{ kind: 'translation', bytes: ACCOUNT_UNIT, used: 68 * KIB,
            limit: 64 * KIB,
            ceiling: null, overLimit: true, overCeiling: false }]);
        charge.give(68 * KIB);
        assert.equal(account.figures().used, 0);
    });

test('a charge of any size takes whole units only where its sum crosses one, weighed', ()=>{
    const account = openAccount(createAccountMemory({ limit: 1 * MIB,
        kinds: { translation: Infinity } }));
    const charge = openCharge(account, 'translation', 4);
    assert.equal(charge.take(100), true);
    assert.equal(charge.take(100), true);
    assert.equal(account.figures().used, ACCOUNT_UNIT, '800 bytes weighed: one unit');
    assert.equal(charge.take(1024), true);
    assert.equal(account.figures().used, 2 * ACCOUNT_UNIT);
    charge.give(1224);
    assert.equal(account.figures().used, 0);
    assert.equal(charge.held(), 0);
});

test('a take past the limit or its kind\'s ceiling asks for no room:'
    + ' refused, not a pressure refusal', ()=>{
    const memory = createAccountMemory({ limit: 8 * MIB,
        kinds: { cache: 4 * MIB, guest: 4 * MIB } });
    let asked = 0;
    const account = openAccount(memory, { room: ()=>{
        asked++;
        return true;
    } });
    assert.equal(account.take(9 * MIB, 'guest'), false, 'past the limit itself');
    assert.equal(account.take(5 * MIB, 'guest'), false, 'past the kind\'s ceiling');
    const report = account.figures();
    assert.equal(asked, 0, 'no room the cache makes could fit either take');
    assert.deepEqual([report.refused, report.roomAsked, report.roomMade], [2, 0, 0]);
    assert.equal(report.kinds.guest.refused, 2);
});

test('the keeper\'s segments are a kind of the account: a take of another that does not fit '
    + 'has cold bodies go, and is refused only where none can', async()=>{
    // The keeper's own memory beside the limit's room, as it holds it of the limit.
    /** @param {{ reader: any }} cache */
    const fill = ({ reader: into })=>{
        for (let n = 0; n < 16; n++)
        {
            into.put(`b/${n}`, bodyOf(16 * KIB, n));
        }
    };
    const memory = createAccountMemory({ limit: 512 * KIB + await controlOf({}, fill),
        kinds: { cache: 256 * KIB, guest: Infinity, control: Infinity } });
    const { keeper, reader } = await cacheOf({ account: memory });
    const room = (/** @type {number} */ bytes)=>keeper.makeRoom(bytes);
    const guest = openAccount(memory, { room });
    // Four segments of 64 KiB, filled: the cache at its ceiling.
    for (let n = 0; n < 16; n++)
    {
        assert.equal(reader.put(`b/${n}`, bodyOf(16 * KIB, n)), true);
    }
    assert.equal(guest.figures().kinds.cache.bytes, 256 * KIB,
        'the segments, counted in the account');
    assert.equal(guest.take(256 * KIB, 'guest'), true, 'within the limit: nothing goes');
    assert.equal(keeper.figures().roomAsked, 0);
    // One body read all along: its segment cannot go.
    const kept = reader.with('b/0', body=>{
        assert.equal(guest.take(128 * KIB, 'guest'), true, 'two segments let go for it');
        return body.length;
    });
    assert.equal(kept, 16 * KIB);
    assert.equal(reader.look('b/0'), 'hot', 'the body read stays');
    assert.equal(reader.look('b/15'), 'hot',
        'the most recently read stays: only what was needed went');
    assert.equal(reader.look('b/4'), null, 'the least recently read went');
    const figures = keeper.figures();
    assert.equal(figures.segmentBytes, 128 * KIB);
    assert.equal(figures.account.kinds.cache.bytes, 128 * KIB);
    assert.equal(figures.account.kinds.guest.bytes, 384 * KIB);
    assert.deepEqual([figures.roomAsked, figures.roomMade], [1, 1]);
    // Everything read at once: no room can be made, and the take fails.
    const ids = [0, 12, 13, 14, 15].filter(n=>reader.look(`b/${n}`) === 'hot');
    const refused = ids.reduce((/** @type {() => boolean} */ inner, n)=>()=>/** @type {boolean} */ (
        reader.with(`b/${n}`, ()=>inner())), ()=>guest.take(128 * KIB, 'guest'))();
    assert.equal(refused, false);
    assert.equal(keeper.figures().roomRefused, 1);
    assert.equal(guest.figures().refused, 1);
});

test('held memory pins only its own room: a take of another kind has every segment of bodies go'
    + ' around a scratch held among them', async()=>{
    /** @param {{ reader: any }} cache */
    const fill = ({ reader: into })=>{
        for (let n = 0; n < 20; n++)
        {
            into.put(`b/${n}`, bodyOf(4 * KIB, n));
        }
        const held = into.hold('scratch/1', 4 * KIB);
        held?.fill(7);
        for (let n = 20; n < 64; n++)
        {
            into.put(`b/${n}`, bodyOf(4 * KIB, n));
        }
    };
    const memory = createAccountMemory({ limit: 256 * KIB + await controlOf({ disk: memoryDisk() },
        fill),
    kinds: { cache: 256 * KIB, guest: Infinity, control: Infinity } });
    const { keeper, reader } = await cacheOf({ account: memory, disk: memoryDisk() });
    const guest = openAccount(memory, { room: bytes=>keeper.makeRoom(bytes) });
    let n = 0;
    for (; n < 20; n++)
    {
        assert.equal(reader.put(`b/${n}`, bodyOf(4 * KIB, n)), true);
    }
    const scratch = reader.hold('scratch/1', 4 * KIB);
    assert.ok(scratch);
    scratch.fill(7);
    for (; n < 64; n++)
    {
        assert.equal(reader.put(`b/${n}`, bodyOf(4 * KIB, n)), true);
    }
    assert.equal(guest.take(252 * KIB, 'guest'), true, 'every byte but the scratch\'s');
    const figures = keeper.figures();
    assert.equal(figures.segmentBytes, 4 * KIB, 'the scratch\'s page, not a segment of 64 KiB');
    assert.equal(figures.hot, 1);
    assert.deepEqual([...scratch], Array(4 * KIB).fill(7), 'still its holder\'s, where it was');
    assert.equal(reader.look('b/0'), 'cold', 'the bodies on the disk');
    assert.equal(reader.look('b/63'), 'cold');
});

test('a keeper with a budget alone holds an account of its own', async()=>{
    const { keeper } = await cacheOf({ budget: 256 * KIB });
    // Its segments' kind, and its own memory's beside it.
    assert.deepEqual(Object.keys(keeper.figures().account.kinds), ['cache', 'control']);
    assert.equal(keeper.figures().account.kinds.control.ceiling, null);
    assert.equal(keeper.figures().account.kinds.cache.ceiling, 256 * KIB);
    await assert.rejects(()=>cacheOf({ budget: undefined,
        account: createAccountMemory({ limit: Infinity, kinds: { cache: Infinity } }) }), /a keeper needs a bound/);
});

test('a move or a release names a holder that is out, or is refused before any word is touched',
    ()=>{
        const memory = createAccountMemory({ limit: 1 << 20, kinds: { code: Infinity,
            heap: Infinity } });
        const account = openAccount(memory);
        const who = account.claim();
        account.take(8192, 'code');
        const before = JSON.stringify(account.figures());
        for (const to of [-1, -17, 128, 1.5, NaN, who + 1])
        {
            assert.throws(()=>account.move(4096, 'code', to), RangeError, `move to ${to}`);
        }
        for (const holder of [-1, -17, 128, 2.5])
        {
            assert.throws(()=>account.release(holder), RangeError, `release ${holder}`);
        }
        assert.equal(JSON.stringify(account.figures()), before, 'nothing counted changed');
        account.move(4096, 'code', who);
        assert.equal(openAccount(memory, { holder: who }).heldBy('code'), 4096);
        assert.equal(account.release(who), 4096);
        assert.equal(account.release(who), 0, 'a holder released again gives nothing back');
    });

test('a view of a holder released takes, gives and moves nothing: it is said, not done quietly',
    ()=>{
        const memory = createAccountMemory({ limit: 1 << 20, kinds: { code: Infinity } });
        const main = openAccount(memory);
        const who = main.claim();
        const gone = openAccount(memory, { holder: who });
        assert.equal(gone.take(4096, 'code'), true);
        assert.equal(main.release(who), 4096);
        for (const call of [()=>gone.give(4096, 'code'), ()=>gone.take(4096, 'code'),
            ()=>gone.overdraw(4096, 'code'), ()=>gone.move(4096, 'code', 0)])
        {
            assert.throws(call, /holder \d+ .*released/);
        }
        assert.equal(main.figures().used, 0, 'nothing counted by the late calls');
    });

test('a claim with every holder held is refused, not handed the run\'s holder', ()=>{
    // RUN_HOLDER for the 128th claim counted that process on the run: its
    // release then gave nothing back, and nobody was told.
    const memory = createAccountMemory({ limit: 64 * MIB, kinds: { guest: Infinity } });
    const run = openAccount(memory);
    const held = [];
    for (let who = run.claim(); who !== -1; who = run.claim())
    {
        assert.notEqual(who, RUN_HOLDER);
        held.push(who);
        assert.ok(held.length <= 127, 'claims end');
    }
    assert.equal(held.length, 127);
    assert.throws(()=>openAccount(memory, { holder: -1 }), RangeError,
        'a refused claim names no holder');
    run.release(held[5]);
    assert.equal(run.claim(), held[5], 'one released is claimed again');
});

test('memory not an account\'s, or one of other kinds, is refused at open', ()=>{
    const memory = createAccountMemory({ limit: 64 * MIB, kinds: { a: Infinity, b: Infinity } });
    // Its length and its count of kinds, and still no account's.
    const foreign = new SharedArrayBuffer(memory.buffer.byteLength);
    new Int32Array(foreign).set(new Int32Array(memory.buffer).slice(0, 8));
    assert.throws(()=>openAccount({ ...memory, buffer: foreign }), RangeError,
        'no account\'s layout');
    assert.throws(()=>openAccount({ ...memory, kinds: ['a', 'b', 'c'] }), RangeError,
        'kinds it was not made with');
    assert.equal(openAccount(memory).figures().limit, 64 * MIB);
});

test('an amount that is not a whole count of bytes is refused before anything is counted', ()=>{
    // take(NaN) went on to a compare-and-swap with NaN, which stores 0: every byte counted gone.
    const memory = createAccountMemory({ limit: 64 * MIB, kinds: { a: Infinity } });
    const account = openAccount(memory);
    account.take(3 * MIB, 'a');
    const before = account.figures();
    for (const bytes of [NaN, -1, Infinity, -Infinity, 2 ** 60])
    {
        for (const call of [()=>account.take(bytes, 'a'), ()=>account.overdraw(bytes, 'a'),
            ()=>account.give(bytes, 'a'), ()=>account.move(bytes, 'a', RUN_HOLDER),
            ()=>account.fits(bytes)])
        {
            assert.throws(call, RangeError, `${bytes}`);
        }
    }
    assert.deepEqual(account.figures(), before, 'nothing counted');
    assert.throws(()=>createAccountMemory({ limit: 2 ** 60, kinds: { a: Infinity } }), RangeError,
        'a limit past what the account counts is refused, not cut');
});

test('a give past what the holder holds is refused, not cut to it', ()=>{
    const memory = createAccountMemory({ limit: 64 * MIB, kinds: { a: Infinity } });
    const run = openAccount(memory);
    const process = openAccount(memory, { holder: run.claim() });
    process.take(1 * MIB, 'a');
    assert.throws(()=>process.give(2 * MIB, 'a'), RangeError);
    assert.throws(()=>process.move(2 * MIB, 'a', RUN_HOLDER), RangeError);
    assert.equal(process.heldBy('a'), 1 * MIB, 'as it was');
    assert.equal(run.figures().used, 1 * MIB);
    process.give(1 * MIB, 'a');
    assert.equal(run.figures().used, 0);
});

test('an overdraw that fits is a take: not counted overdrawn, nobody told', ()=>{
    const memory = createAccountMemory({ limit: 64 * KIB, kinds: { translation: Infinity } });
    /** @type {any[]} */
    const told = [];
    const account = openAccount(memory, { onOverdrawn: one=>told.push(one) });
    account.overdraw(64 * KIB, 'translation');
    assert.deepEqual([account.figures().used, account.figures().overdrawn, told.length], [64 * KIB,
        0, 0],
    'within the limit');
    account.overdraw(ACCOUNT_UNIT, 'translation');
    assert.deepEqual([account.figures().overdrawn, told.length], [1, 1], 'past it');
});

test('an overdraw past a kind\'s ceiling but inside the limit is told and classified,'
    + ' not counted over the limit', ()=>{
    const memory = createAccountMemory({ limit: 8 * MIB, kinds: { a: 4 * MIB, b: Infinity } });
    /** @type {any[]} */
    const told = [];
    const account = openAccount(memory, { onOverdrawn: one=>told.push(one) });
    account.overdraw(5 * MIB, 'a');
    assert.deepEqual([account.figures().used, account.figures().overdrawn], [5 * MIB, 0],
        'inside the limit, the kind over its ceiling');
    assert.equal(account.figures().kinds.a.bytes, 5 * MIB);
    assert.equal(told.length, 1, 'the kind overflow is told');
    assert.deepEqual([told[0].overLimit, told[0].overCeiling, told[0].ceiling],
        [false, true, 4 * MIB]);
    account.overdraw(4 * MIB, 'a');
    assert.deepEqual([account.figures().overdrawn, told.length], [1, 2], 'past the limit too');
    assert.deepEqual([told[1].overLimit, told[1].overCeiling, told[1].ceiling],
        [true, true, 4 * MIB]);
});

test('an overdraw past what the account can count is refused, and a failing'
    + ' observer changes no outcome',
()=>{
    const memory = createAccountMemory({ limit: 64 * MIB, kinds: { a: Infinity } });
    const account = openAccount(memory, { onOverdrawn: ()=>{
        throw new Error('observer');
    }, onRefused: ()=>{
        throw new Error('observer');
    } });
    account.overdraw(65 * MIB, 'a');
    assert.equal(account.figures().used, 65 * MIB, 'overdrawn, the observer\'s throw its own');
    assert.equal(account.take(1 << 30, 'a'), false, 'refused, said as refused');
    assert.equal(account.figures().noticeFailures, 2);
    // An amount the words count, its sum with what is held one they do not.
    const most = (2 ** 31 - 2) * ACCOUNT_UNIT;
    assert.throws(()=>account.overdraw(most - ACCOUNT_UNIT, 'a'), RangeError, 'past the counters');
    assert.equal(account.figures().used, 65 * MIB);
});

test('the keeper\'s own memory beside its segments is in the account, as its control kind',
    async()=>{
    // Its index, the segments' room lists and the disk's piece: memory it
    // holds that the account did not count, a segment's list given back with it.
        const { keeper, reader, step } = await cacheOf({ budget: 256 * KIB });
        const opened = keeper.figures();
        /** @param {any} f */
        // The room lists lie in the memory, counted in its index's ranges.
        const ownBytes = f=>f.indexBytes + f.ioScratchBytes + f.listBytes + f.countBytes;
        assert.equal(opened.controlBytes, ownBytes(opened), 'all of it, from the start');
        assert.ok(opened.account.kinds.control.bytes >= opened.controlBytes);
        for (let n = 0; n < 16; n++)
        {
            assert.equal(reader.put(`b/${n}`, bodyOf(16 * KIB, n)), true);
        }
        const full = keeper.figures();
        assert.ok(full.metadataBytes > opened.metadataBytes, 'four segments\' room lists');
        assert.equal(full.controlBytes, ownBytes(full));
        // Past the budget: the oldest are listed to make room, the list in the kind too.
        for (let n = 16; n < 20; n++)
        {
            assert.equal(reader.put(`b/${n}`, bodyOf(16 * KIB, n)), true);
        }
        const listed = keeper.figures();
        assert.ok(listed.listBytes >= 12 * 16, `${listed.listBytes}: 12 bytes a record listed`);
        assert.equal(listed.controlBytes, ownBytes(listed), 'the list of the oldest included');
        assert.equal(keeper.figures().controlBytes, listed.controlBytes,
            'looking again changes nothing');
        for (let n = 0; n < 20; n++)
        {
            reader.drop(`b/${n}`);
        }
        step(100_000);
        keeper.sweep();
        const emptied = keeper.figures();
        assert.ok(emptied.segments < full.segments, 'segments let go');
        assert.equal(emptied.controlBytes, ownBytes(emptied), 'their room lists given back');
        // A host's account names the kind, or the keeper does not open.
        await assert.rejects(()=>cacheOf({ account: createAccountMemory({ limit: Infinity,
            kinds: { cache: 256 * KIB } }) }), /no kind control/);
        assert.ok((await cacheOf({ account: createAccountMemory({ limit: Infinity,
            kinds: { cache: 256 * KIB, engine: Infinity } }), controlKind: 'engine' }))
            .keeper.figures().account.kinds.engine.bytes > 0, 'or names the one it has');
    });

test('what will be given back is one sum with what is held: a debt is paid from it first', ()=>{
    const memory = createAccountMemory({ limit: 64 * KIB, kinds: { a: 32 * KIB, b: Infinity } });
    const account = openAccount(memory);
    account.overdraw(80 * KIB, 'b');
    assert.equal(account.fits(0), false, 'held over the limit, nothing more fits');
    assert.equal(account.fits(8 * KIB, undefined, 16 * KIB), false, 'the debt first: 72 of 64');
    assert.equal(account.fits(8 * KIB, undefined, 24 * KIB), true, '64 of 64');
    assert.equal(account.fits(8 * KIB, 'b', 24 * KIB), true, 'of a kind, the same sum');
    assert.equal(account.fits(40 * KIB, 'a', 0), false, 'past the kind\'s ceiling and the limit');
    assert.throws(()=>account.fits(1, undefined, -1), RangeError);
    assert.throws(()=>account.fits(1, undefined, NaN), RangeError);
});

test('a charge changes whole or not at all, and not from inside its own change; given back is a'
    + ' finite amount', ()=>{
    const memory = createAccountMemory({ limit: 64 * KIB, kinds: { a: Infinity } });
    const account = openAccount(memory);
    for (const given of [Infinity, -Infinity, -1, NaN, /** @type {any} */ ('1')])
    {
        assert.throws(()=>account.fits(0, 'a', given), RangeError, String(given));
    }
    // An account that refuses the give: the charge holds what it held.
    let refuse = false;
    const refusing = /** @type {import('./account.js').Account} */ ({ ...account,
        give: (/** @type {number} */ bytes, /** @type {string} */ kind)=>{
            if (refuse)
            {
                throw new Error('refused');
            }
            account.give(bytes, kind);
        } });
    const charge = openCharge(refusing, 'a');
    assert.equal(charge.take(8 * KIB), true);
    refuse = true;
    assert.throws(()=>charge.give(8 * KIB), /refused/);
    assert.equal(charge.held(), 8 * KIB, 'held as it was');
    refuse = false;
    charge.give(8 * KIB);
    assert.equal(charge.held(), 0);
    // An account whose room uses the same charge: refused, the charge as it was.
    /** @type {any} */
    let nested = null;
    const crowded = openAccount(memory, { room: ()=>{
        nested.take(KIB);
        return false;
    } });
    nested = openCharge(crowded, 'a');
    assert.equal(account.take(48 * KIB, 'a'), true, 'the account near full: room is asked');
    assert.throws(()=>nested.take(32 * KIB), /from inside its own change/);
    assert.equal(nested.held(), 0);
    assert.equal(nested.take(4 * KIB), true, 'and usable after');
});
