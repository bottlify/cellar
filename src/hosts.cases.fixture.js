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

import { createDoorbell, mayWait, openDoorbell } from './bell.js';
import { FRAME_BYTES, placeOf } from './frame-table.js';
import { closeTable, fileByte, keeperFile, memoryFor, openSpace, problemsOf,
    readByte, writeByte } from './frames-space.fixture.js';
import { openKeeper } from './keeper.js';
import { bodyOf, cacheOf } from './cache.fixture.js';
import { F_ONLY_COPY } from './shared.js';
import { readText, writeText } from './text.js';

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

/** @type {Record<string, () => Promise<HostVerdict>>} */
export const hostCases = {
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
        const want = PAGE ? 'throws TypeError' : 'timed-out';
        return blocked === want ? { said } : { said,
            fail: `a blocking wait here ended "${blocked}", not "${want}"` };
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
        s.taken = ()=>RAM - s.pages.free();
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
        s.taken = ()=>RAM - s.pages.free();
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
