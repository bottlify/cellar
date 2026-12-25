/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The threads of `held-home.itest.js`: `asks`, a program short of its page's home or of any page;
 * `holds`, another that keeps the home for a run it asked; `steps`, a giver at work for others.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { mapFrame } from './frame-table.js';
import { framesBytes, openFrames } from './frames.js';
import { createMemory, openMemory } from './memory.js';
import { openQuiet, quietBytes } from './quiet.js';

const F = 65536;
const MIB = 1 << 20;
const COUNT = 2048;
const port = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
const { role, go } = workerData;
/** 1 as the asker may begin, 2 as the others are to stop. */
const word = new Int32Array(go);
/** @param {number} ms */
const held = ms=>{
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
/** The deepest stack `work` was seen at. */
let deepest = 0;
const depth = ()=>{
    Error.stackTraceLimit = 5000;
    deepest = Math.max(deepest, String(new Error('depth').stack).split('\n').length);
};
/** @param {() => unknown} work */
const timed = work=>{
    const began = performance.now();
    /** @type {string} */
    let said;
    try
    {
        said = String(work());
    }
    catch (e){
        said = String(e).slice(0, 300);
    }
    return { said, ms: performance.now() - began };
};

if (role === 'home')
{
    const run = await createMemory({ memory: { hot: 96 * MIB, window: 64 * MIB, limit: 288 * MIB },
        threads: 8 });
    const nullFrame = run.place(F);
    const table = new Uint32Array(run.memory.buffer, run.place(COUNT * 4), COUNT);
    for (let frame = 0; frame < COUNT; frame++)
    {
        mapFrame(table, nullFrame, frame, -1);
    }
    const flags = { at: run.place(COUNT * 16), bit: 128 };
    /** @type {Map<string, Uint8Array>} */
    const disk = new Map();
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages,
        at: run.place(framesBytes({ count: COUNT, pageCount: run.pages.count })),
        quiet: openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })), slots: 8,
            identity: run.identity }), window: { flags }, pageFile: { evict: (name, view)=>{
            disk.set(name, view.slice());
            return true;
        }, restore: (name, view)=>{
            view.set(/** @type {Uint8Array} */ (disk.get(name)));
            return true;
        }, drop: name=>disk.delete(name) } });
    space.map(0, 64 * F);
    run.pages.withRoom(1, ()=>{
        space.evictNow(0, 32 * F);
        space.settle();
        return space.figures().onDisk > 0 ? 1 : null;
    }, ()=>'none went out');
    space.settle();
    port.postMessage({ memory: run.memory, home: (space.window?.at ?? NaN) / F });
    Atomics.wait(word, 0, 0);
    const { free } = run.pages;
    run.pages.free = ()=>{
        depth();
        return free();
    };
    let longest = 0;
    let asks = 0;
    // As a host's fault: asked again in its turn till it has its page.
    const all = timed(()=>run.pages.withRoom(1, ()=>{
        const one = timed(()=>space.fault(0));
        longest = Math.max(longest, one.ms);
        asks++;
        if (one.said !== 'ok' && one.said !== 'later')
        {
            throw new Error(one.said);
        }
        return one.said === 'ok' ? 'ok' : null;
    }, ()=>'no page'));
    port.postMessage({ ...all, longest, asks, deepest });
}
else if (role === 'page')
{
    const run = await createMemory({ memory: { hot: 8 * MIB }, threads: 4 });
    for (let one = run.pages.take(); one !== null; one = run.pages.take())
    {
        run.pages.placed(one.page);
    }
    const space = run.pages.joinSpace();
    run.pages.joined(space);
    run.pages.hold(space, 8);
    port.postMessage({ memory: run.memory });
    Atomics.wait(word, 0, 0);
    port.postMessage(timed(()=>run.pages.withRoom(1, ()=>null, ()=>'no page')));
}
else
{
    const { pages } = openMemory(workerData.memory);
    let said = false;
    while (Atomics.load(word, 0) !== 2)
    {
        if (role === 'steps')
        {
            pages.step();
        }
        else if (!pages.runAsks(pages.run()?.generation ?? 0))
        {
            const asked = pages.askRun(16);
            asked !== 0 && pages.chooseRun(asked, workerData.home);
        }
        if (!said && (role === 'steps' || (pages.run()?.page ?? -1) === workerData.home))
        {
            said = true;
            port.postMessage('at it');
        }
        held(1);
    }
    pages.dropRun();
    port.postMessage('over');
}
