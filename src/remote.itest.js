/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The remote keeper's gate across threads: a reader in a worker reserving,
 * committing and reading, raising a cold body, an owner's names given and
 * let go of, over a channel and over a link alike; every request out at once
 * past a channel's slots; the channel closed in the middle; a body of a
 * segment of its own placed from the worker; a link's call answered
 * while the keeper's thread waits on the worker; and a wait in the worker for
 * a name this thread commits.
 */

import { asOnAPage, test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { bodyOf, cacheOf, controlOf } from './cache.fixture.js';
import { createAccountMemory, openAccount } from './account.js';
import { createChannel } from './channel.js';
import { createLinkMemory, openLink } from './link.js';
import { answerKeeper, keeperWords, serveKeeperChannel } from './remote.js';
import { memoryDisk } from './disk.fixture.js';
import { reserveFlags } from './shared.js';

const KIB = 1024;
const MIB = 1024 * KIB;

/**
 * A keeper on this thread and a worker reading it over `carrier`: `run(part,
 * data)` answers what the worker saw.
 *
 * @param {'channel' | 'link'} carrier
 * @param {{ cache?: Partial<import('./keeper.js').KeeperOptions>, slots?: number,
 *     closeAfter?: number, client?: { unsentLimit?: number } }} [options]  `closeAfter`: answers
 *     after which the keeper's side closes, from inside its serving
 */
async function across(carrier, { cache: options = {}, slots = 16, closeAfter = Infinity,
    client: clientOptions = {} } = {})
{
    const cache = await cacheOf({ disk: memoryDisk(), ...options });
    let owners = 0;
    const plain = answerKeeper({ keeper: cache.keeper, owners: {
        own: kind=>`${kind}/${++owners}/`,
        release: prefix=>cache.keeper.release(prefix),
    } });
    let answered = 0;
    /** @type {typeof plain} */
    const answer = (...args)=>{
        if (++answered === closeAfter)
        {
            serving.close();
        }
        return plain(...args);
    };
    /** @type {any} */
    let memory;
    /** @type {{ close: () => void, ended?: Promise<void> }} */
    let serving;
    /** @type {import('./link.js').Link | null} */
    let link = null;
    /** The worker's end of a link asked from here, where the keeper's calls cross a channel. */
    let askedEnd = null;
    if (carrier === 'channel')
    {
        memory = createChannel({ slots, slotBytes: 256 });
        serving = serveKeeperChannel(memory, answer);
        const ends = createLinkMemory({ capacity: 1 << 16, slots: 4 });
        askedEnd = ends.b;
        link = openLink(ends.a, {});
    }
    else
    {
        const ends = createLinkMemory({ capacity: 1 << 16, words: 64, slots: 4 });
        memory = ends.b;
        link = openLink(ends.a, {}, { words: keeperWords(answer) });
        link.serve();
        serving = link;
    }
    const worker = new Worker(new URL('./remote.worker.fixture.js', import.meta.url), {
        workerData: { carrier, memory, askedEnd, shared: cache.keeper.shared,
            account: options.account, unsentLimit: clientOptions.unsentLimit } });
    const messages = /** @type {any[]} */ ([]);
    /** @type {(() => void) | null} */
    let heard = null;
    worker.on('message', message=>{
        messages.push(message);
        heard?.();
    });
    const errors = /** @type {any[]} */ ([]);
    worker.on('error', e=>errors.push(e));
    const next = async()=>{
        while (messages.length === 0)
        {
            assert.deepEqual(errors, []);
            await new Promise(resolve=>{
                heard = ()=>resolve(undefined);
            });
        }
        return messages.shift();
    };
    assert.deepEqual(await next(), { ready: true });
    const self = /** @type {Worker} */ (worker);
    return {
        cache, serving, link, next,
        /** @param {string} part @param {any} [data] */
        send: (part, data = {})=>self.postMessage({ run: part, ...data }),
        /** @param {string} part @param {any} [data] */
        run: async(part, data = {})=>{
            self.postMessage({ run: part, ...data });
            const said = await next();
            assert.equal(said.error, undefined);
            return said.said;
        },
        end: async()=>{
            serving.close();
            if (link !== serving)
            {
                link?.close();
            }
            await self.terminate();
        },
    };
}

for (const carrier of /** @type {const} */ (['channel', 'link']))
{
    test(`a reader in a worker over a ${carrier}: reserves, commits and reads; a cold body raised; `
        + 'an owner\'s names given and let go of', { timeout: 40_000 }, async()=>{
        const other = await across(carrier);
        try
        {
            const put = await other.run('put', { name: 'w/1', length: 3000, seed: 7 });
            assert.equal(put.put, true);
            assert.equal(put.sum, put.expected, 'read back where the worker wrote it');
            assert.equal(other.cache.reader.with('w/1', body=>body.length), 3000, 'and here');
            other.cache.step(150);
            assert.equal(other.cache.reader.look('w/1'), 'cold');
            const read = await other.run('read', { name: 'w/1' });
            assert.equal(read.look, 'cold');
            assert.equal(read.sum, put.expected, 'raised for the worker and read there');
            assert.equal(other.cache.keeper.figures().raised, 1);
            const owner = await other.run('owner', { kind: 'texels', count: 4 });
            assert.equal(owner.prefix, 'texels/1/');
            assert.deepEqual(owner.released, { bodies: 3, bytes: 300, waiting: 0 },
                'the three it still held');
            assert.equal(other.cache.keeper.under('texels/').bodies, 0);
        }
        finally
        {
            await other.end();
        }
    });
}

for (const carrier of /** @type {const} */ (['channel', 'link']))
{
    test(`the keeper's account from a worker over a ${carrier}: a take that does not fit has `
        + 'cold bodies go here, and both threads see one account', { timeout: 40_000 }, async()=>{
        /** @param {{ reader: any }} cache */
        const fill = ({ reader: into })=>{
            for (let n = 0; n < 16; n++)
            {
                into.put(`b/${n}`, bodyOf(16 * KIB, n));
            }
        };
        // The keeper's own memory beside the limit's room, as it holds it of the limit.
        const account = createAccountMemory({ limit: 512 * KIB + await controlOf({ disk: null },
            fill),
        kinds: { cache: 256 * KIB, guest: Infinity, control: Infinity } });
        const other = await across(carrier, { cache: { account, disk: null } });
        try
        {
            for (let n = 0; n < 16; n++)
            {
                assert.equal(other.cache.reader.put(`b/${n}`, bodyOf(16 * KIB, n)), true);
            }
            const fits = await other.run('grow', { bytes: 256 * KIB });
            assert.equal(fits.taken, true);
            assert.equal(other.cache.keeper.figures().roomAsked, 0, 'within the limit: none asked');
            const grown = await other.run('grow', { bytes: 128 * KIB });
            assert.equal(grown.taken, true, 'room made across');
            assert.deepEqual(grown.report, openAccount(account).figures(),
                'one account, the same words');
            assert.equal(grown.report.kinds.guest.bytes, 384 * KIB);
            assert.equal(grown.report.kinds.cache.bytes, 128 * KIB);
            assert.equal(other.cache.keeper.figures().roomMade, 1);
            const refused = await other.run('grow', { bytes: 256 * KIB });
            assert.equal(refused.taken, false, 'past what can be made: refused');
            assert.equal(refused.report.refused, 1);
        }
        finally
        {
            await other.end();
        }
    });
}

for (const carrier of /** @type {const} */ (['channel', 'link']))
{
    test(`a cold body the budget cannot hold, read with a wait from a worker over a ${carrier}:`
        + ' NoRoom there, why carried from the keeper', { timeout: 20_000 }, async()=>{
        const other = await across(carrier, { cache: { budget: 128 * KIB,
            segmentBytes: 64 * KIB } });
        try
        {
            const { reader } = other.cache;
            for (const name of ['a', 'b', 'c'])
            {
                assert.equal(reader.put(name, bodyOf(56 * KIB, 1)), true, name);
            }
            assert.ok(reader.hold('held', 100 * KIB));
            const read = await other.run('read', { name: 'a' });
            assert.equal(read.look, 'cold');
            assert.equal(read.reason, 'nothing');
            assert.equal(read.figures.misses, 1);
            reader.abandon('held');
            const again = await other.run('read', { name: 'a' });
            assert.equal(again.reason, undefined);
            assert.equal(typeof again.sum, 'number', 'raised once room is there');
            assert.equal(reader.look('a'), 'hot');
        }
        finally
        {
            await other.end();
        }
    });
}

test('every request out at once, past the channel\'s slots: each answered with room of its own',
    { timeout: 40_000 },
    async()=>{
        const other = await across('channel', { slots: 4, cache: { budget: 1024 * 1024 },
            client: { unsentLimit: 64 * 256 } });
        try
        {
            other.send('many', { count: 64, length: 1000 });
            assert.deepEqual(await other.next(), { sent: 64 });
            const places = (await other.next()).said;
            assert.equal(places.length, 64);
            for (const [n, one] of places.entries())
            {
                assert.ok(one.place, `request ${n}: ${JSON.stringify(one)}`);
            }
            assert.equal(other.cache.keeper.under('many/').bodies, 64);
            assert.equal(new Set(places.map((/** @type {any} */ one)=>`${one.place.segment}:${one.place.offset}`))
                .size, 64, 'each its own room');
        }
        finally
        {
            await other.end();
        }
    });

test('the channel closed in the middle: what was asked before is answered, the rest fail'
    + ' closed, none waits for ever', { timeout: 40_000 }, async()=>{
    const other = await across('channel', { slots: 4, closeAfter: 3,
        client: { unsentLimit: 32 * 256 } });
    try
    {
        other.send('many', { count: 32, length: 100 });
        assert.deepEqual(await other.next(), { sent: 32 });
        const places = (await other.next()).said;
        const answered = places.filter((/** @type {any} */ one)=>one.place);
        const failed = places.filter((/** @type {any} */ one)=>one.failed);
        assert.equal(answered.length + failed.length, 32);
        assert.ok(answered.length >= 1 && failed.length >= 1,
            `${answered.length} answered, ${failed.length} failed`);
        assert.ok(places.slice(0, answered.length).every((/** @type {any} */ one)=>one.place),
            'the first ones answered, in order');
        assert.ok(failed.every((/** @type {any} */ one)=>one.failed === 'ChannelClosed'));
        await other.serving.ended;
        assert.deepEqual(await other.run('after'), { thrown: 'ChannelClosed' });
    }
    finally
    {
        await other.end();
    }
});

test('a body of a segment of its own placed from the worker, read here in place',
    { timeout: 40_000 },
    async()=>{
        const other = await across('channel', { cache: { budget: 64 * MIB,
            segmentBytes: 16 * MIB } });
        try
        {
            const put = await other.run('put', { name: 'big', length: 20 * MIB, seed: 3 });
            assert.equal(put.put, true);
            assert.equal(put.sum, put.expected);
            const figures = other.cache.keeper.figures();
            assert.equal(figures.segmentBytes, 20 * MIB, 'its own segment alone');
            assert.equal(other.cache.reader.with('big', body=>body.length), 20 * MIB);
        }
        finally
        {
            await other.end();
        }
    });

for (const carrier of /** @type {const} */ (['channel', 'link']))
{
    test('the keeper\'s thread asks a worker over a link, and the worker\'s keeper calls over a'
        + ` ${carrier} - a reserve, and a read that raises a cold body - are answered inside that`
        + ' wait',
    { timeout: 20_000 }, async()=>{
        const other = await across(carrier);
        try
        {
            const link = /** @type {import('./link.js').Link} */ (other.link);
            const place = link.ask('worker', 'reserveNow', ['nested'], 5_000);
            assert.ok(place !== null && place.segment >= 0, 'room granted');
            assert.equal(other.cache.keeper.under('nested').bodies, 1);
            assert.equal(other.cache.reader.put('cold/1', bodyOf(3000, 5)), true);
            other.cache.step(150);
            assert.equal(other.cache.reader.look('cold/1'), 'cold');
            const read = link.ask('worker', 'readNow', ['cold/1'], 5_000);
            assert.equal(read, other.cache.reader.with('cold/1', body=>body.length),
                'raised there');
            assert.equal(read, 3000);
            assert.equal(other.cache.keeper.figures().raised, 1);
        }
        finally
        {
            await other.end();
        }
    });
}

test('a remote reader waits for a name another thread commits: another name\'s commit only'
    + ' wakes it to look again, and a wait whose time runs out answers false', async()=>{
    const other = await across('channel');
    try
    {
        other.send('waitFor', { name: 'block/7', timeoutMs: 10_000 });
        // The worker asleep on the commit word before either commit.
        await new Promise(resolve=>setTimeout(resolve, 50));
        assert.equal(other.cache.reader.put('block/6', bodyOf(100, 6)), true);
        await new Promise(resolve=>setTimeout(resolve, 50));
        const committed = performance.timeOrigin + performance.now();
        assert.equal(other.cache.reader.put('block/7', bodyOf(100, 7)), true);
        const said = await other.next();
        assert.equal(said.said.found, true);
        assert.ok(said.said.at >= committed, 'answered after its own name\'s commit, not before');
        assert.ok(said.said.at - committed < 2000, 'woken by it, not by its time running out');
        const before = performance.now();
        assert.deepEqual((await other.run('waitFor', { name: 'block/8', timeoutMs: 100 })).found,
            false);
        assert.ok(performance.now() - before >= 99, 'waited its time');
    }
    finally
    {
        await other.end();
    }
});

test('an urgent reserve in a worker whose room only a body this thread reads makes waits for'
    + ' the read to end and is granted; one whose read outlasts its bound is refused as busy',
async()=>{
    const other = await across('channel', { cache: { now: ()=>performance.now() } });
    try
    {
        const { reader } = other.cache;
        for (const name of ['a', 'b', 'c', 'd'])
        {
            assert.equal(reader.put(name, bodyOf(60 * KIB, 1),
                reserveFlags({ onlyCopy: true, disk: 'never' })), true);
        }
        reader.drop('a');
        assert.equal(reader.put('a', bodyOf(60 * KIB, 2)), true);
        /** @type {(value?: unknown) => void} */
        let done = ()=>{};
        const reading = reader.with('a', ()=>new Promise(resolve=>{
            done = resolve;
        }));
        other.send('urgent', { name: 'e', length: 60 * KIB });
        await new Promise(resolve=>setTimeout(resolve, 200));
        assert.equal(reader.look('a'), 'hot', 'read here: kept for the worker\'s wait');
        done();
        await reading;
        const said = (await other.next()).said;
        assert.equal(said.granted, true, JSON.stringify(said));
        assert.ok(said.ms >= 150 && said.ms < 1000, `waited for the read: ${said.ms} ms`);
        assert.equal(reader.look('a'), 'cold', 'the body read went to the disk once its read'
            + ' ended');
        assert.equal(reader.look('e'), 'hot');
        let doneE = /** @type {(value?: unknown) => void} */ (()=>{});
        const readingE = reader.with('e', ()=>new Promise(resolve=>{
            doneE = resolve;
        }));
        const late = await other.run('urgent', { name: 'f', length: 60 * KIB });
        assert.equal(late.reason, 'busy', JSON.stringify(late));
        assert.ok(late.ms >= 990, `its bound waited: ${late.ms} ms`);
        doneE();
        await readingE;
        // Why it was refused crosses the wire: no wait where waiting cannot help.
        const large = await other.run('urgent', { name: 'g', length: 1 << 20 });
        assert.equal(large.reason, 'large', JSON.stringify(large));
        assert.ok(large.ms < 500, `not waited: ${large.ms} ms`);
    }
    finally
    {
        await other.end();
    }
});

test('two readers in a worker over two copies of one keeper\'s shared posted apart are one'
    + ' thread\'s holds: room only their keeps hold is refused as busy at once, and read once both'
    + ' let go', async()=>{
    const other = await across('channel', { cache: { budget: 128 * KIB, segmentBytes: 64 * KIB } });
    try
    {
        const { reader, keeper } = other.cache;
        for (const name of ['a', 'b', 'c'])
        {
            assert.equal(reader.put(name, bodyOf(56 * KIB, 1)), true, name);
        }
        assert.equal(reader.look('a'), 'cold');
        // Posted in a message of its own: the worker's second memory object over it.
        const said = await other.run('copies', { shared: keeper.shared, cold: 'a',
            kept: ['b', 'c'] });
        assert.equal(said.apart, true, 'two memory objects in the worker');
        assert.deepEqual(said.keeps, [true, true]);
        assert.equal(said.reason, 'busy', JSON.stringify(said));
        assert.ok(said.ms < 500, `refused at once: ${said.ms} ms`);
        // Both let go of, one closed: the room is there.
        const read = await other.run('read', { name: 'a' });
        assert.equal(read.sum === null, false, JSON.stringify(read));
    }
    finally
    {
        await other.end();
    }
});

test('an urgent reserve in a worker while the keeper\'s first pack opens slowly: the only copy'
    + ' that must go to the disk for room waits for the open, and is granted; not open within'
    + ' the bound, refused as not ready', async()=>{
    const plain = memoryDisk();
    /** @type {() => void} */
    let letOpen = ()=>{};
    const opening = new Promise(resolve=>{
        letOpen = ()=>resolve(undefined);
    });
    /** @type {import('./keeper.js').Disk} */
    const disk = { ...plain, open: async name=>{
        if (name.startsWith('pack-'))
        {
            await opening;
        }
        return plain.open(name);
    } };
    const other = await across('channel', { cache: { now: ()=>performance.now(), disk } });
    try
    {
        const { reader, keeper } = other.cache;
        for (const name of ['a', 'b', 'c', 'd'])
        {
            assert.equal(reader.put(name, bodyOf(60 * KIB, 1), reserveFlags({ onlyCopy: true })),
                true);
        }
        const late = await other.run('urgent', { name: 'e', length: 60 * KIB });
        assert.equal(late.reason, 'not-ready', JSON.stringify(late));
        assert.ok(late.ms >= 990, `its bound waited: ${late.ms} ms`);
        other.send('urgent', { name: 'e', length: 60 * KIB });
        await new Promise(resolve=>setTimeout(resolve, 200));
        assert.ok(keeper.figures().packNotOpen > 0, 'refused meanwhile for no pack open');
        letOpen();
        const said = (await other.next()).said;
        assert.equal(said.granted, true, JSON.stringify(said));
        assert.ok(said.ms >= 150 && said.ms < 1000, `waited for the open: ${said.ms} ms`);
        assert.equal(reader.look('a'), 'cold', 'gone to the pack once it opened');
    }
    finally
    {
        letOpen();
        await other.end();
    }
});

test('a thread that may not block waits for a name another thread commits with waitForAsync;'
    + ' its waitFor throws', async()=>{
    const other = await across('channel');
    try
    {
        await asOnAPage(async()=>{
            assert.throws(()=>other.cache.reader.waitFor('block/9', 5000), /`waitForAsync`/);
            const waiting = other.cache.reader.waitForAsync('block/9', 10_000);
            const put = await other.run('put', { name: 'block/9', length: 100, seed: 9 });
            assert.equal(put.put, true, 'committed in the worker');
            assert.equal(await waiting, true);
            assert.equal(await other.cache.reader.waitForAsync('block/10', 50), false);
        });
    }
    finally
    {
        await other.end();
    }
});
