/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A worker of a run (`memory.itest.js`): it takes its part with `joined()` and
 * from then on talks over the link alone - places a ring and fills it, asks the
 * run back - while the host's own messages go on around it: those it is sent it
 * keeps, in order, and answers them when asked; attaches a worker of its own
 * (`child`), opens a second link through its object's `link` (`second`); places
 * and reaches ranges where the RAM is full of frames (`hold`, `reach`). In a
 * browser or under node;
 * under node, `workerData` may say `role: 'throws'`, a worker that ends before
 * it joins, or give `timeoutMs`, for a worker no run attaches.
 */

import { joined } from './memory.js';
import { createRingMemory, openRing, ringBytes } from './ring.js';
import { createLinkMemory, linkBytes } from './link.js';

// Asked for at once, not awaited: the host's listener is added in the same turn
// as joined()'s, before any message is dispatched.
const node = /** @type {any} */ (globalThis).process?.getBuiltinModule?.('node:worker_threads');
/** This thread's messages: node's port, or a browser worker's own. */
const port = node === undefined
    ? { send: (/** @type {any} */ data)=>self.postMessage(data),
        on: (/** @type {(data: any) => void} */ take)=>self.addEventListener('message',
            event=>take(event.data)) }
    : { send: (/** @type {any} */ data)=>node.parentPort.postMessage(data),
        on: (/** @type {(data: any) => void} */ take)=>node.parentPort.on('message', take) };
const { role, timeoutMs } = node?.workerData ?? {};
if (role === 'throws')
{
    throw new Error('a worker that ends before it joins');
}
/** @type {Awaited<ReturnType<typeof joined>>} */
let here;
// `role: 'badLink'`: a side of the link it cannot open, after the memory it did.
const calls = role === 'badLink' ? { unsentLimit: -1 } : undefined;
const joining = joined({ timeoutMs, calls, handlers: { worker: {
    /** A range of `bytes` placed and given back here: the memory grown to it. @param {number} bytes */
    grow(bytes){
        const at = here.place(bytes);
        here.give(at);
        return at;
    },
    /**
     * This thread stopped for good at its first take of a lock it holds in its name, the
     * lock held: as one is that is terminated there. Its host is told by a message.
     */
    stopHolding(){
        const take = Atomics.compareExchange;
        /** @type {any} */ (Atomics).compareExchange = (/** @type {any} */ words,
            /** @type {number} */ at, /** @type {number} */ free, /** @type {number} */ held)=>
        {
            const was = /** @type {any} */ (take)(words, at, free, held);
            if (free === 0 && was === 0 && held === here.identity.id)
            {
                port.send('holding');
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
            }
            return was;
        };
        here.place(4096);
    },
    /** A range of `bytes` placed here and kept: its place. @param {number} bytes */
    hold: bytes=>here.place(bytes),
    /** The same, and written without an end once it was told. @param {number} bytes */
    writes(bytes){
        const at = here.place(bytes);
        const words = new Int32Array(here.memory.buffer, at, bytes / 4);
        setTimeout(()=>{
            for (;;)
            {
                words.fill(-1);
            }
        }, 5);
        return at;
    },
    /**
     * Bytes `[from, to)` of a range placed reaching, reached here.
     *
     * @param {number} at @param {number} from @param {number} to
     */
    reach(at, from, to){
        here.reach(at, from, to);
        return true;
    },
    /**
     * A second link opened here through the object's `link`, beside the parent: both
     * its sides, one asking the other, then both closed. What the asking side heard.
     */
    async second(){
        const at = here.place(linkBytes({ capacity: 4096 }));
        const ends = createLinkMemory({ capacity: 4096, memory: here.memory, at });
        const answering = here.link(ends.a, { side: { plus: (/** @type {number} */ n)=>n + 1 } });
        const asking = here.link(ends.b);
        const serving = [answering.serve(), asking.serve()];
        try
        {
            return await asking.call('side', 'plus', [41]);
        }
        finally
        {
            asking.close();
            answering.close();
            await Promise.allSettled(serving);
            here.give(at);
        }
    },
    /** A ring placed here, `count` records written to it: its place. @param {number} count */
    ring(count){
        const at = here.place(ringBytes({ capacity: 4096 }));
        const ring = openRing(createRingMemory({ capacity: 4096, memory: here.memory, at }));
        for (let n = 0; n < count; n++)
        {
            ring.write(Uint8Array.of(n, here.identity.place));
        }
        return at;
    },
    /** The run asked back, at depth: its answer plus one. @param {number} value */
    async askBack(value){
        return await here.parent.call('run', 'twice', [value]) + 1;
    },
    echo: (/** @type {string} */ text)=>text,
    extra: ()=>here.extra,
    /** A text sent on the port the host moved with attach. @param {string} text */
    portSend(text){
        /** @type {any} */ (here.extra).port.postMessage(text);
        return true;
    },
    /**
     * A worker of its own attached from here, a joined worker's handle: what the
     * child was handed, and its call back here at depth, then the child ended.
     */
    async child(){
        const worker = node === undefined
            ? new Worker(import.meta.url, { type: 'module' })
            : new node.Worker(new URL(import.meta.url));
        const { link } = await here.attach(worker, { extra: { name: 'child' },
            handlers: { run: { twice: (/** @type {number} */ value)=>2 * value } } });
        const serving = link.serve();
        try
        {
            return { extra: await link.call('worker', 'extra', []),
                asked: await link.call('worker', 'askBack', [5]) };
        }
        finally
        {
            await here.end(worker);
            await serving.catch(()=>{});
        }
    },
} } });
// The host's own messages: added after joined(), as a worker does.
/** @type {unknown[]} */
const seen = [];
port.on(message=>{
    seen.push(message);
    if (message === 'report')
    {
        port.send({ seen });
    }
});
port.send('worker before');
try
{
    here = await joining;
    port.send('worker after');
    await here.parent.serve();
}
catch (e){
    port.send({ failed: /** @type {Error} */ (e).message });
}
