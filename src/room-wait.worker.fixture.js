/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread of the wait for room's gate (`room-wait.itest.js`): a taker that asks for pages
 * again and again, a hoarder that takes every page it finds free and waits for none, or a
 * space of frames whose page file stalls; or, of a game's threads, the one that runs the
 * program (`engine`) and one that reads the cache's bodies (`reader`).
 */

import { parentPort } from 'node:worker_threads';
import { openClient } from './channel.js';
import { framesBytes, openFrames } from './frames.js';
import { closeTable, remoteFile } from './frames-space.fixture.js';
import { joined } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';
import { openKeeperClient } from './remote.js';

const F = 65536;
const FRAMES = 512;
const port = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
const run = await joined();
const { role, asks = 0, holdMs = 0, stallMs = 0, nullFrame = 0, seed = 0 } = run.extra;
const word = new Int32Array(new SharedArrayBuffer(4));
/** @param {number} ms */
const held = ms=>{
    Atomics.wait(word, 0, 0, ms);
};
let state = seed >>> 0;
/** @param {number} n */
const next = n=>{
    state = (state * 1103515245 + 12345) >>> 0;
    return (state >>> 8) % n;
};

/** One ask: its page given back after a while, or why it was refused, and the ms it took. */
const ask = ()=>{
    const started = performance.now();
    try
    {
        const { page } = /** @type {{ page: number }} */ (run.pages.withRoom(1,
            ()=>run.pages.take(), ()=>'no page'));
        const ms = performance.now() - started;
        held(next(holdMs + 1));
        run.pages.give(page);
        return { ms, why: '', message: '' };
    }
    catch (e){
        return { ms: performance.now() - started, why: /** @type {any} */ (e).why ?? 'threw',
            message: String(e) };
    }
};

if (role === 'taker')
{
    port.on('message', message=>{
        if (message !== 'go')
        {
            return;
        }
        /** @type {ReturnType<typeof ask>[]} */
        const answers = [];
        for (let n = 0; n < asks; n++)
        {
            answers.push(ask());
        }
        port.postMessage({ answers });
    });
}
else if (role === 'hoarder')
{
    port.on('message', message=>{
        if (message !== 'go')
        {
            return;
        }
        /** @type {number[]} */
        const hoard = [];
        const done = new Int32Array(run.extra.done);
        while (Atomics.load(done, 0) === 0)
        {
            const got = run.pages.take();
            if (got !== null)
            {
                hoard.push(got.page);
            }
            if (hoard.length > 60)
            {
                run.pages.give(/** @type {number} */ (hoard.shift()));
            }
        }
        for (const page of hoard)
        {
            run.pages.give(page);
        }
        port.postMessage('over');
    });
}
else if (role === 'engine')
{
    // The program's frames, more than the RAM has room for, touched at random; and now and
    // then a long run asked from inside its section, as a translator's room is mid-turn.
    const { frames, done, channel } = run.extra;
    const over = new Int32Array(done);
    const table = new Uint32Array(run.memory.buffer, run.place(frames * 4), frames);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
        slots: 8, identity: run.identity });
    const slot = quiet.join();
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
        at: run.place(framesBytes({ count: frames, pageCount: run.pages.count })),
        pageFile: remoteFile(openKeeperClient(openClient(channel))) });
    /** @param {() => string} call */
    const answered = call=>{
        const first = call();
        return first !== 'later' ? first : run.pages.withRoom(1, ()=>{
            space.settle();
            const answer = call();
            return answer === 'later' ? null : answer;
        }, ()=>'no page');
    };
    port.on('message', ()=>{
        let faults = 0;
        let runs = 0;
        let longest = 0;
        let nextRun = performance.now() + 300;
        for (let frame = 0; frame < frames && Atomics.load(over, 0) === 0; frame++)
        {
            answered(()=>space.map(frame * F, F));
        }
        while (Atomics.load(over, 0) === 0)
        {
            const frame = next(4) === 0 ? next(frames) : next(Math.floor(frames / 2));
            answered(()=>space.fault(frame));
            faults++;
            if ((faults & 15) === 0)
            {
                held(0.2);
            }
            if (performance.now() > nextRun)
            {
                const started = performance.now();
                quiet.enter(slot);
                try
                {
                    run.give(run.place(64 * F));
                }
                catch {
                    // Refused: what it waited is what is asked.
                }
                quiet.leave(slot);
                runs++;
                longest = Math.max(longest, performance.now() - started);
                nextRun = performance.now() + 100;
            }
        }
        port.postMessage({ faults, runs, longest });
    });
}
else if (role === 'reader')
{
    // Six bodies at a time, those on the disk asked back and waited for 250 ms.
    const { bodies, done, channel } = run.extra;
    const over = new Int32Array(done);
    const reader = run.reader(openKeeperClient(openClient(channel)).keeper);
    const later = (/** @type {number} */ ms)=>new Promise(resolve=>{
        setTimeout(resolve, ms);
    });
    port.on('message', async()=>{
        let back = 0;
        let away = 0;
        while (Atomics.load(over, 0) === 0)
        {
            let names = Array.from({ length: 6 }, ()=>`b/${next(bodies)}`)
                .filter(name=>reader.with(name, ()=>true) !== true);
            const asked = names.length;
            const started = performance.now();
            while (names.length > 0 && performance.now() - started < 250)
            {
                await later(1);
                names = names.filter(name=>reader.with(name, ()=>true) !== true);
            }
            back += asked - names.length;
            away += names.length;
            await later(4);
        }
        port.postMessage({ back, away });
    });
}
else
{
    // A space that fills the RAM with its frames, and puts them out for others' want.
    const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
    closeTable(table);
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
        slots: 8, identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
        at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
        pageFile: { evict(){
            port.postMessage('writing');
            held(stallMs);
            return true;
        }, restore: ()=>false, drop: ()=>true } });
    for (let frame = 0; run.pages.free() > 0; frame++)
    {
        space.map(frame * F, F);
    }
    port.on('message', message=>{
        if (message === 'go')
        {
            while (run.pages.demand() === 0)
            {
                held(1);
            }
            space.settle();
        }
    });
}
port.postMessage('ready');
