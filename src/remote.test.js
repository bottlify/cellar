/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The remote keeper's format on one thread: every op over both carriers,
 * answering what the keeper answers there; a request that is not of its
 * layout, or an op it does not know, refused with its failure and nothing
 * done for it.
 */

import { asOnAPage, clockStopped, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { cacheOf, placeOf } from './cache.fixture.js';
import { createChannel, openClient } from './channel.js';
import { createLinkMemory, openLink } from './link.js';
import { createReader } from './reader.js';
import { answerKeeper, keeperWords, linkCarrier, openKeeperClient,
    serveKeeperChannel } from './remote.js';
import { memoryDisk } from './disk.fixture.js';
import { growMemory, newMemory } from './memory64.js';
import { F_FOR_ROOM, F_HELD, F_NO_DISK, F_ONLY_COPY, F_THIS_RUN, P_SEGMENT,
    reserveFlags } from './shared.js';

/** A reservation of no options, in any segment. */
/**
 * A keeper served to a client on this thread over `carrier` ('channel' or
 * 'link'), its calls written down as the keeper had them, owners given out
 * as `kind/<n>/`.
 *
 * @param {'channel' | 'link'} carrier
 */
async function served(carrier){
    const cache = await cacheOf({ disk: memoryDisk() });
    /** @type {any[]} */
    const calls = [];
    let owners = 0;
    const answer = answerKeeper({
        keeper: {
            reserve: (name, length, flags, place)=>{
                calls.push(['reserve', name, length, flags]);
                return cache.keeper.reserve(name, length, flags, place);
            },
            raise: name=>{
                calls.push(['raise', name]);
                return cache.keeper.raise(name);
            },
            drop: name=>{
                calls.push(['drop', name]);
                return cache.keeper.drop(name);
            },
            makeRoom: bytes=>{
                calls.push(['room', bytes]);
                return cache.keeper.makeRoom(bytes);
            },
        },
        owners: {
            own: kind=>(kind === 'none' ? null : `${kind}/${++owners}/`),
            release: (prefix, held)=>{
                calls.push(['release', prefix, held]);
                return prefix === 'gone/' ? null : { ...cache.keeper.release(prefix),
                    bytes: 2 ** 33 + 5 };
            },
        },
    });
    let close;
    let client;
    if (carrier === 'channel')
    {
        const memory = createChannel({ slots: 4, slotBytes: 512 });
        close = serveKeeperChannel(memory, answer).close;
        client = openKeeperClient(openClient(memory));
    }
    else
    {
        const { a, b } = createLinkMemory({ capacity: 1 << 16, words: 64, slots: 4 });
        const keeperSide = openLink(a, {}, { words: keeperWords(answer) });
        const asking = openLink(b);
        // Calls not waited on are answered on each side's event loop.
        keeperSide.serve();
        asking.serve();
        close = ()=>keeperSide.close();
        client = openKeeperClient(linkCarrier(asking));
    }
    const reader = createReader({ shared: cache.keeper.shared,
        keeper: client.keeper });
    return { cache, calls, client, reader, close };
}

for (const carrier of /** @type {const} */ (['channel', 'link']))
{
    test(`every op over a ${carrier}: what the keeper answers, its flags as they were given`,
        async()=>{
            const { cache, calls, client, reader, close } = await served(carrier);
            try
            {
                const place = placeOf(client.keeper, 'a/1', 1000,
                    reserveFlags({ onlyCopy: true, disk: 'run', idle: 'stay' }));
                assert.ok(place && Number.isInteger(place.id) && place.segment === 0);
                assert.deepEqual(calls.at(-1), ['reserve', 'a/1', 1000,
                    F_ONLY_COPY | F_THIS_RUN | F_FOR_ROOM]);
                const held = placeOf(client.keeper, 'a/2', 10, F_NO_DISK | F_HELD);
                assert.notEqual(held?.segment ?? 0, 0, 'held memory apart from the bodies');
                assert.deepEqual(calls.at(-1).slice(3), [F_NO_DISK | F_HELD]);
                assert.equal(placeOf(client.keeper, 'a/3', 1 << 30), null,
                    'refused: past the budget');

                assert.equal(reader.put('b/é', Uint8Array.of(1, 2, 3)), true, 'a name past ASCII');
                assert.equal(cache.reader.with('b/é', body=>body[2]), 3,
                    'committed where the keeper'
                + ' put it');
                cache.step(150);
                assert.equal(cache.reader.look('b/é'), 'cold');
                assert.equal(client.keeper.raise('b/é'), true, 'raised');
                assert.deepEqual(calls.at(-1), ['raise', 'b/é']);
                assert.equal(client.keeper.raise('nothing'), false);
                client.keeper.raiseLater('b/é');
                client.keeper.drop('b/é');
                await new Promise(resolve=>setTimeout(resolve, 20));
                assert.deepEqual(calls.slice(-2), [['raise', 'b/é'], ['drop', 'b/é']]);
                assert.equal(cache.reader.look('b/é'), null, 'dropped');

                // A drop is seen by the one who made it at once, as on the keeper's own thread.
                assert.equal(reader.put('d/1', Uint8Array.of(9)), true);
                reader.drop('d/1');
                assert.equal(reader.look('d/1'), null,
                    'dropped here before anything else is asked');
                assert.equal(reader.with('d/1', body=>body[0]), undefined);

                const later = await client.reserveLater('c/1', 64, reserveFlags({ onlyCopy: true,
                    disk: 'run' }));
                assert.equal(later?.[P_SEGMENT], 0);
                assert.equal(client.own('texels'), 'texels/1/');
                assert.equal(client.own('none'), null);
                assert.deepEqual(client.release('a/', 2),
                    { bodies: 2, bytes: 2 ** 33 + 5, waiting: 0 },
                    'a count past 32 bits whole; the hold and the reservation taken back at once');
                assert.equal(client.release('gone/', 0), null);
                assert.deepEqual(await client.releaseLater('c/', 7),
                    { bodies: 1, bytes: 2 ** 33 + 5, waiting: 0 });
                assert.deepEqual(calls.at(-1), ['release', 'c/', 7]);
                assert.equal(client.room(5000), true, 'the account has room already');
                assert.deepEqual(calls.at(-1), ['room', 8192], 'asked in whole units of 4 KiB');
            }
            finally
            {
                close();
            }
        });
}

/** A request written by hand: words, then bytes. @param {number[]} words @param {number[]} [bytes] */
const raw = (words, bytes = [])=>{
    const out = new Uint8Array(words.length * 4 + bytes.length);
    new DataView(out.buffer).setInt32(0, 0, true);
    words.forEach((word, n)=>new DataView(out.buffer).setInt32(n * 4, word, true));
    out.set(bytes, words.length * 4);
    return out;
};

test('an op it does not know is a failure, never another call; a request not of its layout is '
    + 'refused, and the next is answered', async()=>{
    const { cache, calls, close } = await served('channel');
    const memory = createChannel({ slots: 4, slotBytes: 512 });
    /** @type {any} */
    const answer = answerKeeper({ keeper: { reserve: (...args)=>{
        calls.push(['reserve', ...args]);
        return cache.keeper.reserve(...args);
    }, raise: ()=>false, makeRoom: ()=>false, drop: name=>{
        calls.push(['drop', name]);
        return true;
    } } });
    const serving = serveKeeperChannel(memory, answer);
    const channel = openClient(memory);
    const said = (/** @type {Uint8Array} */ request)=>channel.ask(request, { read: bytes=>{
        const words = new DataView(bytes.buffer, bytes.byteOffset);
        return { status: words.getInt32(0, true),
            text: new TextDecoder().decode(bytes.slice(20, 20 + words.getInt32(4, true))) };
    } });
    try
    {
        calls.length = 0;
        // A name is its UTF-16 units, two bytes each: 'a' is 0x61 0.
        assert.deepEqual(said(raw([99, 0, 0, 0, 2], [0x61, 0])), { status: -1, text:
            'remote keeper: no op 99' });
        assert.deepEqual(said(raw([0, 0, 0, 0, 2], [0x61, 0])).status, -1);
        assert.equal(said(Uint8Array.of(3, 0, 0)).status, -2, 'shorter than its words');
        assert.equal(said(raw([3, 0, 0, 0, 6], [0x61, 0])).status, -2,
            'a name shorter than it says');
        assert.equal(said(raw([3, 0, 0, 0, 0], [0x61, 0])).status, -2, 'bytes past the name');
        assert.equal(said(raw([3, 0, 0, 0, 1], [0x61])).status, -2, 'an odd count of bytes');
        assert.equal(said(raw([1, 10, -1, 1 << 9, 2], [0x61, 0])).status, -2,
            'flags it does not know');
        assert.equal(said(raw([1, 10, -1, 3 << 3, 2], [0x61, 0])).status, -2,
            'a disk policy past them');
        assert.deepEqual(calls, [], 'nothing done for any of them');
        assert.deepEqual(said(raw([4, 0, 0, 0, 2], [0x61, 0])), { status: -3,
            text: 'remote keeper: no owners are given names here' });
        assert.deepEqual(said(raw([11, 5, 0, 0, 2], [0x61, 0])), { status: -3,
            text: 'remote keeper: no names are claimed from here' });
        assert.equal(said(raw([3, 0, 0, 0, 2], [0x61, 0])).status, 0, 'the next answered');
        assert.deepEqual(calls, [['drop', 'a']]);

        // The client says it: a failure thrown where it asked.
        const client = openKeeperClient(channel);
        assert.throws(()=>client.own('x'), /no owners are given names here/);
    }
    finally
    {
        serving.close();
        close();
    }
});

test('a call not waited on that fails is said, not dropped; a closed carrier is not a'
    + ' failure, and a drop is waited on', async()=>{
    const memory = createChannel({ slots: 2, slotBytes: 128 });
    const serving = serveKeeperChannel(memory, answerKeeper({ keeper: {
        makeRoom: ()=>false, reserve: ()=>false, raise: ()=>{
            throw new Error('the keeper is closed');
        }, drop: ()=>true } }));
    /** @type {unknown[]} */
    const failures = [];
    /** @type {() => void} */
    let failed = ()=>{};
    const first = new Promise(resolve=>{
        failed = ()=>resolve(null);
    });
    const client = openKeeperClient(openClient(memory), { onFailure: e=>{
        failures.push(e);
        failed();
    } });
    client.keeper.raiseLater('x');
    // Told when it is, however long the machine takes to answer.
    await first;
    assert.match(String(failures[0]), /the keeper is closed/);
    serving.close();
    await serving.ended;
    assert.throws(()=>client.keeper.drop('y'), /closed/, 'a drop is waited on, as a reserve is');
    await new Promise(resolve=>setTimeout(resolve, 20));
    assert.equal(failures.length, 1);
    assert.throws(()=>placeOf(client.keeper, 'z', 1), /closed/);
});

test('a client refuses what is no request before anything is sent, and sends what the'
    + ' keeper refuses', async()=>{
    const memory = createChannel({ slots: 2, slotBytes: 64 });
    const serving = serveKeeperChannel(memory, answerKeeper({ keeper: { reserve: ()=>false,
        raise: ()=>false, drop: ()=>true, makeRoom: ()=>false } }));
    const client = openKeeperClient(openClient(memory));
    try
    {
        assert.equal(placeOf(client.keeper, 'a', 2 ** 32), null,
            'a length past the wire goes as the longest, refused there as too large');
        assert.throws(()=>placeOf(client.keeper, 'a', -1), RangeError);
        assert.throws(()=>placeOf(client.keeper, 'a', 1, 1 << 9), RangeError,
            'a flag no reservation asks');
        assert.throws(()=>client.keeper.raise(/** @type {any} */ (null)), TypeError);
        assert.throws(()=>placeOf(client.keeper, 'a'.repeat(100), 1), /a slot holds 64/,
            'a name past what its carrier holds, said by the carrier');
        assert.equal(placeOf(client.keeper, 'a', 1), null, 'the next one goes');
    }
    finally
    {
        serving.close();
    }
});

test('a reserve made while a blocking one waits, by a call its carrier serves meanwhile, does not '
    + 'take the waiting one\'s place', ()=>{
    // A link serves the keeper's side's calls while this side waits; one of
    // them may reserve too. Each answer goes to its own asker's place.
    let next = 0;
    const answer = answerKeeper({ keeper: {
        reserve: (_name, _length, _flags, place)=>{
            place.fill(0);
            place[0] = ++next;
            return true;
        },
        raise: ()=>true, drop: ()=>true, makeRoom: ()=>true,
    } });
    const out = new Uint8Array(4096);
    /** @type {() => void} */
    let meanwhile = ()=>{};
    /** @type {import('./remote.js').Carrier} */
    const carrier = {
        ask: (request, { read })=>{
            const copy = new Uint8Array(Math.ceil(request.length / 4) * 4)
                .subarray(0, request.length);
            copy.set(request);
            const pending = meanwhile;
            meanwhile = ()=>{};
            pending();
            const length = answer({ words: new Int32Array(copy.buffer), bytes: copy },
                request.length,
                { words: new Int32Array(out.buffer), bytes: out }, out.length);
            return read(out.subarray(0, length));
        },
        call: async()=>{
            throw new Error('not here');
        },
    };
    const client = openKeeperClient(carrier);
    const outer = new Int32Array(8);
    const inner = new Int32Array(8);
    meanwhile = ()=>client.keeper.reserve('inner', 16, reserveFlags(), inner);
    assert.equal(client.keeper.reserve('outer', 16, reserveFlags(), outer), true);
    assert.equal(inner[0], 1, 'the call served meanwhile was answered first, into its place');
    assert.equal(outer[0], 2, 'the waiting reserve\'s answer is in its own place');
});

test(
    'a raise not waited on is sent once for a name while one is in flight, and again once it is in',
    async()=>{
    /** @type {(() => void)[]} */
        const settle = [];
        let sent = 0;
        /** @type {import('./remote.js').Carrier} */
        const carrier = {
            ask: ()=>{
                throw new Error('not here');
            },
            call: (_request, { read })=>{
                sent++;
                return new Promise(resolve=>{
                    settle.push(()=>resolve(read(new Uint8Array(new Int32Array([0, 0, 0, 0,
                        0]).buffer))));
                });
            },
        };
        const client = openKeeperClient(carrier);
        for (let i = 0; i < 5; i++)
        {
            client.keeper.raiseLater('cold/a');
        }
        client.keeper.raiseLater('cold/b');
        assert.equal(sent, 2, 'one a name in flight');
        settle.splice(0).forEach(done=>done());
        await new Promise(resolve=>setTimeout(resolve, 0));
        client.keeper.raiseLater('cold/a');
        assert.equal(sent, 3, 'asked again once the first is in');
    });

for (const carrier of /** @type {const} */ (['channel', 'link']))
{
    test(`a reservation over a ${carrier} is the writer's that answerKeeper was given`, async()=>{
        const cache = await cacheOf({ coldAfterMs: 1e9, goneAfterMs: 1e9 });
        const writer = cache.keeper.newWriter();
        const answer = answerKeeper({ keeper: cache.keeper, writer });
        let close;
        let client;
        if (carrier === 'channel')
        {
            const memory = createChannel({ slots: 4, slotBytes: 512 });
            close = serveKeeperChannel(memory, answer).close;
            client = openKeeperClient(openClient(memory));
        }
        else
        {
            const { a, b } = createLinkMemory({ capacity: 1 << 16, words: 64, slots: 4 });
            const keeperSide = openLink(a, {}, { words: keeperWords(answer) });
            const asking = openLink(b);
            keeperSide.serve();
            asking.serve();
            close = ()=>keeperSide.close();
            client = openKeeperClient(linkCarrier(asking));
        }
        try
        {
            assert.ok(placeOf(client.keeper, 'w/1', 1000, 0));
            cache.step(3_600_000);
            assert.equal(cache.keeper.figures().takenBack, 0, 'not by time');
            cache.keeper.writerGone(writer + 1);
            assert.equal(cache.keeper.figures().takenBack, 0, 'not another writer\'s going');
            cache.keeper.writerGone(writer);
            assert.equal(cache.keeper.figures().takenBack, 1, 'its writer gone');
        }
        finally
        {
            close();
        }
    });
}

test('a page past 4 GiB of a memory64 is named on the wire, put out and read back where it lies',
    async()=>{
        const F = 65536;
        const G4 = 2 ** 32;
        const { memory } = newMemory({ bytes: 2 * F, most: 2 * G4 });
        growMemory(memory, G4 / F + 2 - memory.buffer.byteLength / F);
        /** @type {[string, number, number][]} */
        const asked = [];
        const channel = createChannel({ slots: 2, slotBytes: 64 });
        const serving = serveKeeperChannel(channel, answerKeeper({ pages: memory, keeper: {
            reserve: ()=>false, raise: ()=>false, drop: ()=>true, makeRoom: ()=>false,
            evict: (name, view)=>{
                asked.push([name, view.byteOffset, view[0]]);
                return true;
            },
            restore: (name, view)=>{
                asked.push([name, view.byteOffset, view.length]);
                return true;
            } } }));
        const client = openKeeperClient(openClient(channel));
        try
        {
            const high = G4 + F;
            new Uint8Array(memory.buffer)[high] = 9;
            assert.equal(client.evict('high', high, F), true);
            assert.equal(client.restore('back', high, F), true);
            assert.equal(client.evict('low', F, F), true);
            assert.deepEqual(asked, [['high', high, 9], ['back', high, F], ['low', F, 0]]);
            assert.throws(()=>client.evict('odd', high + 4, F), /no page/,
                'a place off its grain is refused before it is sent');
            // 2^32 grains: a word would name the memory's start.
            assert.throws(()=>client.restore('far', 2 ** 41, F), /below 2199023255552/,
                'a place past what a word names is refused before it is sent');
            assert.equal(asked.length, 3, 'nothing asked of the keeper');
        }
        finally
        {
            serving.close();
            await serving.ended;
        }
    });

test('a keeper served on a page\'s own thread does not look for the next request: it never'
    + ' blocks, and answers each on its event loop', async()=>{
    const cache = await cacheOf({ disk: memoryDisk() });
    // The clock stopped: a look for the next request would reach its sleep, as on a
    // machine whose look ends before its time.
    // Opened where the thread may block: what counts is the thread a turn runs on.
    const memory = createChannel({ slots: 4, slotBytes: 512 });
    const serving = serveKeeperChannel(memory, answerKeeper({ keeper: cache.keeper }));
    const client = openKeeperClient(openClient(memory));
    await asOnAPage(()=>clockStopped(async()=>{
        const ended = serving.ended.then(()=>{
            throw new Error('the serving ended');
        });
        for (let n = 0; n < 3; n++)
        {
            const place = await Promise.race([client.reserveLater(`p/${n}`, 64, 0), ended]);
            assert.ok(place !== null, `request ${n} answered`);
        }
        serving.close();
        await serving.ended;
    }));
});

for (const carrier of /** @type {const} */ (['channel', 'link']))
{
    test(`a name with a lone surrogate crosses a ${carrier} unit for unit: a reserve, a raise and a`
        + ' drop by a prefix act on that exact name, and an owner\'s prefix comes back whole',
    async()=>{
        const cache = await cacheOf({ disk: memoryDisk() });
        /** @type {any[]} */
        const calls = [];
        const answer = answerKeeper({ keeper: {
            reserve: (name, length, flags, place)=>{
                calls.push(['reserve', name]);
                return cache.keeper.reserve(name, length, flags, place);
            },
            raise: name=>{
                calls.push(['raise', name]);
                return cache.keeper.raise(name);
            },
            drop: name=>cache.keeper.drop(name),
            makeRoom: bytes=>cache.keeper.makeRoom(bytes),
            release: prefix=>{
                calls.push(['release', prefix]);
                return cache.keeper.release(prefix);
            },
        }, owners: { own: kind=>`${kind}\uDC00/`, release: ()=>null } });
        let close;
        let client;
        if (carrier === 'channel')
        {
            const memory = createChannel({ slots: 4, slotBytes: 512 });
            close = serveKeeperChannel(memory, answer).close;
            client = openKeeperClient(openClient(memory));
        }
        else
        {
            const { a, b } = createLinkMemory({ capacity: 1 << 16, words: 64, slots: 4 });
            const keeperSide = openLink(a, {}, { words: keeperWords(answer) });
            const asking = openLink(b);
            keeperSide.serve();
            asking.serve();
            close = ()=>keeperSide.close();
            client = openKeeperClient(linkCarrier(asking));
        }
        try
        {
            const reader = createReader({ shared: cache.keeper.shared, keeper: client.keeper });
            const name = '\uD800/x';
            assert.equal(reader.put(name, Uint8Array.of(7)), true);
            assert.deepEqual(calls.at(-1), ['reserve', name], 'reserved under that name');
            assert.equal(cache.reader.with(name, body=>body[0]), 7, 'committed under it');
            assert.equal(cache.reader.look('�/x'), null, 'not under another');
            cache.step(150);
            assert.equal(cache.reader.look(name), 'cold');
            assert.equal(client.keeper.raise(name), true, 'raised: that name\'s body');
            assert.deepEqual(calls.at(-1), ['raise', name]);
            assert.equal(reader.dropPrefix('\uD800/').bodies, 1, 'dropped under that prefix');
            assert.deepEqual(calls.at(-1), ['release', '\uD800/']);
            assert.equal(cache.reader.look(name), null);
            assert.equal(client.own('a'), 'a\uDC00/', 'a prefix answered unit for unit');
        }
        finally
        {
            close();
        }
    });
}

test('an owner\'s prefix longer than the answer has room for is a failure said, never one cut',
    ()=>{
        // A slot of 16 words: 44 bytes after the answer's five.
        const { a, b } = createLinkMemory({ capacity: 1 << 16, words: 16, slots: 2 });
        const keeperSide = openLink(a, {}, { words: keeperWords(answerKeeper({ keeper: {
            reserve: ()=>false, raise: ()=>false, drop: ()=>true, makeRoom: ()=>false },
        owners: { own: kind=>(kind === 's' ? 's/' : `${kind}/${'p'.repeat(30)}/`),
            release: ()=>null } })) });
        const asking = openLink(b);
        const client = openKeeperClient(linkCarrier(asking));
        try
        {
            assert.throws(()=>client.own('k'), /^Error: remote keeper: a name too long to answer$/);
            assert.equal(client.own('s'), 's/', 'one that fits comes back');
        }
        finally
        {
            keeperSide.close();
            asking.close();
        }
    });

test('over a channel of 64-byte slots a failure too long for the slot reaches the asker cut, its'
    + ' name and start kept, an answer too long is a failure it sees, and the next is served',
async()=>{
    const memory = createChannel({ slots: 2, slotBytes: 64 });
    const serving = serveKeeperChannel(memory, answerKeeper({ keeper: {
        reserve: ()=>false, drop: ()=>true, makeRoom: ()=>false,
        raise: name=>{
            if (name === 'long')
            {
                throw new RangeError(`a failure ${'x'.repeat(200)} past any slot`);
            }
            if (name.startsWith('lone'))
            {
                throw new Error(`no ${name}`);
            }
            return true;
        } },
    owners: { own: kind=>`${kind}/${'p'.repeat(40)}/`, release: ()=>null } }));
    const client = openKeeperClient(openClient(memory));
    try
    {
        assert.throws(()=>client.keeper.raise('long'), (/** @type {any} */ e)=>e.message.length
            === 44 && /^RangeError: a failure x+ \[cut\]$/.test(e.message), 'cut to the slot');
        assert.equal(client.keeper.raise('short'), true, 'the next served');
        assert.throws(()=>client.keeper.raise('lone\uD800'), /^Error: no lone\uFFFD$/,
            'a lone surrogate said as UTF-8 says it, not cut');
        assert.throws(()=>client.own('k'), /^Error: remote keeper: a name too long to answer$/);
        assert.equal(client.keeper.raise('again'), true, 'and the next');
    }
    finally
    {
        serving.close();
    }
    assert.throws(()=>serveKeeperChannel(createChannel({ slots: 2, slotBytes: 16 }), ()=>0),
        /a channel's slot of 16 bytes holds no answer/);
});
