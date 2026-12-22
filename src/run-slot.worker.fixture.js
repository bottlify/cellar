/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread of the gate of threads short of pages at once (`run-slot.itest.js`): a space of its
 * own, a share of the RAM in its frames, and what it is told: to fill it, to ask once from
 * inside its section, to sit inside it, or to do all of it at random for a while.
 */

import { parentPort } from 'node:worker_threads';
import { framesBytes, openFrames } from './frames.js';
import { closeTable } from './frames-space.fixture.js';
import { joined } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';

const F = 65536;
const FRAMES = 1024;
const port = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
const run = await joined();
const { share = 0, wanted, nullFrame, gate, writeMs = 0, seed = 1, into = -1 } = run.extra;
const word = new Int32Array(gate);
const asleep = new Int32Array(new SharedArrayBuffer(4));
/** @param {number} ms */
const held = ms=>{
    Atomics.wait(asleep, 0, 0, ms);
};
let state = seed >>> 0;
/** @param {number} n */
const next = n=>{
    state = (state * 1103515245 + 12345) >>> 0;
    return (state >>> 8) % n;
};
const table = new Uint32Array(run.memory.buffer, run.place(FRAMES * 4), FRAMES);
closeTable(table);
const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
    identity: run.identity });
const slot = quiet.join();
const pageFile = { evict(){
    writeMs > 0 && held(writeMs);
    return true;
}, restore: ()=>false, drop: ()=>true };
const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
    at: run.place(framesBytes({ count: FRAMES, pageCount: run.pages.count })),
    pageFile });

/** `length` pages asked for: the first, or why there are none, and the ms it took. @param {number} length */
const asked = length=>{
    const started = performance.now();
    /** @type {{ page: number } | null} */
    let got = null;
    let why = '';
    let said = '';
    try
    {
        got = run.pages.withRoom(length, ()=>(length === 1 ? run.pages.take()
            : run.pages.takeRun(length)), ()=>'no pages');
    }
    catch (e){
        why = /** @type {any} */ (e).why ?? 'threw';
        said = String(e);
    }
    return { ms: performance.now() - started, page: got === null ? 0 : got.page, why, said };
};
/** @param {number} page @param {number} length */
const given = (page, length)=>{
    for (let at = page; at > 0 && at < page + length; at++)
    {
        run.pages.give(at);
    }
};

const does = {
    fill(){
        const its = share > 0 ? share : Atomics.load(word, 2);
        for (let frame = 0; frame < its && run.pages.free() > 0; frame++)
        {
            space.map(frame * F, F);
        }
        return 'full';
    },
    ask(){
        quiet.enter(slot);
        // All of them at once, each inside its section by then.
        Atomics.add(word, 1, 1);
        Atomics.wait(word, 0, 0);
        const answer = asked(wanted);
        quiet.leave(slot);
        given(answer.page, wanted);
        space.settle();
        // Refused inside, it asks again outside, as a host does.
        const again = answer.why === '' ? answer : asked(wanted);
        answer.why === '' || given(again.page, wanted);
        space.settle();
        return { ...answer, again: again.why };
    },
    // Inside its own section, as a thread serving a process is, a frame of another process's
    // space mapped by an opening of its own there, asked for as a host asks (`withRoom`).
    across(){
        const there = openFrames({ pages: run.pages, space: into, pageFile });
        quiet.enter(slot);
        Atomics.add(word, 1, 1);
        Atomics.wait(word, 0, 0);
        const started = performance.now();
        const mapped = ()=>{
            try
            {
                return run.pages.withRoom(1, ()=>{
                    space.settle();
                    const answer = there.map(1000 * F, F);
                    return answer === 'later' ? null : answer;
                }, ()=>'no page');
            }
            catch (e){
                return /** @type {any} */ (e).why ?? String(e);
            }
        };
        const first = mapped();
        const ms = performance.now() - started;
        quiet.leave(slot);
        space.settle();
        return { ms, why: first, again: first === 'ok' ? 'ok' : mapped() };
    },
    // Inside its section, asking for nothing, until the gate moves.
    sit(){
        quiet.enter(slot);
        Atomics.add(word, 1, 1);
        Atomics.wait(word, 0, 0);
        quiet.leave(slot);
        space.settle();
        return 'left';
    },
    // Sections, runs, single pages and its own frames in any order, then all given back.
    random(){
        const until = performance.now() + 2500;
        /** @type {Record<string, number>} */
        const counts = { asks: 0, got: 0, longest: 0 };
        /** @type {string[]} */
        const odd = [];
        while (performance.now() < until)
        {
            const inside = next(3) > 0;
            inside && quiet.enter(slot);
            const length = next(2) === 0 ? 1 : 2 + next(7);
            const { ms, page, why, said } = asked(length);
            counts.asks++;
            counts.got += page > 0 ? 1 : 0;
            counts.longest = Math.max(counts.longest, ms);
            why !== '' && !['pinned', 'apart'].includes(why) && odd.push(said);
            inside && quiet.leave(slot);
            held(next(3));
            given(page, length);
            space.settle();
            // Its frames come back, so the RAM stays full.
            for (let n = 0; n < length; n++)
            {
                space.fault(next(share > 0 ? share : Atomics.load(word, 2)));
            }
        }
        // Till every one is done: a space ended gives nothing for another's want.
        Atomics.add(word, 1, 1);
        while (Atomics.load(word, 0) === 0)
        {
            space.settle();
            held(1);
        }
        while (!space.close({ end: true }))
        {
            held(1);
        }
        return { ...counts, odd };
    },
};
port.on('message', message=>port.postMessage(does[/** @type {keyof typeof does} */ (message)]()));
port.postMessage('ready');
