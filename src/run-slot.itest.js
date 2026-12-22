/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Threads each inside a section of a space of its own, all short of pages at once, every page
 * there is a frame of another's: each frame waits for a thread that waits for another's. Of a
 * circle some are told so at once and leave their sections, and the rest have their pages -
 * never a wait that only its bound ends; and where there is no circle, nobody is refused.
 */

import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { test } from './test.fixture.js';
import { createMemory } from './memory.js';

const F = 65536;
const MIB = 1024 * 1024;

/** @param {number} ms */
const after = ms=>new Promise(resolve=>{
    setTimeout(resolve, ms);
});
/** The next message of `worker`. @param {Worker} worker @returns {Promise<any>} */
const heard = worker=>new Promise((resolve, reject)=>{
    worker.once('message', resolve);
    worker.once('error', reject);
});

/**
 * A run of 24 MiB and a worker of the fixture for each of `each`, what it is told by; `work`
 * done with them, and all of it closed.
 *
 * @param {Record<string, number>[]} each @param {number} charged  pages of the address room
 *     reached first, as many of the RAM's owed for them
 * @param {(all: { run: any, told: (n: number, what: string) => Promise<any>, workers: Worker[],
 *     gate: Int32Array, fill: () => Promise<void>, inside: (n: number) => Promise<void>,
 *     go: () => void }) => Promise<void>} work
 */
const withThreads = async(each, charged, work)=>{
    const run = await createMemory({ memory: { hot: 24 * MIB, limit: 72 * MIB, reserve: 16 * MIB },
        threads: 6, small: 256 * 1024 });
    const nullFrame = run.place(F);
    charged > 0 && run.reach(run.place(charged * F, { reaching: true }), 0, charged * F);
    // Whether they go, how many are inside, and how many frames the next to fill maps.
    const gate = new Int32Array(new SharedArrayBuffer(12));
    /** @type {Worker[]} */
    const workers = [];
    const told = (/** @type {number} */ n, /** @type {string} */ what)=>{
        const answer = heard(workers[n]);
        workers[n].postMessage(what);
        return answer;
    };
    try
    {
        for (const one of each)
        {
            const worker = new Worker(new URL('./run-slot.worker.fixture.js', import.meta.url));
            workers.push(worker);
            const ready = heard(worker);
            await run.attach(worker, { extra: { wanted: 1, nullFrame, gate: gate.buffer,
                ...one } });
            assert.equal(await ready, 'ready');
        }
        await work({ run, told, workers, gate,
            async fill(){
                // As much for each, of what their links left: one with no frame is in no circle.
                for (let n = 0; n < each.length; n++)
                {
                    Atomics.store(gate, 2, Math.ceil(run.pages.free() / (each.length - n)));
                    await told(n, 'fill');
                }
                while (run.pages.take() !== null)
                {
                    // The pages no space mapped: none is free.
                }
            },
            async inside(count){
                while (Atomics.load(gate, 1) < count)
                {
                    await after(2);
                }
            },
            go(){
                Atomics.store(gate, 0, 1);
                Atomics.notify(gate, 0);
            } });
    }
    finally
    {
        await Promise.all(workers.map(worker=>worker.terminate()));
        run.close();
    }
};

/** Threads, pages wanted, pages charged. @type {[number, number, number][]} */
const circles = [[2, 1, 0], [2, 8, 0], [3, 1, 0], [3, 8, 0], [2, 1, 40], [2, 8, 40], [3, 1, 40],
    [3, 8, 40]];
for (const [threads, wanted, charged] of circles)
{
    test(`${charged} pages charged, ${threads} threads inside sections of their own spaces want`
        + ` ${wanted === 1 ? 'a page' : 'a run'} of each other's frames at once: one or more has`
        + ' it, the others are'
        + ' refused, none held', async()=>{
        await withThreads(Array.from({ length: threads }, ()=>({ wanted })), charged,
            async({ run, told, fill, inside, go })=>{
                await fill();
                const answers = Array.from({ length: threads }, (_, n)=>told(n, 'ask'));
                await inside(threads);
                go();
                const all = await Promise.all(answers);
                const said = JSON.stringify(all);
                assert.ok(all.every(({ ms })=>ms < 800), said);
                assert.ok(all.some(({ why })=>why === ''), said);
                assert.ok(all.every(({ why })=>['', 'pinned', 'apart'].includes(why)), said);
                assert.ok(all.every(({ again })=>again === ''), `served in the end: ${said}`);
                assert.equal(run.pages.figures().runsOverdue, 0);
                assert.deepEqual([run.pages.demand(), run.pages.run()], [0, null]);
            });
    });
}

test('two threads, each inside a section of its own space, map a frame of the other\'s, every page'
    + ' the two spaces\': neither is held, and each has its frame in the end', async()=>{
    // The spaces join in the order the threads are made: the first at place 0.
    await withThreads([{ into: 1 }, { into: 0 }], 40,
        async({ run, told, fill, inside, go })=>{
            await fill();
            const answers = [told(0, 'across'), told(1, 'across')];
            await inside(2);
            go();
            const all = await Promise.all(answers);
            const said = JSON.stringify(all);
            assert.ok(all.every(({ ms })=>ms < 800), said);
            assert.ok(all.every(({ why })=>['ok', 'pinned'].includes(why)), said);
            assert.ok(all.every(({ again })=>again === 'ok'), said);
            assert.equal(run.pages.figures().runsOverdue, 0);
        });
});

test('a run held up by a thread whose own page is on its way is waited for, not refused: no circle',
    async()=>{
        // The last has one frame, slow to write: the second's page. The first's run is of the
        // second's frames, which come once it has that page and leaves.
        await withThreads([{ share: 4, wanted: 8 }, { share: 500, wanted: 1, writeMs: 400 },
            { share: 1 }], 0, async({ told, workers, gate, inside, go })=>{
            await told(2, 'fill');
            await told(0, 'fill');
            await told(1, 'fill');
            const second = told(1, 'ask');
            await inside(1);
            const first = told(0, 'ask');
            await inside(2);
            go();
            const all = await Promise.all([first, second]);
            assert.deepEqual(all.map(({ why })=>why), ['', ''], JSON.stringify(all));
            assert.ok(workers.length === 3 && gate[0] === 1);
        });
    });

test('a thread that ends as it waits inside its section marks its space no more: its frames go'
    + ' for the next want', async()=>{
    await withThreads([{}, {}], 40, async({ run, told, workers, gate, fill,
        inside, go })=>{
        await fill();
        // The first waits for the second's frames, whose thread sits inside its section.
        const sat = told(1, 'sit');
        await inside(1);
        const lost = told(0, 'ask').catch(()=>null);
        await inside(2);
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0, 1);
        void lost;
        go();
        await sat;
        await workers[0].terminate();
        await after(50);
        const started = performance.now();
        const got = run.pages.withRoom(1, ()=>run.pages.take(), ()=>'no page');
        assert.ok(got.page > 0 && performance.now() - started < 800);
        run.pages.give(got.page);
    });
});

for (const [seed, charged] of [[1, 0], [2, 40], [3, 40]])
{
    test(`seed ${seed}, ${charged} pages charged: 4 threads inside sections and out, runs and`
        + ' single pages asked at random,'
        + ' the RAM full: every ask answered by its pages or at once, and no page lost',
    async()=>{
        await withThreads(Array.from({ length: 4 }, (_, n)=>({ share: 96, seed: seed * 16 + n })),
            charged,
            async({ run, told, inside, go })=>{
                const free = run.pages.free();
                for (let n = 0; n < 4; n++)
                {
                    await told(n, 'fill');
                }
                const answers = Array.from({ length: 4 }, (_, n)=>told(n, 'random'));
                await inside(4);
                go();
                const all = await Promise.all(answers);
                const said = JSON.stringify(all);
                assert.deepEqual(all.flatMap(({ odd })=>odd), [], said);
                assert.ok(all.every(({ longest })=>longest < 900), said);
                assert.ok(all.every(({ got })=>got > 0), said);
                assert.equal(run.pages.free(), free, 'every page back');
                assert.equal(run.pages.figures().runsOverdue, 0);
                assert.deepEqual([run.pages.demand(), run.pages.run()], [0, null]);
            });
    });
}
