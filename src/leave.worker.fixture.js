/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A worker of one run after another (`leave.itest.js`), told what to do by calls over each run's
 * link: it reads the run's ring, puts to its cache and lends over its lending, and lets go of
 * all of it as it is asked to leave. `collected` says whether the memories of the runs it left
 * are gone from this thread.
 */

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { parentPort } from 'node:worker_threads';

import { joined } from './memory.js';
import { createLendingMemory, openLender } from './lending.js';
import { openRing, ringMemoryAt } from './ring.js';

setFlagsFromString('--expose-gc');
const gc = /** @type {() => void} */ (runInNewContext('gc'));

/** The memories and buffers of the runs left. @type {WeakRef<object>[]} */
const left = [];
/** The part of the run a leave stops in (`keep`). @type {any} */
let stopped = null;

const join = async()=>{
    /** @type {any} */
    let here = null;
    /** @type {any} */
    let ring = null;
    /** @type {any} */
    let lender = null;
    let keeps = false;
    let hangMs = 0;
    here = await joined({ timeoutMs: Infinity, left: async()=>{
        await new Promise(resolve=>{
            hangMs === Infinity || setTimeout(resolve, hangMs);
        });
        ring?.close();
        ring = null;
        if (!keeps)
        {
            lender?.close();
            lender = null;
        }
        left.push(new WeakRef(here.memory), new WeakRef(here.memory.buffer));
        keeps = false;
    }, handlers: { worker: {
        extra: ()=>here.extra.name,
        /** @param {number} at */
        ring(at){
            ring = openRing(ringMemoryAt(here.memory, at), { side: 'reader',
                identity: here.identity });
        },
        read(){
            /** @type {number[]} */
            const bytes = [];
            ring.drain((/** @type {Uint8Array} */ record)=>{
                bytes.push(record[0]);
            });
            return bytes;
        },
        /** @param {any} lending */
        lend(lending){
            lender = openLender(createLendingMemory({ ...lending, memory: here.memory }),
                { base: 0 }, { identity: here.identity });
        },
        /** The next ask to leave finds the lender open. */
        keep(){
            keeps = true;
            stopped = here;
        },
        /** Its leaving takes so long. @param {number | null} ms  null: for good */
        hang(ms){
            hangMs = ms ?? Infinity;
        },
        async collected(){
            for (let turn = 0; turn < 40 && left.some(one=>one.deref() !== undefined); turn++)
            {
                await new Promise(resolve=>setImmediate(resolve));
                gc();
            }
            return left.map(one=>one.deref() === undefined);
        },
    } } });
    // The next run may attach it from now on, this one still here.
    void join();
    await here.parent.serve().catch(()=>{});
};
void join();
parentPort?.on('message', what=>{
    // By message: the link goes with the leave that stopped.
    what === 'close' && parentPort?.postMessage({ dropped: stopped.close() });
});
