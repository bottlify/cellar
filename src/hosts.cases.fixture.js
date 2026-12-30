/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a browser answers otherwise than node, for the platform calls
 * Cellar makes over shared memory: one copy of each case for both hosts,
 * run by `hosts.test.js` under node and by `scripts/browser-gate.mjs` on a
 * page's own thread and in a worker. Measured in Chrome 158, 2026-11-28:
 * `TextEncoder.encodeInto` and `TextDecoder.decode` refuse a view of a
 * `SharedArrayBuffer` (node takes one), `Atomics.wait` throws on a page's
 * own thread, and OPFS's synchronous handles read and write shared views.
 * Cellar hands no shared view to `crypto.subtle`, a `Blob` or `postMessage`.
 *
 * A case answers a verdict (`verdict.fixture.js`); `skip` is a case this
 * thread has no part in (no OPFS under node, none on a page's own thread).
 */

import { createDoorbell, mayWait, openDoorbell, serveWhileWaiting } from './bell.js';
import { identitiesBytes, openIdentities } from './identity.js';
import { createLinkMemory, openLink } from './link.js';
import { FRAME_BYTES, placeOf } from './frame-table.js';
import { closeTable, farSpaceOf, fileByte, keeperFile, memoryFor, openSpace, problemsOf,
    readByte, writeByte } from './frames-space.fixture.js';
import { openKeeper } from './keeper.js';
import { bodyOf, cacheOf } from './cache.fixture.js';
import { F_ONLY_COPY } from './shared.js';
import { readText, writeText } from './text.js';
import { createMemory } from './memory.js';
import { createArena } from './arena.js';
import { createLendingMemory, lendingBytes, openBorrower, openLender } from './lending.js';
import { openRing, ringMemoryAt } from './ring.js';

/** @typedef {import('./verdict.fixture.js').Verdict & { skip?: string }} HostVerdict */

/** A page's own thread: the one that may not block. */
const PAGE = typeof window === 'object';

/** @param {Uint8Array} a @param {Uint8Array} b */
const same = (a, b)=>a.length === b.length && a.every((x, i)=>x === b[i]);

/** Whether `call` refuses a view of shared memory here. @param {(view: Uint8Array) => unknown} call */
const refuses = call=>{
    try
    {
        call(new Uint8Array(new SharedArrayBuffer(8)));
        return false;
    }
    catch {
        return true;
    }
};

/**
 * A directory of its own in this thread's OPFS, or why this thread has none: no
 * OPFS (node), or no synchronous handles (a page's own thread; a worker has them).
 *
 * @param {string} prefix
 * @returns {Promise<{ root: any, name: string, dir: any } | { skip: string }>}
 */
const opfsDirectory = async prefix=>{
    const storage = typeof navigator === 'object' ? navigator.storage : undefined;
    if (typeof storage?.getDirectory !== 'function' || typeof Worker !== 'function')
    {
        return { skip: 'no OPFS here' };
    }
    if (typeof (/** @type {any} */ (globalThis).FileSystemSyncAccessHandle) !== 'function')
    {
        return { skip: 'no OPFS synchronous handles on this thread (a worker has them)' };
    }
    const root = await storage.getDirectory();
    const name = `${prefix}-${Math.random().toString(36).slice(2)}`;
    return { root, name, dir: await root.getDirectoryHandle(name, { create: true }) };
};

/**
 * A keeper's disk over OPFS synchronous handles in `dir`, the bytes it writes and
 * reads and the time its flushes take counted in `tally`.
 *
 * @param {any} dir @param {{ written: number, read: number, flushMs: number }} tally
 * @returns {import('./keeper.js').Disk}
 */
const opfsDisk = (dir, tally)=>({
    open: async file=>{
        const handle = await (await dir.getFileHandle(file, { create: true }))
            .createSyncAccessHandle();
        return {
            read: (/** @type {Uint8Array} */ view, /** @type {any} */ at)=>{
                const got = handle.read(view, at);
                tally.read += got;
                return got;
            },
            write: (/** @type {Uint8Array} */ view, /** @type {any} */ at)=>{
                const put = handle.write(view, at);
                tally.written += put;
                return put;
            },
            flush: ()=>{
                const started = performance.now();
                handle.flush();
                tally.flushMs += performance.now() - started;
            },
            getSize: ()=>handle.getSize(),
            truncate: (/** @type {number} */ size)=>handle.truncate(size),
            close: ()=>handle.close(),
        };
    },
    remove: file=>dir.removeEntry(file),
});

/**
 * Directory `name` removed once what was closed lets go of its files: a handle
 * closed answers some turns later. What it could not remove, or ''.
 *
 * @param {any} root @param {string} name
 */
const removeDirectory = async(root, name)=>{
    for (let tries = 0; ; tries++)
    {
        try
        {
            await root.removeEntry(name, { recursive: true });
            return '';
        }
        catch (e){
            if (tries === 50)
            {
                return `a file the closed keeper kept open: ${e}`;
            }
            await new Promise(resolve=>setTimeout(resolve, 20));
        }
    }
};

/**
 * A worker of the module at `url`, in a browser (a module worker) or under node:
 * its first message, sending one, and its end.
 *
 * @param {URL} url
 */
const workerOf = async url=>{
    if (typeof process === 'object' && typeof window !== 'object'
        && typeof (/** @type {any} */ (globalThis).WorkerGlobalScope) === 'undefined')
    {
        const { Worker: NodeWorker } = await import('node:worker_threads');
        const worker = new NodeWorker(url);
        return { post: (/** @type {any} */ data)=>worker.postMessage(data),
            next: ()=>new Promise((resolve, reject)=>{
                worker.once('message', resolve);
                worker.once('error', reject);
            }),
            end: ()=>worker.terminate() };
    }
    const worker = new Worker(url, { type: 'module' });
    return { post: (/** @type {any} */ data)=>worker.postMessage(data),
        next: ()=>new Promise((resolve, reject)=>{
            worker.onmessage = event=>resolve(event.data);
            worker.onerror = event=>{
                event.preventDefault();
                reject(new Error(event.message));
            };
        }),
        end: ()=>worker.terminate() };
};

/** @type {Record<string, () => Promise<HostVerdict>>} */
export const hostCases = {
    async ['a doorbell\'s turn settles after the timers due and the messages queued before it,'
        + ' begun from a timer, a message and a promise'](){
        /** @type {string[]} */
        const said = [];
        const bell = openDoorbell(createDoorbell());
        /** @type {Record<string, (go: () => void) => void>} */
        const from = {
            timer: go=>setTimeout(go, 0),
            message: go=>{
                const { port1, port2 } = new MessageChannel();
                port2.onmessage = ()=>{
                    port2.close();
                    go();
                };
                port1.postMessage(0);
            },
            promise: go=>{
                Promise.resolve().then(go);
            },
        };
        // As a promise, and as a function kept by its caller: the same order of either.
        /** @type {Record<string, () => Promise<unknown>>} */
        const turns = { 'turn': ()=>bell.turn(),
            'turnThen': ()=>new Promise(resolve=>bell.turnThen(()=>resolve(undefined))) };
        for (const [where, begin, turn] of Object.entries(from).flatMap(([name, go])=>
            Object.entries(turns).map(([as, one])=>/** @type {const} */ (
                [`${name} (${as})`, go, one]))))
        {
            for (let round = 0; round < 10; round++)
            {
                /** @type {string[]} */
                const seen = [];
                await new Promise(resolve=>begin(()=>{
                    setTimeout(()=>seen.push('timer'), 0);
                    const { port1, port2 } = new MessageChannel();
                    port2.onmessage = ()=>{
                        seen.push('message');
                        port2.close();
                    };
                    port1.postMessage(0);
                    // The timer due, past a browser's clamp of a nested timeout.
                    const started = performance.now();
                    while (performance.now() - started < 6)
                    {
                        // Spun: the thread's own tasks wait behind it.
                    }
                    resolve(turn().then(()=>seen.push('turn')));
                }));
                if (seen.at(-1) !== 'turn' || !seen.includes('timer') || !seen.includes('message'))
                {
                    return { said, fail: `begun from a ${where}: ${seen.join(', ')}` };
                }
            }
            said.push(`begun from a ${where}: the timer and the message ran first, 10 rounds`);
        }
        return { said };
    },
    async ['turns one after another leave the thread its timers'](){
        /** @type {string[]} */
        const said = [];
        const bell = openDoorbell(createDoorbell());
        /** @type {Record<string, () => Promise<unknown>>} */
        const turns = { 'turn': ()=>bell.turn(),
            'turnThen': ()=>new Promise(resolve=>bell.turnThen(()=>resolve(undefined))) };
        for (const [name, turn] of Object.entries(turns))
        {
            let timers = 0;
            const timer = setInterval(()=>timers++, 5);
            const until = performance.now() + 500;
            while (performance.now() < until)
            {
                const from = performance.now();
                while (performance.now() - from < 1)
                {
                    // A slice of the thread's work.
                }
                await turn();
            }
            clearInterval(timer);
            // A worker of WebKit's had one in a second, its wakes run before every timer.
            if (timers < 10)
            {
                return { said, fail: `${name}: ${timers} timers of 5 ms in 500 ms of turns` };
            }
            said.push(`${name}: ${timers} timers of 5 ms in 500 ms of turns`);
        }
        return { said };
    },
    async ['a run attaches a module worker with no message of its own: it joins, a call each'
        + ' way over the link, a ring it placed read here, the host\'s own messages pass in'
        + ' order around attach, and end says it gone, its places back'](){
        /** @type {string[]} */
        const said = [];
        const url = new URL('./memory.worker.fixture.js', import.meta.url);
        const inNode = typeof process === 'object' && typeof window !== 'object'
            && typeof (/** @type {any} */ (globalThis).WorkerGlobalScope) === 'undefined';
        /** @type {any[]} */
        const heard = [];
        /** @type {any} */
        let worker;
        if (inNode)
        {
            const { Worker: NodeWorker } = await import('node:worker_threads');
            worker = new NodeWorker(url);
            worker.on('message', (/** @type {any} */ message)=>heard.push(message));
        }
        else
        {
            worker = new Worker(url, { type: 'module' });
            worker.addEventListener('message', (/** @type {MessageEvent} */ event)=>{
                heard.push(event.data);
            });
        }
        const run = await createMemory({ memory: { hot: 16 * 2 ** 20 }, threads: 4 });
        const before = run.figures();
        try
        {
            worker.postMessage('run before');
            const { link } = await run.attach(worker, { extra: { name: 'one' },
                handlers: { run: { twice: (/** @type {number} */ value)=>2 * value } } });
            worker.postMessage('run after');
            const serving = link.serve();
            const extra = await link.call('worker', 'extra', []);
            const back = await link.call('worker', 'askBack', [20]);
            if (extra?.name !== 'one' || back !== 41)
            {
                return { said, fail: `the worker answered ${JSON.stringify(extra)} and ${back}` };
            }
            said.push('joined; extra and a call each way, at depth, answered by value');
            const ring = openRing(ringMemoryAt(run.memory, await link.call('worker', 'ring',
                [3])));
            let records = 0;
            ring.drain(()=>{
                records++;
            });
            if (records !== 3)
            {
                return { said, fail: `the worker's ring read ${records} records here, not 3` };
            }
            worker.postMessage('report');
            const until = performance.now() + 10_000;
            while (!heard.some(message=>message?.seen !== undefined)
                && performance.now() < until)
            {
                await new Promise(resolve=>setTimeout(resolve, 5));
            }
            const seen = heard.find(message=>message?.seen !== undefined)?.seen;
            if (JSON.stringify(seen) !== JSON.stringify(['run before', 'run after', 'report'])
                || heard[0] !== 'worker before' || heard[1] !== 'worker after')
            {
                return { said, fail: `the host's own messages: the worker saw`
                    + ` ${JSON.stringify(seen)}, this side ${JSON.stringify(heard)}` };
            }
            said.push('the host\'s own messages in order both ways, attach\'s not among them');
            await run.end(worker);
            await serving.catch(()=>{});
            const after = run.figures();
            if (after.workers !== 0 || after.identities.live !== 1
                || after.places.small.used !== before.places.small.used)
            {
                return { said, fail: `after end: ${after.workers} workers,`
                    + ` ${after.identities.live} live, ${after.places.small.used} bytes placed` };
            }
            said.push('end said it gone: its identity and its ranges back');
            return { said };
        }
        finally
        {
            run.close();
            await worker.terminate();
        }
    },
    async ['a worker that joined attaches a worker of its own: the two talk over that link,'
        + ' it opens a second link of its own, and the child goes with its end'](){
        /** @type {string[]} */
        const said = [];
        const url = new URL('./memory.worker.fixture.js', import.meta.url);
        const inNode = typeof process === 'object' && typeof window !== 'object'
            && typeof (/** @type {any} */ (globalThis).WorkerGlobalScope) === 'undefined';
        /** @type {any} */
        const worker = inNode ? new (await import('node:worker_threads')).Worker(url)
            : new Worker(url, { type: 'module' });
        const run = await createMemory({ memory: { hot: 16 * 2 ** 20 }, threads: 4 });
        const before = run.figures();
        try
        {
            const { link } = await run.attach(worker, { extra: { name: 'one' } });
            const serving = link.serve();
            const child = await link.call('worker', 'child', []);
            if (child?.extra?.name !== 'child' || child?.asked !== 11)
            {
                return { said, fail: `the child answered ${JSON.stringify(child)}` };
            }
            said.push('the child joined the worker that attached it; a call each way answered');
            const second = await link.call('worker', 'second', []);
            if (second !== 42)
            {
                return { said, fail: `a second link of the worker's answered ${second}` };
            }
            said.push('the worker opened a second link through its object\'s link()');
            await run.end(worker);
            await serving.catch(()=>{});
            const after = run.figures();
            if (after.identities.live !== 1 || after.places.small.used !== before.places.small.used)
            {
                return { said, fail: `after end: ${after.identities.live} live,`
                    + ` ${after.places.small.used} bytes placed` };
            }
            said.push('both gone: their identities and ranges back');
            return { said };
        }
        finally
        {
            run.close();
            await worker.terminate();
        }
    },
    async ['a worker ended while it writes: what it had is another\'s only once its thread is'
        + ' gone, and nothing is written there after'](){
        const inNode = typeof process === 'object' && typeof window !== 'object'
            && typeof (/** @type {any} */ (globalThis).WorkerGlobalScope) === 'undefined';
        const url = new URL('./memory.worker.fixture.js', import.meta.url);
        const run = await createMemory({ memory: { hot: 16 * 2 ** 20 }, threads: 4 });
        const bytes = 1 << 20;
        let longest = 0;
        try
        {
            for (let round = 0; round < 4; round++)
            {
                /** @type {any} */
                const worker = inNode ? new (await import('node:worker_threads')).Worker(url)
                    : new Worker(url, { type: 'module' });
                const { link } = await run.attach(worker, { extra: { name: 'one' } });
                const serving = link.serve();
                const at = await link.call('worker', 'writes', [bytes]);
                const words = new Int32Array(run.memory.buffer, at, bytes / 4);
                while (Atomics.load(words, words.length - 1) !== -1)
                {
                    await new Promise(resolve=>setTimeout(resolve, 2));
                }
                const began = performance.now();
                await run.end(worker);
                longest = Math.max(longest, performance.now() - began);
                await serving.catch(()=>{});
                // Pages placed here until all of what it had is this thread's, and clean.
                /** @type {number[]} */
                const mine = [];
                for (let there = 0; there < bytes / 65536;)
                {
                    const page = run.place(65536);
                    mine.push(page);
                    there += page >= at && page < at + bytes ? 1 : 0;
                }
                words.fill(0);
                await new Promise(resolve=>setTimeout(resolve, 300));
                const written = words.findIndex(word=>word !== 0);
                if (written >= 0)
                {
                    return { said: [], fail: `round ${round}: word ${written} of a range given to`
                        + ' another was written by the worker ended' };
                }
                mine.forEach(one=>run.give(one));
            }
            return { said: [`4 workers ended as they wrote, in ${Math.round(longest)} ms at the`
                + ' most; none wrote after'] };
        }
        finally
        {
            run.close();
        }
    },
    async ['a link between this thread and a worker: value calls both ways by name, small,'
        + ' past the room tried and in parts, and a word call, each checked by value; the'
        + ' worker terminated mid-call, its calls fail as closed and it is said gone'](){
        /** @type {string[]} */
        const said = [];
        const count = 4;
        const table = new SharedArrayBuffer(identitiesBytes({ count }));
        const identities = openIdentities({ memory: table, at: 0, count });
        // A ring of 16 KiB: a record past 8 KiB goes in parts, gathered in a place of 32 KiB.
        const { a, b } = createLinkMemory({ capacity: 16 * 1024, words: 2, gather: 32 * 1024 });
        const sizes = [8, 600, 3000, 20_000];
        const link = openLink(a, { page: { echo: (/** @type {unknown} */ value)=>value } },
            { words: (request, answer)=>{
                answer[0] = request[0] + request[1];
            } });
        const serving = link.serve();
        const worker = await workerOf(new URL('./link-host.worker.fixture.js', import.meta.url));
        try
        {
            const first = worker.next();
            worker.post({ end: b, table, count, sizes,
                linkModule: new URL('./link.js', import.meta.url).href,
                identityModule: new URL('./identity.js', import.meta.url).href });
            const told = /** @type {any} */ (await first);
            if (told.error !== undefined)
            {
                return { said, fail: `the worker threw: ${told.error}` };
            }
            if (told.wrong.length > 0)
            {
                return { said, fail: `the worker's calls: ${told.wrong.join('; ')}` };
            }
            said.push(`the worker's ${sizes.length} calls and its word call answered by value`);
            for (const size of sizes)
            {
                const text = 'p'.repeat(size);
                const back = await link.call('w', 'echo', [{ text }]);
                const length = await link.call('w', 'length', [text]);
                if (back?.text !== text || length !== size)
                {
                    return { said, fail: `a call of ${size} came back otherwise` };
                }
            }
            said.push(`this side's ${2 * sizes.length} calls answered by value, the last in parts`);
            // Mid-call: the worker never answers this one, and is terminated.
            const hanging = link.call('w', 'hang');
            hanging.catch(()=>{});
            await new Promise(resolve=>setTimeout(resolve, 20));
            await worker.end();
            link.close();
            const failed = await hanging.then(()=>'answered', e=>e?.name ?? String(e));
            if (failed !== 'LinkClosed')
            {
                return { said, fail: `the call out when the worker ended: ${failed}` };
            }
            identities.gone(told.id);
            said.push('the call out failed as closed; the worker said gone');
            await serving;
            return { said };
        }
        finally
        {
            link.close();
            await worker.end();
        }
    },

    async 'text in shared memory is written and read where it lies, as TextEncoder makes it'(){
        const encodes = refuses(view=>new TextEncoder().encodeInto('é', view));
        const said = [`this host's own encodeInto ${encodes ? 'refuses' : 'takes'} a shared view,
                its decode ${refuses(view=>new TextDecoder().decode(view))
        ? 'refuses' : 'takes'} one`];
        const bytes = new Uint8Array(new SharedArrayBuffer(64));
        for (const text of ['names/ascii', 'texels/é/ünï', '名前/𝄞', 'lone \uD800 and \uDC00'])
        {
            const want = new TextEncoder().encode(text);
            const written = writeText(bytes, 3, text);
            if (!same(bytes.subarray(3, 3 + written), want))
            {
                return { said,
                    fail: `"${text}" written as`
                        + ` ${[...bytes.subarray(3, 3 + written)]}, not ${[...want]}` };
            }
            const back = readText(bytes, 3, written);
            if (back !== new TextDecoder().decode(want))
            {
                return { said, fail: `"${text}" read back as "${back}"` };
            }
        }
        const cut = writeText(bytes, 0, 'abéé', 5);
        return cut === 4 ? { said } : { said,
            fail: `text past its room cut at ${cut} bytes, not 4` };
    },
    async ['a doorbell wakes a wait on the event loop, with Atomics.waitAsync and without, and'
        + ' blocks only where it may'](){
        const said = [`Atomics.waitAsync is ${typeof (/** @type {any} */ (Atomics).waitAsync)}, mayWait() ${mayWait()}`];
        if (mayWait() === PAGE)
        {
            return { said,
                fail: `mayWait() is ${mayWait()} on`
                    + ` ${PAGE ? 'a page\'s own thread' : 'a thread that may block'}` };
        }
        const atomics = /** @type {any} */ (Atomics);
        const waitAsync = atomics.waitAsync;
        for (const without of [false, true])
        {
            const bell = openDoorbell(createDoorbell());
            const seen = bell.seen();
            if (without)
            {
                delete atomics.waitAsync;
            }
            try
            {
                setTimeout(()=>bell.ring(), 5);
                const end = await bell.waitAsync(seen, 2000);
                if (end !== 'woke' && end !== 'moved')
                {
                    return { said,
                        fail: `a wait ${without ? 'without' : 'with'}`
                            + ` Atomics.waitAsync ended ${end}` };
                }
            }
            finally
            {
                atomics.waitAsync = waitAsync;
            }
        }
        const bell = openDoorbell(createDoorbell());
        /** @type {string} */
        let blocked;
        try
        {
            // A time long enough that the wait reaches its sleep: one of 1 ms
            // could pass before the sleep on a slow machine, and the wait
            // ends timed out without ever asking to block.
            blocked = bell.wait(bell.seen(), 100, 0);
        }
        catch (e){
            blocked = `throws ${/** @type {Error} */ (e).name}`;
        }
        said.push(`a blocking wait here: ${blocked}`);
        const want = PAGE ? 'throws CannotWait' : 'timed-out';
        return blocked === want ? { said } : { said,
            fail: `a blocking wait here ended "${blocked}", not "${want}"` };
    },
    async ['where the thread may not block, a wait for a name throws and its async form answers,'
        + ' a place asks no space for room and a claim throws CannotWait sending nothing; where'
        + ' it may, all three wait'](){
        /** @type {string[]} */
        const said = [];
        /** What `call` threw, or that it did not. @param {() => unknown} call */
        const thrown = call=>{
            try
            {
                return `answered ${String(call())}`;
            }
            catch (e){
                return /** @type {Error} */ (e).message;
            }
        };
        const { reader } = await cacheOf({});
        const waited = thrown(()=>reader.waitFor('never', 20));
        setTimeout(()=>reader.put('late', bodyOf(10, 1)), 10);
        const late = await reader.waitForAsync('late', 5000);
        said.push(`waitFor: ${waited}; waitForAsync: ${late}`);
        const wantWait = PAGE ? 'cache: a wait for a name: this thread may not block (a page\'s'
            + ' own thread); use `waitForAsync`' : 'answered false';
        if (waited !== wantWait || late !== true)
        {
            return { said, fail: `waitFor "${waited}", not "${wantWait}"; waitForAsync ${late}` };
        }
        // Every page of the RAM taken, a space's frames said to hold five: no room but a
        // space's to give, the run of five asked of it.
        const run = await createMemory({ memory: { hot: 8 * 2 ** 20 }, threads: 4 });
        const taken = [];
        for (let page = run.pages.take(); page !== null; page = run.pages.take())
        {
            taken.push(page.page);
        }
        const space = run.pages.joinSpace();
        run.pages.joined(space);
        run.pages.hold(space, 5);
        try
        {
            const placed = thrown(()=>run.place(5 * 65536));
            const left = [run.pages.demand(), run.pages.takersDemand()];
            said.push(`a place: ${placed}; demand left ${left.join(', ')}`);
            const wantPlace = PAGE ? 'this thread may not wait for the spaces of frames'
                : 'not made in 1000 ms';
            if (!placed.includes(wantPlace) || left.some(n=>n !== 0))
            {
                return { said, fail: `a place said "${placed}", not "${wantPlace}", and left`
                    + ` ${left.join(', ')}` };
            }
            // A claim of a lend longer than the stash, whose copy finds no room: here
            // CannotWait, nothing sent; where the thread may block, its batch sent and the
            // read waited for to its limit.
            const arena = createArena({ bytes: 1 << 20, most: 1 << 22 });
            const lending = createLendingMemory({ memory: arena.memory, slots: 4, stash: 4096,
                at: arena.take(lendingBytes({ slots: 4, stash: 4096 }), 64) });
            const ids = openIdentities({
                memory: new SharedArrayBuffer(identitiesBytes({ count: 2 })), at: 0,
                count: 2 });
            let sent = 0;
            const lender = openLender(lending, { base: 0 }, { identity: ids.join(),
                waitLimitMs: 30, beforeWait: ()=>{
                    sent++;
                } });
            const from = arena.take(8192, 64);
            const lend = lender.lend(from, 8192);
            let claimed = 'returned';
            try
            {
                lender.claim(from, 64);
            }
            catch (e){
                claimed = /** @type {Error} */ (e).name;
            }
            said.push(`a claim of a lend with no room: ${claimed}, ${sent} batch sent`);
            const wantClaim = PAGE ? ['CannotWait', 0] : ['LendTimedOut', 1];
            lender.withdraw(lend);
            if (claimed !== wantClaim[0] || sent !== wantClaim[1])
            {
                return { said, fail: `a claim ended ${claimed} with ${sent} sent, not`
                    + ` ${wantClaim.join(' with ')}` };
            }
            return { said };
        }
        finally
        {
            run.pages.hold(space, -5);
            run.pages.endSpace(space);
            for (const page of taken)
            {
                run.pages.give(page);
            }
            run.close();
        }
    },
    async ['where the thread may not block, a lender\'s close with a read in progress throws'
        + ' CannotWait and changes nothing, and a space\'s end held by a section is under way,'
        + ' finished by a settle; where it may, both wait it out'](){
        /** @type {string[]} */
        const said = [];
        // A lend being read by a borrower of this thread: on a thread that may block, the
        // close's wait serves the borrower's done.
        const arena = createArena({ bytes: 1 << 20, most: 1 << 22 });
        const lending = createLendingMemory({ memory: arena.memory, slots: 4, stash: 4096,
            at: arena.take(lendingBytes({ slots: 4, stash: 4096 }), 64) });
        const ids = openIdentities({ memory: new SharedArrayBuffer(identitiesBytes({ count: 2 })),
            at: 0,
            count: 2 });
        const lender = openLender(lending, { base: 0 }, { identity: ids.join() });
        const borrower = openBorrower(lending, { base: 0 }, { identity: ids.join() });
        const from = arena.take(4096, 64);
        const reading = lender.lend(from, 64);
        const waiting = lender.lend(from + 64, 64);
        borrower.begin(reading);
        let closed = 'closed';
        const unserveRead = serveWhileWaiting(()=>borrower.done(reading));
        try
        {
            lender.close();
        }
        catch (e){
            closed = /** @type {Error} */ (e).name;
        }
        finally
        {
            unserveRead();
        }
        const unchanged = lender.figures().withdrawn === 0 && !lender.settled(waiting);
        said.push(`a lender's close with a read in progress: ${closed}${PAGE && unchanged
            ? ', nothing changed' : ''}`);
        if (closed !== (PAGE ? 'CannotWait' : 'closed') || (PAGE && !unchanged))
        {
            return { said, fail: `the close ended ${closed}, ${unchanged ? '' : 'not '}unchanged` };
        }
        // A space's end whose gives a section holds: under way here, or waited out.
        const memory = memoryFor(8, 6);
        const s = openSpace(memory, 8, 6, null);
        closeTable(s.table);
        const other = openSpace(memory, 8, 6, null);
        const slot = other.quiet.join();
        s.space.map(0, 3 * FRAME_BYTES);
        other.quiet.enter(slot);
        const unserve = serveWhileWaiting(()=>{
            if (other.quiet.inside(slot))
            {
                other.quiet.leave(slot);
            }
        });
        /** @type {boolean | string} */
        let ended;
        try
        {
            ended = s.space.close({ end: true });
        }
        catch (e){
            ended = /** @type {Error} */ (e).name;
        }
        finally
        {
            unserve();
        }
        const ending = PAGE && s.space.figures().ending;
        if (PAGE && other.quiet.inside(slot))
        {
            other.quiet.leave(slot);
        }
        const left = PAGE ? s.space.settle() : 0;
        said.push(`a space's end held by a section: ${ended}${PAGE ? `, under way ${ending},`
            + ` settled ${left}` : ''}; ${s.pages.free()} of ${s.pages.count} pages free`);
        if (ended !== !PAGE || (PAGE && !ending) || left !== 0
            || s.pages.free() !== s.pages.count)
        {
            return { said, fail: 'the space\'s end not as asked' };
        }
        return { said };
    },
    async ['frames over a keeper on OPFS: a space larger than its RAM written, put out, read'
        + ' back whole beside a second reader, the reader terminated and said gone'](){
        const opfs = await opfsDirectory('cellar-frames');
        if ('skip' in opfs)
        {
            return { said: [], skip: opfs.skip };
        }
        const { root, name, dir } = opfs;
        const F = FRAME_BYTES;
        const FRAMES = 64;
        const RAM = 8;
        const tally = { written: 0, read: 0, flushMs: 0 };
        const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 16,
            disk: opfsDisk(dir, tally) });
        await keeper.ready();
        const memory = memoryFor(FRAMES, RAM);
        const s = { ...openSpace(memory, FRAMES, RAM, keeperFile(keeper), { boundMs: 1000 }),
            taken: ()=>0 };
        s.taken = ()=>s.pages.count - s.pages.free() - s.space.figures().statePages;
        closeTable(s.table);
        /** @type {string[]} */
        const said = [];
        /** @type {string | undefined} */
        let fail;
        const byteOf = (/** @type {number} */ frame, /** @type {number} */ k)=>(frame * 13 + k * 7
            + (k >>> 8)) & 255;
        let mostTries = 0;
        /** Frame `frame` made resident through the table: where it lies. @param {number} frame */
        const reach = frame=>{
            // Bounded by time, not by tries: a fault answers `later` while room
            // waits for the second reader to leave its section.
            const until = performance.now() + 2000;
            /** @type {Record<string, number>} */
            const answers = {};
            for (let tries = 1; ; tries++)
            {
                const at = placeOf(s.table, frame * F);
                if (at >= 0)
                {
                    mostTries = Math.max(mostTries, tries);
                    return at;
                }
                const answer = s.space.fault(frame);
                answers[answer] = (answers[answer] ?? 0) + 1;
                if (answer === 'real' || answer === 'failed' || performance.now() > until)
                {
                    throw new Error(`frame ${frame}: no access in 2 s, ${tries} faults`
                        + ` (${JSON.stringify(answers)}; ${JSON.stringify(s.space.figures())})`);
                }
                s.space.settle();
            }
        };
        /** Frame `frame` checked whole, or the first byte that is not. @param {number} frame @param {boolean} zero */
        const check = (frame, zero)=>{
            const bytes = new Uint8Array(memory.buffer, reach(frame), F);
            for (let k = 0; k < F; k++)
            {
                if (bytes[k] !== (zero ? 0 : byteOf(frame, k)))
                {
                    return `frame ${frame}, byte ${k}: ${bytes[k]}`;
                }
            }
            return '';
        };
        // The second reader: reads resident frames through the table inside its
        // section, never faults; says its opening and slot, and counts in shared words.
        // Its words: reads, bytes wrong, its id, its slot plus one, entries
        // refused once fenced, and entries let through once fenced (none).
        const shared = new Int32Array(new SharedArrayBuffer(24));
        const source = `import { openSpace } from '${location.origin}/src/frames-space.fixture.js';
            import { placeOf } from '${location.origin}/src/frame-table.js';
            onmessage = ({ data: { memory, words } })=>{
                const s = openSpace(memory, ${FRAMES}, ${RAM}, null);
                const slot = s.quiet.join();
                Atomics.store(words, 2, s.space.id);
                Atomics.store(words, 3, slot + 1);
                for (let n = 0; ; n++)
                {
                    // Said gone while it runs, it is a zombie: every entry refused.
                    const fenced = s.identity.fenced();
                    try
                    {
                        s.quiet.enter(slot);
                    }
                    catch (e)
                    {
                        if (e.name !== 'Fenced') throw e;
                        Atomics.add(words, 4, 1);
                        continue;
                    }
                    if (fenced) Atomics.add(words, 5, 1);
                    const frame = n % ${FRAMES};
                    const at = placeOf(s.table, frame * ${F});
                    if (at >= 0)
                    {
                        const bytes = new Uint8Array(memory.buffer, at, ${F});
                        let wrong = 0;
                        for (let k = (n * 97) % 256; k < ${F}; k += 251)
                        {
                            wrong += bytes[k] === ((frame * 13 + k * 7 + (k >>> 8)) & 255) ? 0 : 1;
                        }
                        Atomics.add(words, 0, 1);
                        Atomics.add(words, 1, wrong);
                    }
                    s.quiet.leave(slot);
                }
            };`;
        const second = new Worker(URL.createObjectURL(new Blob([source],
            { type: 'text/javascript' })), { type: 'module' });
        /** @type {string | undefined} */
        let secondFailed;
        second.onerror = event=>{
            secondFailed ??= event.message;
            event.preventDefault();
        };
        const started = performance.now();
        try
        {
            // Every frame written: a space eight times its RAM, put out as it fills.
            for (let frame = 0; frame < FRAMES; frame++)
            {
                for (let tries = 0; s.space.map(frame * F, F) !== 'ok'; tries++)
                {
                    if (tries === 100)
                    {
                        throw new Error(`frame ${frame} not mapped`);
                    }
                    s.space.settle();
                }
                const bytes = new Uint8Array(memory.buffer, reach(frame), F);
                for (let k = 0; k < F; k++)
                {
                    bytes[k] = byteOf(frame, k);
                }
            }
            const wroteMs = performance.now() - started;
            second.postMessage({ memory, words: shared });
            for (let waited = 0; Atomics.load(shared, 3) === 0; waited++)
            {
                if (waited === 500)
                {
                    throw new Error('the second reader did not start in 5 s');
                }
                await new Promise(resolve=>setTimeout(resolve, 10));
            }
            // Read back twice over, beside the second reader: every frame faulted in.
            const reading = performance.now();
            for (let pass = 0; pass < 2 && fail === undefined; pass++)
            {
                for (let frame = 0; frame < FRAMES && fail === undefined; frame++)
                {
                    fail = check(frame, false) || undefined;
                    await new Promise(resolve=>setTimeout(resolve, 0));
                }
            }
            const readMs = performance.now() - reading;
            // Said gone while it still runs, as soon as the host decides it is
            // finished: fenced, then repaired; it runs on a while as a zombie,
            // refused at each entry, and is terminated after.
            const id = Atomics.load(shared, 2);
            const saying = performance.now();
            s.space.gone(id);
            s.identities.gone(id);
            const goneMs = performance.now() - saying;
            // Run on as a zombie - judged by progress, not time: refused twenty
            // times, 10 s at most.
            const until = performance.now() + 10_000;
            while (Atomics.load(shared, 4) < 20 && performance.now() < until)
            {
                await new Promise(resolve=>setTimeout(resolve, 5));
            }
            second.terminate();
            // Said again: what a zombie still did after the first is mended.
            s.space.gone(id);
            s.identities.gone(id);
            const [seen, wrong, , , refused, through] = [0, 1, 2, 3, 4, 5].map(k=>Atomics.load(
                shared, k));
            const problems = problemsOf(s);
            said.push(`written in ${wroteMs.toFixed(0)} ms, read back twice in`
                + ` ${readMs.toFixed(0)} ms; the second reader read ${seen} frames, ${wrong}`
                + ` bytes wrong; said gone running (${goneMs.toFixed(1)} ms), it was refused`
                + ` ${refused} times as a zombie, let through ${through}; at most ${mostTries}`
                + ' faults an access');
            /** What the zombie and the second reader say, the first that is wrong. */
            const wrongs = [
                secondFailed !== undefined && `the second reader threw: ${secondFailed}`,
                wrong > 0 && `the second reader read ${wrong} bytes wrong`,
                seen === 0 && 'the second reader read nothing',
                refused === 0 && 'the zombie was never refused',
                through > 0 && `the zombie entered ${through} times once fenced`,
                problems.length > 0 && `not whole after gone: ${problems.join('; ')}`,
            ].filter(Boolean);
            fail ??= /** @type {string | undefined} */ (wrongs[0] || undefined);
            // Discarded: zeros. Offered, then RAM churned: zeros where it went.
            s.space.discard(5 * F, F);
            fail ??= check(5, true) || undefined;
            check(6, false);
            s.space.offer(6 * F, F);
            for (let frame = 7; frame < 7 + RAM + 2; frame++)
            {
                check(frame, false);
            }
            const kept = s.space.reclaim(6 * F, F);
            fail ??= check(6, !kept) || undefined;
            const figures = s.space.figures();
            said.push(`discarded: zeros; offered: ${kept ? 'kept' : 'taken for room, zeros'};`
                + ` pagesOut ${figures.pagesOut}, pagesIn ${figures.pagesIn}, looked`
                + ` ${figures.looked}; OPFS ${tally.written} bytes written, ${tally.read} read,`
                + ` flushes ${tally.flushMs.toFixed(1)} ms`);
            fail ??= figures.pagesOut < FRAMES - RAM || figures.pagesIn < FRAMES
                ? 'fewer frames put out or read back than the space holds past its RAM'
                : tally.written < (FRAMES - RAM) * F ? `${tally.written} bytes written to OPFS,`
                    + ' fewer than'
                    + ' the frames put out' : undefined;
            fail ??= problemsOf(s).join('; ') || undefined;
        }
        catch (e){
            fail = String(/** @type {Error} */ (e).stack ?? e);
        }
        finally
        {
            second.terminate();
            keeper.close();
        }
        const left = await removeDirectory(root, name);
        if (left !== '')
        {
            said.push(left);
        }
        return fail === undefined ? { said } : { said, fail };
    },
    async ['frames backed by a file on OPFS: each filled from it on its first access, the'
        + ' clean ones let go of under pressure with no write and filled again the same,'
        + ' the one the program writes put out to the page file and read back from it'](){
        const opfs = await opfsDirectory('cellar-source');
        if ('skip' in opfs)
        {
            return { said: [], skip: opfs.skip };
        }
        const { root, name, dir } = opfs;
        const F = FRAME_BYTES;
        const FRAMES = 24;
        const RAM = 4;
        /** The image's frames, 2 to 5; frame 5 its program may write. */
        const IMAGE = 2;
        const LENGTH = 4;
        const WRITABLE = 5;
        // The file, as a bundle holds an image: frame k's page at (k - IMAGE) * F.
        const file = await (await dir.getFileHandle('image', { create: true }))
            .createSyncAccessHandle();
        for (let k = 0; k < LENGTH; k++)
        {
            file.write(new Uint8Array(F).map((_, at)=>fileByte(IMAGE + k, at)), { at: k * F });
        }
        file.flush();
        const tally = { written: 0, read: 0, flushMs: 0 };
        const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 16,
            disk: opfsDisk(dir, tally) });
        await keeper.ready();
        const memory = memoryFor(FRAMES, RAM);
        /** The frames written to the page file, by number. */
        const putOut = new Set();
        const pageFile = keeperFile(keeper);
        const s = { ...openSpace(memory, FRAMES, RAM, { ...pageFile,
            evict: (frameName, view)=>{
                putOut.add(Number(frameName.split('/')[1].split('.')[0]));
                return pageFile.evict(frameName, view);
            } }), taken: ()=>0 };
        s.taken = ()=>s.pages.count - s.pages.free() - s.space.figures().statePages;
        closeTable(s.table);
        /** @type {number[]} */
        const fills = [];
        /** @type {string[]} */
        const said = [];
        /** @type {string | undefined} */
        let fail;
        /** Frame `frame` read whole through a view: the file's, or the first byte not. @param {number} frame */
        const unlike = frame=>{
            const pieces = s.space.view(frame * F, F);
            if (!Array.isArray(pieces))
            {
                return `frame ${frame}: ${pieces}`;
            }
            const bytes = pieces[0];
            let wrong = '';
            for (let at = 0; at < F && wrong === ''; at++)
            {
                const want = frame === WRITABLE && at === 9 ? 200 : fileByte(frame, at);
                wrong = bytes[at] === want ? '' : `frame ${frame}, byte ${at}: ${bytes[at]}`;
            }
            s.space.release(frame * F, F);
            return wrong;
        };
        try
        {
            s.space.source(IMAGE * F, LENGTH * F, {
                // The page read in place from the file into the memory's shared page.
                fill: (frame, bytes)=>{
                    fills.push(frame);
                    return file.read(bytes, { at: (frame - IMAGE) * F }) === F;
                },
                writable: frame=>frame === WRITABLE,
            });
            const read = readByte(memory, s.table, s.space, 3 * F + 77);
            fail ??= read !== fileByte(3, 77) || fills.join() !== '3'
                ? `the first access read ${read}, fills ${fills}` : undefined;
            writeByte(memory, s.table, s.space, WRITABLE * F + 9, 200);
            for (let frame = IMAGE; frame < IMAGE + LENGTH; frame++)
            {
                fail ??= unlike(frame) || undefined;
            }
            const before = s.space.figures();
            const writtenBefore = tally.written;
            // Pressure: twice the RAM's worth of frames more, mapped, written, written again.
            for (let frame = 10; frame < 10 + 2 * RAM; frame++)
            {
                const mapped = s.space.map(frame * F, F);
                if (mapped !== 'ok')
                {
                    throw new Error(`frame ${frame} not mapped: ${mapped}`);
                }
                writeByte(memory, s.table, s.space, frame * F, frame);
            }
            for (let frame = 10; frame < 10 + 2 * RAM; frame++)
            {
                writeByte(memory, s.table, s.space, frame * F + 1, frame);
            }
            const pressed = s.space.figures();
            const outOfImage = [IMAGE, IMAGE + 1, IMAGE + 2].filter(frame=>
                placeOf(s.table, frame * F) < 0).length;
            fail ??= pressed.discarded - before.discarded < 3 || outOfImage < 3
                ? `the clean frames not let go of (${outOfImage} out,`
                    + ` ${pressed.discarded - before.discarded} discarded)` : undefined;
            fail ??= pressed.pagesOut - before.pagesOut < 2 * RAM
                ? `${pressed.pagesOut - before.pagesOut} frames written out` : undefined;
            const fillsBefore = fills.length;
            for (let frame = IMAGE; frame < IMAGE + LENGTH; frame++)
            {
                fail ??= unlike(frame) || undefined;
            }
            const refilled = fills.slice(fillsBefore);
            const after = s.space.figures();
            said.push(`fills ${fills.join(',')}; clean let go of ${after.discarded}; pagesOut`
                + ` ${after.pagesOut}, pagesIn ${after.pagesIn}; OPFS ${tally.written} bytes`
                + ` written, ${tally.read} read`);
            fail ??= refilled.includes(WRITABLE) || fills.filter(one=>one === WRITABLE).length !== 1
                ? 'the frame the program wrote filled from the file again'
                : refilled.length !== 3 ? `refilled ${refilled}, not the three clean frames`
                    : tally.written - writtenBefore < (2 * RAM) * F
                        ? 'fewer bytes written to OPFS than the frames put out' : undefined;
            const cleanWritten = [IMAGE, IMAGE + 1, IMAGE + 2].filter(frame=>putOut.has(frame));
            fail ??= cleanWritten.length > 0 || !putOut.has(WRITABLE)
                ? `written to the page file: ${[...putOut]}` : undefined;
            fail ??= problemsOf(s).join('; ') || undefined;
        }
        catch (e){
            fail = String(/** @type {Error} */ (e).stack ?? e);
        }
        finally
        {
            file.close();
            keeper.close();
        }
        const left = await removeDirectory(root, name);
        if (left !== '')
        {
            said.push(left);
        }
        return fail === undefined ? { said } : { said, fail };
    },
    async ['a 12 GiB space over 16 hot pages of a memory32, its page file a keeper on OPFS:'
        + ' frames across 4 and 8 GiB written, put out and read back whole, viewed across 4 GiB,'
        + ' its state pages kept until the space ends'](){
        const opfs = await opfsDirectory('cellar-far');
        if ('skip' in opfs)
        {
            return { said: [], skip: opfs.skip };
        }
        const { root, name, dir } = opfs;
        const F = FRAME_BYTES;
        const G4 = 2 ** 32;
        const tally = { written: 0, read: 0, flushMs: 0 };
        const keeper = await openKeeper({ budget: 1 << 20, segmentBytes: 1 << 16,
            disk: opfsDisk(dir, tally) });
        await keeper.ready();
        /** @type {string[]} */
        const said = [];
        /** @type {string | undefined} */
        let fail;
        try
        {
            const far = farSpaceOf({ frames: 3 * 65536, hot: 16, pageFile: keeperFile(keeper) });
            const { space, read, write, pages } = far.open();
            /** @param {number} address */
            const byteAt = address=>(Math.floor(address / 7) + (address % 251)) & 255;
            for (const [frame, length] of [[0, 2], [65534, 4], [131070, 4], [196606, 2]])
            {
                fail ??= space.map(frame * F, length * F) === 'ok' ? undefined
                    : `frames ${frame} on not mapped`;
            }
            const addresses = [5, G4 - 2, G4 - 1, G4, G4 + 1, 2 * G4 - 3, 2 * G4 + 7,
                3 * G4 - 1];
            for (const address of addresses)
            {
                write(address, byteAt(address));
            }
            for (let k = 0; k < 40; k++)
            {
                fail ??= space.map((1000 + k * 4096) * F, F) === 'ok' ? undefined
                    : `frame ${1000 + k * 4096} not mapped`;
                write((1000 + k * 4096) * F + k, k + 1);
            }
            const wrong = addresses.filter(address=>read(address) !== byteAt(address))
                .concat(Array.from({ length: 40 }, (_, k)=>k)
                    .filter(k=>read((1000 + k * 4096) * F + k) !== k + 1));
            fail ??= wrong.length > 0 ? `read back wrong at ${wrong.join(', ')}` : undefined;
            space.evictNow(65534 * F, 4 * F);
            const pieces = space.view(G4 - 2, 4);
            const seen = Array.isArray(pieces) ? pieces.flatMap(piece=>[...piece]) : [];
            fail ??= seen.join() === [G4 - 2, G4 - 1, G4, G4 + 1].map(byteAt).join() ? undefined
                : `the view across 4 GiB read ${seen.join()}`;
            space.release(G4 - 2, 4);
            const figures = space.figures();
            said.push(`pagesOut ${figures.pagesOut}, pagesIn ${figures.pagesIn}, state pages`
                + ` ${figures.statePages}; OPFS ${tally.written} bytes written,`
                + ` ${tally.read} read`);
            space.unmap(0, 3 * 65536 * F);
            space.settle();
            fail ??= figures.pagesOut < 20 ? `${figures.pagesOut} frames put out` : undefined;
            const statePages = space.figures().statePages;
            fail ??= statePages === figures.statePages && pages.free() === far.account - statePages
                ? undefined : `left: ${statePages} state pages, ${pages.free()} pages free`;
            space.close({ end: true });
            fail ??= pages.free() === far.account ? undefined
                : `${pages.free()} pages free once the space ended`;
        }
        catch (e){
            fail = String(/** @type {Error} */ (e).stack ?? e);
        }
        finally
        {
            keeper.close();
        }
        const left = await removeDirectory(root, name);
        if (left !== '')
        {
            said.push(left);
        }
        return fail === undefined ? { said } : { said, fail };
    },
    async ['the keeper\'s disk over OPFS synchronous handles takes the shared'
        + ' views it writes and reads'](){
        const storage = typeof navigator === 'object' ? navigator.storage : undefined;
        if (typeof storage?.getDirectory !== 'function')
        {
            return { said: [], skip: 'no OPFS here' };
        }
        if (typeof (/** @type {any} */ (globalThis).FileSystemSyncAccessHandle) !== 'function')
        {
            return { said: [], skip:
                'no OPFS synchronous handles on this thread (a worker has them)' };
        }
        const root = await storage.getDirectory();
        const name = `cellar-gate-${Math.random().toString(36).slice(2)}`;
        const dir = await root.getDirectoryHandle(name, { create: true });
        const { keeper, reader, step } = await cacheOf({
            disk: {
                open: async file=>/** @type {any} */ (await dir.getFileHandle(file, { create: true }))
                    .createSyncAccessHandle(),
                remove: file=>dir.removeEntry(file),
            },
        });
        /** @type {HostVerdict} */
        let verdict;
        try
        {
            // A body in a shared segment (a fixed buffer) and one in a
            // segment of its own (a growable one, which a handle refuses a
            // view of: it goes through the keeper's own fixed memory).
            const body = bodyOf(5000, 7);
            const large = bodyOf(40000, 9);
            reader.put('doc', body, F_ONLY_COPY);
            reader.put('large', large, F_ONLY_COPY);
            // Idle past coldAfterMs, they go once the keeper's first pack is
            // open: opening one on OPFS answers a promise some turns later.
            for (let tries = 0; tries < 100
                && (reader.look('doc') === 'hot' || reader.look('large') === 'hot'); tries++)
            {
                await new Promise(resolve=>setTimeout(resolve, 20));
                step(1000);
            }
            const looks = [reader.look('doc'), reader.look('large')];
            const back = reader.with('doc', got=>got.slice(), { wait: true });
            const backLarge = reader.with('large', got=>got.slice(), { wait: true });
            const said = [`idle, the bodies were ${looks.join(' and ')}; read back`
                + ` ${back?.length ?? 'nothing'} and ${backLarge?.length ?? 'nothing'}`];
            verdict = looks.every(look=>look === 'cold') && back !== undefined && same(back, body)
                && backLarge !== undefined && same(backLarge, large) ? { said }
                : { said, fail: 'an only copy did not go to OPFS and come back whole' };
        }
        finally
        {
            keeper.close();
        }
        // The pack opened ahead is let go of once its opening answers: until
        // then the directory is not to be removed.
        for (let tries = 0; ; tries++)
        {
            try
            {
                await root.removeEntry(name, { recursive: true });
                return verdict;
            }
            catch (e){
                if (tries === 50)
                {
                    return { said: verdict.said, fail: `a file the closed keeper kept open: ${e}` };
                }
                await new Promise(resolve=>setTimeout(resolve, 20));
            }
        }
    },

    async [
    'a video frame (made from a canvas, no codec) copies whole into a keeper\'s reservation in a'
    + ' shared segment, and the host\'s codecs and GPU are reported'](){
        /** @type {any} */
        const any = globalThis;
        /** @type {string[]} */
        const said = [`VideoFrame ${typeof any.VideoFrame}, VideoDecoder`
            + ` ${typeof any.VideoDecoder},`
            + ` VideoEncoder ${typeof any.VideoEncoder}, WebGPU ${typeof any.navigator?.gpu}`];
        if (typeof any.VideoFrame !== 'function' || typeof any.OffscreenCanvas !== 'function')
        {
            return { said, skip: 'no VideoFrame or OffscreenCanvas here' };
        }
        /**
         * A frame of `width` by `height`, its RGBA bytes as the host copies
         * them into memory of its own, and the frame to copy again.
         *
         * @param {number} width @param {number} height
         */
        const frameOf = async(width, height)=>{
            const canvas = new any.OffscreenCanvas(width, height);
            const context = canvas.getContext('2d');
            const gradient = context.createLinearGradient(0, 0, width, height);
            gradient.addColorStop(0, 'rgb(18, 52, 86)');
            gradient.addColorStop(1, 'rgb(220, 120, 30)');
            context.fillStyle = gradient;
            context.fillRect(0, 0, width, height);
            const frame = new any.VideoFrame(canvas, { timestamp: 0 });
            const own = new Uint8Array(frame.allocationSize({ format: 'RGBA' }));
            await frame.copyTo(own, { format: 'RGBA' });
            return { frame, own };
        };
        // The contract (docs/editor.md): every body lies in memory of a fixed
        // length, so a frame is copied with copyTo into its reservation
        // however large: one past a quarter of a segment has a range of its own.
        for (const [width, height] of [[64, 64], [1920, 1080], [3840, 2160]])
        {
            const { frame, own } = await frameOf(width, height);
            const name = `frame/${width}x${height}`;
            try
            {
                const { reader } = await cacheOf({ budget: 64 << 20, segmentBytes: 16 << 20 });
                const view = reader.reserve(name, own.length);
                if (view === null)
                {
                    return { said, fail: `no room for ${name}` };
                }
                try
                {
                    await frame.copyTo(view, { format: 'RGBA' });
                }
                catch (e){
                    reader.abandon(name);
                    const message = e instanceof Error ? e.message : String(e);
                    return { said, fail: `copyTo refused ${name}: ${message}` };
                }
                if (!reader.commit(name))
                {
                    return { said, fail: `${name} committed too late` };
                }
                const whole = reader.with(name, body=>body.length === own.length
                    && body.every((byte, at)=>byte === own[at]));
                if (!whole)
                {
                    return { said, fail: `${name} is not the frame the host copied` };
                }
                said.push(`${name}, ${own.length} bytes: copied whole`);
            }
            finally
            {
                frame.close();
            }
        }
        return { said };
    },
};
