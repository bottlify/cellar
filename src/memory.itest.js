/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run and its workers with no message of the host's own between them: the
 * run attaches two workers, each joins, and they talk over the link `attach`
 * placed and a ring a worker placed; one is terminated and is said gone by its
 * end alone, its places back; the other is ended by `end`. The host's own
 * messages sent around the one `attach` posts arrive, both ways, in order and
 * without it. A worker that joined attaches one of its own. A worker no run
 * attached, and one that ends before it joins, are
 * refused by name. A place and a reach of a worker, the RAM full of a space's
 * frames, are given pages once that space's slow path runs.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { asOnAPage, test } from './test.fixture.js';
import { createDoorbell, doorbellBytes } from './bell.js';
import { createMemory, openMemory } from './memory.js';
import { openRing, ringMemoryAt } from './ring.js';
import { framesBytes, openFrames } from './frames.js';
import { openQuiet, quietBytes } from './quiet.js';
import { openKeeper } from './keeper.js';
import { memoryDisk } from './disk.fixture.js';
import { closeTable, keeperFile } from './frames-space.fixture.js';

const WORKER = new URL('./memory.worker.fixture.js', import.meta.url);

/**
 * Waits for `done()`, 10 s at most, then fails saying `what`.
 *
 * @param {() => boolean} done @param {string} what
 */
const until = async(done, what)=>{
    const end = performance.now() + 10_000;
    while (!done())
    {
        if (performance.now() > end)
        {
            throw new Error(`${what}: not in 10 s`);
        }
        await new Promise(resolve=>setTimeout(resolve, 5));
    }
};

/** A worker, and every message it posted. @param {object} [data] */
const started = data=>{
    const worker = new Worker(WORKER, { workerData: data });
    /** @type {any[]} */
    const said = [];
    worker.on('message', message=>said.push(message));
    return { worker, said };
};

test('an attached worker and parent both place records past the gather limit', async()=>{
    const run = await createMemory({ memory: { hot: 16 * 2 ** 20 }, threads: 4 });
    const one = started();
    const { link } = await run.attach(one.worker, { link: { capacity: 4096 } });
    const serving = link.serve();
    try
    {
        const value = 'a'.repeat(50000);
        const answer = await link.call('worker', 'echo', [value]);
        assert.ok(answer === value);
        assert.equal(link.figures().placed, 1);
    }
    finally
    {
        await run.end(one.worker);
        await serving.catch(()=>{});
        run.close();
    }
});

test('attach reopens rings by place and preserves local and foreign bells', async()=>{
    const run = await createMemory({ memory: { hot: 16 * 2 ** 20 }, threads: 4 });
    const at = run.place(doorbellBytes(), { name: 'signal' });
    const local = createDoorbell({ memory: run.memory, at });
    const foreign = createDoorbell();
    try
    {
        for (const shape of [{}, { bellA: local }, { bellB: foreign },
            { bellA: foreign, bellB: local }])
        {
            const one = started();
            const send = one.worker.postMessage.bind(one.worker);
            /** @type {any} */
            let sent;
            one.worker.postMessage = (data, transfer)=>{
                sent = data['@bottlify/cellar attach'];
                send(data, transfer);
            };
            const { link } = await run.attach(one.worker, { link: { capacity: 4096,
                words: 8, slots: 2, ...shape } });
            const serving = link.serve();
            try
            {
                assert.equal(sent.link, undefined);
                assert.ok(Number.isInteger(sent.linkAt));
                assert.equal(sent.bellA, shape.bellA === local ? local.index : shape.bellA);
                assert.equal(sent.bellB, shape.bellB === local ? local.index : shape.bellB);
                const value = 'a'.repeat(50000);
                assert.equal(await link.call('worker', 'echo', [value]), value);
            }
            finally
            {
                await run.end(one.worker);
                await serving.catch(()=>{});
            }
        }
    }
    finally
    {
        run.close();
    }
});

test('a port moved with attach (transfer) reaches the worker in its one message', async()=>{
    const run = await createMemory({ memory: { hot: 16 * 2 ** 20 }, threads: 4 });
    const one = started();
    const { port1, port2 } = new MessageChannel();
    const { link } = await run.attach(one.worker, { extra: { name: 'one', port: port2 },
        transfer: [port2] });
    const serving = link.serve();
    const heard = new Promise(resolve=>/** @type {any} */ (port1).once('message', resolve));
    assert.equal(await link.call('worker', 'portSend', ['through the port']), true);
    assert.equal(await heard, 'through the port');
    port1.close();
    await run.end(one.worker);
    await serving.catch(()=>{});
    run.close();
});

test('a range placed past the memory this thread saw, after a worker grew it, takes a view at once',
    async()=>{
        const run = await createMemory({ memory: { hot: 64 * 2 ** 20 }, threads: 4 });
        const one = started();
        const { link } = await run.attach(one.worker);
        const serving = link.serve();
        const seen = run.memory.buffer.byteLength;
        // The worker grows the memory to a run of 32 MiB and gives it back.
        const far = await link.call('worker', 'grow', [32 * 2 ** 20]);
        assert.ok(far + 32 * 2 ** 20 > seen, 'past what this thread saw');
        const at = run.place(32 * 2 ** 20);
        assert.equal(at, far, 'the same pages placed here');
        const view = new Int32Array(run.memory.buffer, at, 8 * 2 ** 20);
        assert.ok(view.every(word=>word === 0));
        run.give(at);
        await run.end(one.worker);
        await serving.catch(()=>{});
        run.close();
    });

test('two workers attached talk over the memory alone; one terminated is gone by its end, its'
    + ' places back; the host\'s own messages pass in order around attach', async()=>{
    const run = await createMemory({ memory: { hot: 32 * 2 ** 20 }, threads: 8 });
    const before = run.figures();
    const handlers = { run: { twice: (/** @type {number} */ value)=>2 * value } };
    const one = started();
    const two = started();
    one.worker.postMessage('run before');
    const [first, second] = await Promise.all([
        run.attach(one.worker, { extra: { name: 'one' }, handlers }),
        run.attach(two.worker, { extra: { name: 'two' }, handlers }),
    ]);
    one.worker.postMessage('run after');
    await assert.rejects(run.attach(one.worker), /attached already/);
    const serving = [first.link.serve(), second.link.serve()];
    assert.notEqual(first.id, second.id);
    assert.deepEqual(await first.link.call('worker', 'extra', []), { name: 'one' });
    assert.deepEqual(await second.link.call('worker', 'extra', []), { name: 'two' });
    // A call each way, at depth: the worker asks the run back before it answers.
    assert.equal(await first.link.call('worker', 'askBack', [20]), 41);
    // A ring the worker placed, read here from its place alone.
    for (const [side, link] of /** @type {const} */ ([[1, first.link], [2, second.link]]))
    {
        const at = await link.call('worker', 'ring', [3]);
        const ring = openRing(ringMemoryAt(run.memory, at));
        /** @type {number[][]} */
        const read = [];
        ring.drain(bytes=>{
            read.push([...bytes]);
        });
        assert.equal(read.length, 3, `worker ${side}'s ring`);
    }
    const busy = run.figures();
    assert.equal(busy.workers, 2);
    assert.equal(busy.identities.live, 3);
    assert.ok(busy.places.small.used > before.places.small.used);
    // Terminated: nobody says it gone but its end.
    await two.worker.terminate();
    await until(()=>run.figures().workers === 1, 'the terminated worker said gone');
    await assert.rejects(second.link.call('worker', 'extra', []), /closed/);
    one.worker.postMessage('report');
    await until(()=>one.said.some(message=>message?.seen !== undefined), 'the report');
    assert.deepEqual(one.said.find(message=>message?.seen !== undefined).seen,
        ['run before', 'run after', 'report']);
    assert.deepEqual(one.said.slice(0, 2), ['worker before', 'worker after']);
    assert.equal(two.said.at(-1), 'worker after', 'nothing failed in the worker terminated');
    await run.end(one.worker);
    await Promise.allSettled(serving);
    const after = run.figures();
    assert.equal(after.workers, 0);
    assert.equal(after.identities.live, 1);
    assert.equal(after.identities.fencedEver - before.identities.fencedEver, 2);
    assert.equal(after.places.small.used, before.places.small.used, 'every range back');
    assert.equal(after.pages.free, before.pages.free);
    run.close();
});

test('a worker that joined attaches a worker of its own, and the two talk over that link',
    async()=>{
        const run = await createMemory({ memory: { hot: 32 * 2 ** 20 }, threads: 8 });
        const before = run.figures();
        const one = started();
        const { link } = await run.attach(one.worker, { extra: { name: 'one' } });
        const serving = link.serve();
        try
        {
            assert.deepEqual(await link.call('worker', 'child', []),
                { extra: { name: 'child' }, asked: 11 });
        }
        finally
        {
            await run.end(one.worker);
            await serving.catch(()=>{});
        }
        const after = run.figures();
        assert.equal(after.identities.live, 1, 'the child said gone with its parent');
        assert.equal(after.places.small.used, before.places.small.used, 'every range back');
        run.close();
    });

test('a worker that joined opens a second link through its object\'s link(), its parent link'
    + ' beside it', async()=>{
    const run = await createMemory({ memory: { hot: 32 * 2 ** 20 }, threads: 4 });
    const before = run.figures();
    const one = started();
    const { link } = await run.attach(one.worker);
    const serving = link.serve();
    try
    {
        assert.equal(await link.call('worker', 'second', []), 42);
        assert.equal(await link.call('worker', 'extra', []), undefined, 'the parent link still');
    }
    finally
    {
        await run.end(one.worker);
        await serving.catch(()=>{});
    }
    assert.equal(run.figures().places.small.used, before.places.small.used, 'every range back');
    run.close();
});

test('a worker no run attached says what it waited for; one that ends first is refused',
    async()=>{
        const alone = started({ timeoutMs: 200 });
        await until(()=>alone.said.some(message=>message?.failed !== undefined), 'the refusal');
        assert.match(alone.said.find(message=>message?.failed !== undefined).failed,
            /joined\(\) waited 200 ms for the message the run's attach\(worker\) posts/);
        await alone.worker.terminate();
        const run = await createMemory({ memory: { hot: 8 * 2 ** 20 }, threads: 4 });
        const before = run.figures();
        const throws = started({ role: 'throws' });
        await assert.rejects(run.attach(throws.worker), /ended before it joined: a worker that/);
        const after = run.figures();
        assert.equal(after.identities.live, 1);
        assert.equal(after.places.small.used, before.places.small.used);
        run.close();
    });

test('a worker whose link fails to open after its memory did gives its place back at once',
    async()=>{
        const run = await createMemory({ memory: { hot: 8 * 2 ** 20 }, threads: 4 });
        const before = run.figures().identities.live;
        const bad = started({ role: 'badLink' });
        const attaching = run.attach(bad.worker, { timeoutMs: 5000 });
        await until(()=>bad.said.some(message=>message?.failed !== undefined), 'its failure');
        assert.match(bad.said.find(message=>message?.failed !== undefined).failed,
            /unsentLimit -1/);
        // Its place parted by the worker itself, while the run still waits.
        await until(()=>run.figures().identities.live === before, 'its place given back');
        await bad.worker.terminate();
        await assert.rejects(attaching, /ended before it joined/);
        assert.equal(run.figures().identities.live, before);
        run.close();
    });

test('a worker whose link fails to open and whose close then meets a lock held says both: its'
    + ' join settles, and its end gives its place back', async()=>{
    const run = await createMemory({ memory: { hot: 8 * 2 ** 20 }, threads: 4 });
    const holder = openMemory(run.memory);
    const before = run.figures().identities.live;
    const bad = started({ role: 'badLink' });
    const attaching = run.attach(bad.worker, { timeoutMs: 5000 });
    // The places' lock held by a live thread once the attach has posted: the worker's
    // close, giving back its ranges, is LockHeld past the bound.
    const lock = new Int32Array(run.memory.buffer, 0, 8);
    Atomics.store(lock, 7, holder.identity.id);
    try
    {
        await until(()=>bad.said.some(message=>message?.failed !== undefined), 'its failure');
    }
    finally
    {
        Atomics.store(lock, 7, 0);
        await bad.worker.terminate();
    }
    const failed = bad.said.find(message=>message?.failed !== undefined)?.failed;
    assert.match(failed, /unsentLimit -1/);
    assert.match(failed, /a close stopped at giving back its ranges/);
    await assert.rejects(attaching, /ended before it joined/);
    assert.equal(run.figures().identities.live, before, 'its place given back by its end');
    holder.close();
    run.close();
});

/**
 * A space of frames over the run's own pages, its state, table, quiet and null
 * frame in ranges placed there, its page file a keeper on a memory of its own;
 * its frames mapped until no page of the RAM is free.
 *
 * @param {Awaited<ReturnType<typeof createMemory>>} run
 */
const fullOfFrames = async run=>{
    const FRAMES = 1024;
    const keeper = await openKeeper({ budget: 16 * 2 ** 20, segmentBytes: 1 << 16,
        disk: memoryDisk() });
    await keeper.ready();
    const nullFrame = run.place(65536);
    const tableAt = run.place(FRAMES * 4);
    const table = new Uint32Array(run.memory.buffer, tableAt, FRAMES);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
        identity: run.identity });
    const space = openFrames({ memory: run.memory, table,
        at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })), nullFrame,
        pages: run.pages, quiet,
        pageFile: keeperFile(keeper) });
    let frame = 0;
    while (run.pages.free() > 0)
    {
        assert.equal(space.map(frame++ * 65536, 65536), 'ok');
    }
    return { keeper, space, frames: frame };
};

/**
 * `call`'s answer, this thread running the space's slow path (`settle`) until it comes.
 *
 * @template T @param {Promise<T>} call @param {import('./frames.js').Frames} space
 * @returns {Promise<T>}
 */
const settlingUntil = async(call, space)=>{
    let done = false;
    const answered = call.finally(()=>{
        done = true;
    });
    await until(()=>{
        space.settle();
        return done;
    }, 'the call answered');
    return answered;
};

test('a worker\'s place and reach, the RAM full of a space\'s frames, are given pages once that'
    + ' space\'s slow path runs: its coldest put out to the page file, no demand left', async()=>{
    const run = await createMemory({ memory: { hot: 8 * 2 ** 20, reserve: 2 ** 20 },
        threads: 8 });
    const reaching = run.place(4 * 65536, { reaching: true });
    const one = started();
    const { link } = await run.attach(one.worker);
    const serving = link.serve();
    // Past a quarter of the small ranges' segment: a run, given back during a wait.
    const kept = run.place(5 * 65536);
    const { keeper, space } = await fullOfFrames(run);
    try
    {
        assert.equal(run.pages.free(), 0);
        // Past a quarter of the small ranges' segment: a run of whole pages.
        const at = await settlingUntil(link.call('worker', 'hold', [5 * 65536]), space);
        assert.ok(at > 0, 'placed');
        assert.ok(await settlingUntil(link.call('worker', 'reach', [reaching, 0, 65536]), space));
        assert.equal(run.pages.charged(reaching / 65536), true);
        const gave = space.figures().gaveForDemand + space.figures().gaveForRun;
        assert.ok(gave >= 6, `its frames gave for both: ${gave}`);
        assert.ok(space.figures().pagesOut >= 6, 'put out to the page file');
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
        // The space's thread never runs its slow path: the wait runs out, and asks no more.
        await assert.rejects(link.call('worker', 'reach', [reaching, 65536, 2 * 65536]),
            /no room to reach byte 65536 .*; 1 page asked of the spaces of frames, none given in/);
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
        await assert.rejects(link.call('worker', 'hold', [5 * 65536]),
            /no room for 327680 bytes.*; a run of 5 pages asked of the spaces of frames, not made/);
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
        // A range given back during the wait rings no bell: taken once more at the
        // deadline, the place is given it, not refused.
        const holding = link.call('worker', 'hold', [5 * 65536]);
        await new Promise(resolve=>setTimeout(resolve, 200));
        run.give(kept);
        assert.equal(await holding, kept, 'the pages given back, taken at the deadline');
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
    }
    finally
    {
        await run.end(one.worker);
        await serving.catch(()=>{});
    }
    space.close({ end: true });
    await keeper.close();
    run.close();
});

test('a place and a reach on a thread that may not block, the RAM full of a space\'s frames,'
    + ' refuse at once, naming why, asking nothing; where the thread may wait, the same are'
    + ' given pages', async()=>{
    const run = await createMemory({ memory: { hot: 8 * 2 ** 20, reserve: 2 ** 20 },
        threads: 8 });
    const reaching = run.place(4 * 65536, { reaching: true });
    const one = started();
    const { link } = await run.attach(one.worker);
    const serving = link.serve();
    const { keeper, space } = await fullOfFrames(run);
    try
    {
        // A space's own want of others, which the refusals leave as it is.
        run.pages.want(3);
        const refusal = /; this thread may not wait for the spaces of frames to give pages$/;
        // Past a quarter of the small ranges' segment: a run of whole pages.
        assert.throws(()=>asOnAPage(()=>run.place(5 * 65536)), refusal);
        assert.throws(()=>asOnAPage(()=>run.reach(reaching, 0, 65536)), refusal);
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [3, 0],
            'nothing asked, the space\'s want left');
        assert.equal(run.pages.charged(reaching / 65536), false);
        run.pages.met(3);
        // The same on a thread that may wait: given pages once the space's slow path runs.
        assert.ok(await settlingUntil(link.call('worker', 'hold', [5 * 65536]), space) > 0);
        assert.ok(await settlingUntil(link.call('worker', 'reach', [reaching, 0, 65536]), space));
        assert.deepEqual([run.pages.demand(), run.pages.takersDemand()], [0, 0]);
    }
    finally
    {
        await run.end(one.worker);
        await serving.catch(()=>{});
    }
    space.close({ end: true });
    await keeper.close();
    run.close();
});

test('a worker\'s end made inside a handler of its own link gives the link\'s range back once that'
    + ' handler\'s pump has left, never inside it', async()=>{
    const run = await createMemory({ memory: { hot: 32 * 2 ** 20 }, threads: 8 });
    const before = run.figures();
    const one = started();
    /** @type {number[]} */
    const runs = [];
    const handlers = { run: { twice: (/** @type {number} */ value)=>{
        // The worker's end, as its exit event says it, inside this side's pump.
        one.worker.emit('exit', 1);
        runs.push(run.figures().places.runs);
        return 2 * value;
    } } };
    const { link } = await run.attach(one.worker, { handlers });
    const serving = link.serve();
    const answer = link.call('worker', 'askBack', [20]).catch(e=>e);
    await until(()=>runs.length > 0, 'the handler ran');
    assert.deepEqual(runs, [before.places.runs + 1], 'the link\'s range held inside the pump');
    await until(()=>run.figures().workers === 0, 'the end finished');
    assert.equal(run.figures().places.runs, before.places.runs, 'given back after the pump');
    await answer;
    await serving;
    await one.worker.terminate();
    run.close();
});

test('two workers ended at once, one of them inside the memory\'s lock, its end told after the'
    + ' other\'s: neither end waits for the dead one, and both are done', async()=>{
    const run = await createMemory({ memory: { hot: 16 * 2 ** 20 }, threads: 4 });
    const holder = started();
    const other = started();
    // Its end reaches this thread's event loop after the other's.
    let told = false;
    const late = { postMessage: (/** @type {any[]} */ ...said)=>/** @type {any} */ (
        holder.worker).postMessage(...said), on(/** @type {string} */ name,
        /** @type {(...said: any[]) => void} */ take)
    {
        holder.worker.on(name, name !== 'exit' ? take : (...said)=>setTimeout(()=>{
            take(...said);
            told = true;
        }, 300));
        return late;
    }, off: ()=>late };
    const { link } = await run.attach(/** @type {any} */ (late));
    await run.attach(other.worker);
    const free = run.pages.free();
    /** @type {unknown[]} */
    const failed = [];
    const error = console.error;
    console.error = (...said)=>failed.push(...said);
    // The longest this thread's event loop stood.
    let longest = 0;
    let last = performance.now();
    const beat = setInterval(()=>{
        longest = Math.max(longest, performance.now() - last);
        last = performance.now();
    }, 5);
    try
    {
        link.call('worker', 'stopHolding', []).catch(()=>{});
        await until(()=>holder.said.includes('holding'), 'the lock held');
        last = performance.now();
        holder.worker.terminate();
        other.worker.terminate();
        // Asked before, the figures would meet the lock themselves.
        await until(()=>told, 'the holder\'s end');
        await until(()=>run.figures().workers === 0, 'both ends done');
        assert.deepEqual(failed.map(String), []);
        assert.ok(longest < 250, `the host stood ${longest} ms`);
        run.give(run.place(65536));
        assert.ok(run.pages.free() >= free);
    }
    finally
    {
        clearInterval(beat);
        console.error = error;
        run.close();
    }
});
