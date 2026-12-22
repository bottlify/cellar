/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a taker's wait for room (`pages.withRoom`) over threads: takers on theirs, the
 * keeper on this one with a disk that is slow or stalls, by a seed; a space whose write
 * stalls or whose thread ends in it. No taker is refused while a giver lives and is at it,
 * none is starved by the others, and one whose giver is gone waits for it no longer.
 */

import { test } from './test.fixture.js';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { bodyOf } from './cache.fixture.js';
import { createChannel } from './channel.js';
import { memoryDisk } from './disk.fixture.js';
import { createMemory } from './memory.js';
import { answerKeeper, serveKeeperChannel } from './remote.js';
import { reserveFlags } from './shared.js';

const KIB = 1024;
const MIB = 1024 * KIB;
const F = 65536;
/** Bodies that leave through the disk alone. */
const ONLY_COPY = reserveFlags({ onlyCopy: true });

/** @param {number} ms */
const held = ms=>{
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** The next message of `worker` that is not `past`. @param {Worker} worker @param {string} [past] */
const heard = (worker, past)=>new Promise((resolve, reject)=>{
    const hear = (/** @type {any} */ message)=>{
        if (message !== past)
        {
            worker.off('message', hear);
            resolve(message);
        }
    };
    worker.on('message', hear);
    worker.once('error', reject);
});

/** A worker of the fixture joined to `run`. @param {any} run @param {object} extra */
const thread = async(run, extra)=>{
    const worker = new Worker(new URL('./room-wait.worker.fixture.js', import.meta.url));
    const ready = heard(worker);
    await run.attach(worker, { extra });
    assert.equal(await ready, 'ready');
    return worker;
};

/** A run of 24 MiB, room for four workers and their links. */
const runOf = ()=>createMemory({ memory: { hot: 24 * MIB, limit: 72 * MIB }, threads: 5,
    small: 256 * KIB });

/**
 * A run whose RAM bodies fill, segments of eight, over a disk each of whose writes takes
 * `writeMs(n)` from when it is told to be slow, its first pack `openMs` late; bodies of
 * `length`.
 *
 * @param {(n: number) => number} writeMs @param {number} [openMs] @param {number} [length]
 */
const bodiesOf = async(writeMs, openMs = 0, length = 60 * KIB)=>{
    const run = await runOf();
    const base = memoryDisk();
    let slow = false;
    let writes = 0;
    const keeper = await run.openKeeper({ segmentBytes: 512 * KIB, disk: { ...base,
        async open(name){
            if (name.includes('pack') && openMs > 0)
            {
                await new Promise(resolve=>{
                    setTimeout(resolve, openMs);
                });
            }
            const file = await base.open(name);
            return { ...file, write(view, options){
                if (slow)
                {
                    held(writeMs(writes++));
                }
                return file.write(view, options);
            } };
        } } });
    if (openMs === 0)
    {
        await keeper.ready();
    }
    const reader = run.reader(keeper.calls);
    let n = 0;
    /** The pages taken by bodies as far as a segment fits: none of them on the disk yet. */
    const fill = ()=>{
        while (run.pages.free() > 10 && reader.put(`b/${n}`, bodyOf(length, n & 255),
            ONLY_COPY))
        {
            n++;
        }
    };
    /** The pages no segment fits in, taken: none is free. */
    const rest = ()=>{
        for (let got = run.pages.take(); got !== null; got = run.pages.take())
        {
            run.pages.placed(got.page);
        }
    };
    return { run, keeper, fill, rest,
        /** @param {boolean} on */
        slowly(on){
            slow = on;
        } };
};

for (const [what, writeMs, saving, length] of /** @type {[string, (n: number) => number, boolean, number][]} */ ([
    // Eight bodies a page: each write under the second, a page's not.
    ['every write takes 200 ms', ()=>200, false, 7 * KIB],
    ['one write stalls 1500 ms', n=>(n === 0 ? 1500 : 0), false, 60 * KIB],
    ['a save is under way as the want rises', ()=>6, true, 60 * KIB],
]))
{
    test(`a keeper at work on the want is waited for: ${what}`, async()=>{
        const { run, keeper, fill, rest, slowly } = await bodiesOf(writeMs, 0, length);
        const taker = await thread(run, { role: 'taker', asks: 1 });
        try
        {
            fill();
            rest();
            keeper.sweep();
            slowly(true);
            const done = heard(taker);
            taker.postMessage('go');
            if (saving)
            {
                assert.equal(keeper.save(), true);
            }
            const { answers: [answer] } = await done;
            assert.equal(answer.message, '');
            assert.ok(answer.ms > 1100, `past the second a taker had: ${answer.ms} ms`);
            assert.equal(run.pages.takersDemand(), 0);
        }
        finally
        {
            slowly(false);
            await taker.terminate();
            run.close();
        }
    });
}

test('a keeper whose first pack is still opening has not said that it gives none: the page comes'
    + ' once it is open', async()=>{
    const { run, keeper, fill, rest } = await bodiesOf(()=>0, 1600);
    const opened = keeper.ready();
    let open = false;
    opened.then(()=>{
        open = true;
    });
    const taker = await thread(run, { role: 'taker', asks: 1 });
    try
    {
        fill();
        rest();
        keeper.sweep();
        assert.equal(open, false, 'asked before the pack is open');
        const done = heard(taker);
        taker.postMessage('go');
        const { answers: [answer] } = await done;
        assert.equal(answer.message, '');
        assert.equal(open, true, 'answered once it was');
    }
    finally
    {
        await taker.terminate();
        run.close();
    }
});

for (const seed of [1, 2, 3])
{
    test(`seed ${seed}: three takers over a keeper whose disk is slow and stalls, beside a thread`
        + ' that takes every page it finds free: none refused, none starved', async()=>{
        let state = seed * 7919;
        /** @param {number} n */
        const next = n=>{
            state = (state * 1103515245 + 12345) >>> 0;
            return (state >>> 8) % n;
        };
        const { run, keeper, fill, rest, slowly } = await bodiesOf(n=>(n % 24 === 5 ? 1100
            : next(8)));
        const takers = [];
        for (let n = 0; n < 3; n++)
        {
            takers.push(await thread(run, { role: 'taker', asks: 8, holdMs: 3,
                seed: seed * 31 + n }));
        }
        const done = new SharedArrayBuffer(4);
        const hoarder = await thread(run, { role: 'hoarder', done });
        try
        {
            fill();
            rest();
            keeper.sweep();
            slowly(true);
            const all = Promise.all(takers.map(taker=>heard(taker)));
            hoarder.postMessage('go');
            for (const worker of takers)
            {
                worker.postMessage('go');
            }
            const answers = (await all).flatMap(one=>one.answers);
            assert.deepEqual(answers.filter(one=>one.why !== '').map(one=>one.message), []);
            assert.equal(answers.length, 24);
            assert.ok(Math.max(...answers.map(one=>one.ms)) < 6000, 'none starved');
            assert.equal(run.pages.takersDemand(), 0, 'no want left');
            const over = heard(hoarder);
            Atomics.store(new Int32Array(done), 0, 1);
            assert.equal(await over, 'over');
            assert.equal(run.pages.figures().unplaced, 0, 'every page given back');
        }
        finally
        {
            slowly(false);
            await Promise.all([hoarder, ...takers].map(worker=>worker.terminate()));
            run.close();
        }
    });
}

/** A run whose RAM another thread's space fills, its page file stalling `stallMs` a write. @param {number} stallMs */
const spaceOf = async stallMs=>{
    const run = await runOf();
    const nullFrame = run.place(F);
    const taker = await thread(run, { role: 'taker', asks: 1 });
    const space = await thread(run, { role: 'space', stallMs, nullFrame });
    assert.equal(run.pages.free(), 0);
    return { run, taker, space };
};

test('a space whose write stalls past a second is waited for', async()=>{
    const { run, taker, space } = await spaceOf(1500);
    try
    {
        const done = heard(taker);
        space.postMessage('go');
        taker.postMessage('go');
        const { answers: [answer] } = await done;
        assert.equal(answer.message, '');
        assert.ok(answer.ms > 1100 && answer.ms < 5000, `${answer.ms} ms`);
    }
    finally
    {
        await Promise.all([taker.terminate(), space.terminate()]);
        run.close();
    }
});

test('a space whose thread ends in its write: the taker waited for the write, and has a page the'
    + ' end gives back soon after, not when the write would be over', async()=>{
    const { run, taker, space } = await spaceOf(20_000);
    try
    {
        const writing = heard(space);
        const done = heard(taker);
        space.postMessage('go');
        taker.postMessage('go');
        assert.equal(await writing, 'writing');
        await new Promise(resolve=>{
            setTimeout(resolve, 1300);
        });
        // The end of a worker attached is said gone by the run.
        const ending = performance.now();
        await space.terminate();
        const { answers: [answer] } = await done;
        const ms = performance.now() - ending;
        assert.equal(answer.message, '');
        assert.ok(answer.ms > 1300, `it waited while the thread wrote: ${answer.ms} ms`);
        assert.ok(ms < 4000, `told ${ms} ms after the end`);
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
    }
    finally
    {
        await Promise.all([taker.terminate(), space.terminate()]);
        run.close();
    }
});

for (const seed of [3, 4])
{
    test(`seed ${seed}: a program larger than the RAM, long runs asked mid-turn, and a reader of`
        + ' the cache: every body asked back from the disk comes, and no run holds the program',
    async()=>{
        const run = await createMemory({ memory: { hot: 64 * MIB, limit: 192 * MIB }, threads: 5,
            small: 512 * KIB });
        // Room on the disk for all: a full page file stops every put-out till it is packed.
        const keeper = await run.openKeeper({ segmentBytes: 4 * MIB, disk: memoryDisk(),
            diskBytes: 4e9 });
        await keeper.ready();
        const nullFrame = run.place(F);
        const done = new SharedArrayBuffer(4);
        /** @param {object} extra */
        const served = extra=>{
            const channel = createChannel({ slots: 4, slotBytes: 512 });
            const server = serveKeeperChannel(channel, answerKeeper({ keeper,
                pages: run.memory }));
            return thread(run, { ...extra, channel, done, seed, nullFrame }).then(worker=>({
                worker, server }));
        };
        const bodies = 2400;
        const engine = await served({ role: 'engine', frames: 1000 });
        const reader = await served({ role: 'reader', bodies });
        const mine = run.reader(keeper.calls);
        for (let n = 0; n < bodies; n++)
        {
            assert.ok(mine.put(`b/${n}`, bodyOf(8 * KIB, n & 255), ONLY_COPY));
        }
        const sweeping = setInterval(()=>keeper.sweep(), 200);
        try
        {
            const heardOf = [engine, reader].map(({ worker })=>heard(worker));
            engine.worker.postMessage('go');
            reader.worker.postMessage('go');
            setTimeout(()=>Atomics.store(new Int32Array(done), 0, 1), 2500);
            const [ran, read] = await Promise.all(heardOf);
            assert.ok(read.back > 200, `${read.back} bodies came back from the disk`);
            assert.equal(read.away, 0, 'none still away after 250 ms');
            assert.ok(ran.runs >= 5, `${ran.runs} runs asked`);
            assert.ok(ran.longest < 900, `a run held the program ${ran.longest} ms`);
        }
        finally
        {
            clearInterval(sweeping);
            await Promise.all([engine, reader].map(({ worker })=>worker.terminate()));
            for (const { server } of [engine, reader])
            {
                server.close();
                await server.ended;
            }
            run.close();
        }
    });
}
